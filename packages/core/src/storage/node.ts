import { createHash, verify, X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PeerCertificate } from "node:tls";
import type {
  HeadResult,
  ObjectLockMode,
  ObjectRetention,
  PutOptions,
  StorageBackend,
  StorageSpace,
} from "./backend.js";
import { isObjectNotFound, ObjectLockedError } from "./backend.js";
import {
  assertDeletionPermitted,
  assertKeyWritePermitted,
  noteStorageWrite,
} from "./deletion-guard.js";

/**
 * A storage node (docs/STORAGE-NODE.md) as a storage target: the node's service `restow-store`
 * (agent/internal/store) over HTTPS with a client certificate. Both sides pin the other's
 * certificate: the node accepts only paired client certificates, and this client trusts only the
 * node certificate it kept at pairing (as its one authority, and by its SHA-256), whatever names
 * it carries: the node is often reached by an address its certificate does not name.
 *
 * The node enforces its rules itself: an overwrite or deletion of a locked object comes back as
 * 409 and is raised as {@link ObjectLockedError}, which every clean-up already treats as "not yet";
 * backup data gets the node's minimum lock even when no `retainUntil` is sent. A lock date only
 * grows, also through {@link NodeStorageBackend.setRetention}.
 */

export interface NodeLocation {
  /** `https://host:port` of the node. */
  readonly url: string;
  /** The node's own certificate (PEM), kept at pairing: the only one this client trusts. */
  readonly certificate: string;
}

export interface NodeCredentials {
  /** This instance's client certificate and key (PEM), paired with the node. */
  readonly certificate: string;
  readonly privateKey: string;
}

/** What the node says about itself (`GET /v1/state`). */
export interface NodeState {
  readonly protocol: number;
  readonly version: string;
  readonly minLockSeconds: number;
  readonly root: "present" | "empty" | "missing";
  /** How the node runs (an older node leaves it out): `iso`, `image` or `binary`. */
  readonly delivery?: string;
  /**
   * The appliance service's check at its start (docs/STORAGE-NODE.md 8): false when it could
   * write outside its data area; absent outside the appliance and on an older node.
   */
  readonly confined?: boolean;
  readonly time: string;
}

/** A status whose signature does not match the paired certificate. */
export class NodeStatusSignatureError extends Error {
  readonly code = "node_status_signature";
  constructor(message: string) {
    super(message);
    this.name = "NodeStatusSignatureError";
  }
}

/** The node's own report (agent/internal/store metrics.go `Status`), as signed by it. */
export interface NodeStatus {
  readonly protocol: number;
  readonly version: string;
  /** How the node runs: `image` (separate storage), `iso` (immutable appliance) or `binary`. */
  readonly delivery: string;
  readonly fingerprint: string;
  readonly startedAt: string;
  /** The node's trusted time. */
  readonly time: string;
  readonly minLockSeconds: number;
  readonly clock: {
    readonly trusted: string;
    readonly system: string;
    /** The system clock is ahead by this much: a jump waiting for confirmation. */
    readonly pendingSeconds: number;
    readonly behindSeconds: number;
    readonly saveError?: string;
  };
  readonly space?: { readonly freeBytes: number; readonly totalBytes: number };
  readonly occupancy?: {
    readonly scannedAt: string;
    readonly objects: number;
    readonly bytes: number;
    readonly lockedObjects: number;
    readonly lockedBytes: number;
    readonly lockedUntil?: string;
    readonly byPrefix: Readonly<Record<string, number>>;
  };
  readonly occupancyError?: string;
  readonly interface: {
    readonly calls: Readonly<
      Record<string, { readonly requests: number; readonly errors: number; readonly avgMs: number }>
    >;
    readonly refusedLocked: number;
    readonly refusedCertificates: number;
    readonly bytesIn: number;
    readonly bytesOut: number;
    readonly lastServerContact?: string;
    /** The last read with the emergency access (a reader) since the node started. */
    readonly lastReaderContact?: string;
    readonly lastWrite?: string;
  };
  readonly paired: Readonly<Record<string, number>>;
  /** The appliance's data pool and disks (docs/STORAGE-NODE.md 7); absent for a container. */
  readonly appliance?: {
    readonly pool: {
      readonly state: string;
      readonly profiles?: Readonly<Record<string, readonly string[]>>;
      readonly devices?: readonly { readonly devid: number; readonly missing: boolean }[];
    };
    readonly disks?: readonly { readonly device: string }[];
    readonly snapshots?: number;
    readonly lastScrub?: string;
  };
  /** What is wrong with the appliance's disks, as the node judges it. */
  readonly applianceFindings?: readonly {
    readonly code: string;
    readonly level: "warning" | "error";
    readonly text: string;
  }[];
  /** The port of the node's read-only status page, when it is on. */
  readonly statusPort?: number;
  /**
   * The appliance service's check at its start that it cannot write outside its data area
   * (docs/STORAGE-NODE.md 8); absent outside the appliance.
   */
  readonly confinement?: {
    readonly at: string;
    readonly tried: number;
    readonly writable?: readonly string[];
    readonly dataError?: string;
  };
  /**
   * The appliance's own updates (docs/STORAGE-NODE.md 9): a version waiting for the restart, the
   * last look for one and its error, and the last version that did not start and fell back.
   */
  readonly update?: {
    readonly running: string;
    readonly staged?: string;
    readonly latest?: string;
    readonly lastCheck?: string;
    readonly lastError?: string;
    readonly lastFallback?: { readonly version: string; readonly at: string };
    readonly window: string;
    readonly mirror?: boolean;
  };
  readonly mail?: {
    readonly configured: boolean;
    readonly recipients: number;
    readonly sent: number;
    readonly failed: number;
    readonly lastSentAt?: string;
    readonly lastError?: string;
    readonly open?: readonly string[];
    /** The node's threshold of "Funkstille" in hours (24 by default). */
    readonly silenceHours?: number;
    /** When each kind of event was last mailed, e.g. `silence_contact`. */
    readonly lastSentByEvent?: Readonly<Record<string, string>>;
  };
}

/** The node's protocol version this client speaks. */
export const NODE_PROTOCOL_VERSION = 1;

const REQUEST_TIMEOUT_MS = 120_000;

/** A failed request to the node, with its status and error code. */
export class NodeRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = status === 404 ? "NotFound" : "NodeRequestError";
  }

  get $metadata(): { httpStatusCode: number } {
    return { httpStatusCode: this.status };
  }
}

/** The lowercase hex SHA-256 of a certificate (PEM or DER). */
export function certificateFingerprint(certificate: string | Buffer): string {
  const der = typeof certificate === "string" ? new X509Certificate(certificate).raw : certificate;
  return createHash("sha256").update(der).digest("hex");
}

/** The node answered with another certificate than the one kept at pairing. */
function certificateMismatch(): Error {
  return Object.assign(
    new Error("the storage node's certificate is not the one paired with this instance"),
    { code: "ERR_NODE_CERTIFICATE" },
  );
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Where the emergency drills keep their objects on a node (node-drill.ts). */
export const NODE_DRILL_PREFIX = "restow-drills/";

export class NodeStorageBackend implements StorageBackend {
  private readonly agent: https.Agent;
  private readonly base: URL;

  constructor(
    readonly location: NodeLocation,
    credentials: NodeCredentials,
  ) {
    this.base = new URL(location.url);
    if (this.base.protocol !== "https:") {
      throw new TypeError("a storage node is reached over https only");
    }
    const pinned = certificateFingerprint(location.certificate);
    this.agent = new https.Agent({
      keepAlive: true,
      cert: credentials.certificate,
      key: credentials.privateKey,
      minVersion: "TLSv1.3",
      // The node's certificate is self-signed: it is its own and only trusted authority, and the
      // identity check compares the fingerprint instead of the host name.
      ca: location.certificate,
      rejectUnauthorized: true,
      checkServerIdentity: (_host: string, certificate: PeerCertificate) => {
        const actual = certificate?.raw ? certificateFingerprint(certificate.raw) : "";
        return actual === pinned ? undefined : certificateMismatch();
      },
    });
  }

  private request(
    method: string,
    path: string,
    options: { headers?: Record<string, string>; body?: Buffer | Readable } = {},
  ): Promise<IncomingMessage> {
    const url = new URL(path, this.base);
    return new Promise((resolve, reject) => {
      const request = https.request(
        url,
        { method, agent: this.agent, headers: options.headers, timeout: REQUEST_TIMEOUT_MS },
        resolve,
      );
      request.on("error", reject);
      request.on("timeout", () =>
        request.destroy(new Error("the storage node did not answer in time")),
      );
      if (options.body === undefined) {
        request.end();
      } else if (Buffer.isBuffer(options.body)) {
        request.end(options.body);
      } else {
        pipeline(options.body, request).catch(reject);
      }
    });
  }

  /** Raise a non-2xx answer as the error it means; a 409 "locked" as {@link ObjectLockedError}. */
  private async check(key: string | null, response: IncomingMessage): Promise<IncomingMessage> {
    const status = response.statusCode ?? 0;
    if (status >= 200 && status < 300) {
      return response;
    }
    let code = "unknown";
    let lockedUntil: string | null = null;
    try {
      const body = JSON.parse((await readBody(response)).toString("utf8")) as {
        error?: string;
        lockedUntil?: string;
      };
      code = body.error ?? code;
      lockedUntil = body.lockedUntil ?? null;
    } catch {
      // A body that is not JSON keeps the status only.
    }
    if (status === 409 && code === "locked" && key !== null) {
      throw new ObjectLockedError(key, lockedUntil ? new Date(lockedUntil) : null);
    }
    throw new NodeRequestError(status, code, `the storage node answered ${status} (${code})`);
  }

  private objectPath(key: string): string {
    return `/v1/objects/${encodeKey(key)}`;
  }

  async put(key: string, data: Buffer | Readable, options?: PutOptions): Promise<void> {
    await assertKeyWritePermitted(key, data, () =>
      this.get(key).catch((error: unknown) => {
        if (isObjectNotFound(error)) {
          return null;
        }
        throw error;
      }),
    );
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    if (options?.retainUntil) {
      headers["x-restow-retain-until"] = options.retainUntil
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z");
    }
    if (Buffer.isBuffer(data)) {
      headers["content-length"] = String(data.length);
    }
    const response = await this.request("PUT", this.objectPath(key), { headers, body: data });
    await readBody(await this.check(key, response));
    noteStorageWrite(key);
  }

  async get(key: string): Promise<Buffer> {
    return readBody(await this.check(key, await this.request("GET", this.objectPath(key))));
  }

  async getStream(key: string): Promise<Readable> {
    return this.check(key, await this.request("GET", this.objectPath(key)));
  }

  async getRange(key: string, start: number, end: number): Promise<Readable> {
    return this.check(
      key,
      await this.request("GET", this.objectPath(key), {
        headers: { range: `bytes=${start}-${end}` },
      }),
    );
  }

  async head(key: string): Promise<HeadResult | null> {
    const response = await this.request("HEAD", this.objectPath(key));
    response.resume();
    if (response.statusCode === 404) {
      return null;
    }
    await this.check(key, response);
    const modified = response.headers["last-modified"];
    return {
      size: Number(response.headers["content-length"] ?? 0),
      ...(modified ? { lastModified: new Date(modified) } : {}),
    };
  }

  async listWithSizes(prefix: string): Promise<{ key: string; size: number }[]> {
    const response = await this.check(
      null,
      await this.request("GET", `/v1/list?prefix=${encodeURIComponent(prefix)}`),
    );
    const text = (await readBody(response)).toString("utf8");
    return text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { key: string; size: number });
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listWithSizes(prefix)).map((entry) => entry.key);
  }

  async delete(key: string): Promise<void> {
    assertDeletionPermitted(key);
    const response = await this.request("DELETE", this.objectPath(key));
    if (response.statusCode === 404) {
      response.resume();
      return;
    }
    await readBody(await this.check(key, response));
  }

  async retention(key: string): Promise<ObjectRetention | null> {
    const response = await this.request("GET", `/v1/retention/${encodeKey(key)}`);
    if (response.statusCode === 404) {
      response.resume();
      return null;
    }
    const body = JSON.parse((await readBody(await this.check(key, response))).toString("utf8")) as {
      lockedUntil: string | null;
      size: number;
      lastModified: string | null;
    };
    const until = body.lockedUntil ? new Date(body.lockedUntil) : null;
    return {
      // The node's lock cannot be shortened or bypassed by anyone: the strict mode.
      mode: until ? "COMPLIANCE" : null,
      retainUntil: until,
      lastModified: body.lastModified ? new Date(body.lastModified) : null,
      size: body.size,
    };
  }

  async setRetention(key: string, until: Date, _mode: ObjectLockMode): Promise<void> {
    const response = await this.request("PUT", `/v1/retention/${encodeKey(key)}`, {
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        JSON.stringify({ until: until.toISOString().replace(/\.\d{3}Z$/, "Z") }),
        "utf8",
      ),
    });
    await readBody(await this.check(key, response));
  }

  /**
   * A request the emergency drills make on purpose (node-drill.ts): a deletion, an overwrite or a
   * shorter lock of a drill object, sent to the node as it is. Restow's own guards
   * (deletion-guard.ts) would stop these before the node is asked, which proves nothing; this
   * goes past them and only for keys under {@link NODE_DRILL_PREFIX}, so it can never reach
   * backup data. Returns the node's answer instead of raising it.
   */
  async drillAttempt(
    action: "delete" | "overwrite" | "shorten",
    key: string,
    value: Buffer | Date,
  ): Promise<{ status: number; code: string }> {
    if (!key.startsWith(NODE_DRILL_PREFIX) || key.includes("..")) {
      throw new TypeError(`a drill attempt is made on drill objects only, not on ${key}`);
    }
    let response: IncomingMessage;
    if (action === "delete") {
      response = await this.request("DELETE", this.objectPath(key));
    } else if (action === "overwrite") {
      const body = value as Buffer;
      response = await this.request("PUT", this.objectPath(key), {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(body.length),
        },
        body,
      });
    } else {
      response = await this.request("PUT", `/v1/retention/${encodeKey(key)}`, {
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({ until: (value as Date).toISOString().replace(/\.\d{3}Z$/, "Z") }),
          "utf8",
        ),
      });
    }
    const status = response.statusCode ?? 0;
    let code = "";
    try {
      const text = (await readBody(response)).toString("utf8");
      code = text ? ((JSON.parse(text) as { error?: string }).error ?? "") : "";
    } catch {
      // A body that is not JSON keeps the status only.
    }
    return { status, code };
  }

  async freeSpace(): Promise<StorageSpace | null> {
    try {
      const response = await this.check(null, await this.request("GET", "/v1/space"));
      const body = JSON.parse((await readBody(response)).toString("utf8")) as {
        freeBytes: number;
        totalBytes: number;
      };
      return { freeBytes: body.freeBytes, totalBytes: body.totalBytes };
    } catch {
      return null;
    }
  }

  async rootState(): Promise<"present" | "empty" | "missing"> {
    return (await this.state()).root;
  }

  /** What the node says about itself: version, protocol, minimum lock, root, clock. */
  async state(): Promise<NodeState> {
    const response = await this.check(null, await this.request("GET", "/v1/state"));
    return JSON.parse((await readBody(response)).toString("utf8")) as NodeState;
  }

  /**
   * The node's status and metrics (GET /v1/status, node-status.ts), signed with the node's key.
   * The signature is checked against the certificate kept at pairing; a status that does not
   * verify is refused with {@link NodeStatusSignatureError}.
   */
  async status(): Promise<NodeStatus> {
    const response = await this.check(null, await this.request("GET", "/v1/status"));
    const body = JSON.parse((await readBody(response)).toString("utf8")) as {
      payload?: unknown;
      signature?: unknown;
    };
    if (typeof body.payload !== "string" || typeof body.signature !== "string") {
      throw new NodeStatusSignatureError("the node's status carries no signature");
    }
    const payload = Buffer.from(body.payload, "base64");
    const signature = Buffer.from(body.signature, "base64");
    const key = new X509Certificate(this.location.certificate).publicKey;
    if (!verify("sha256", payload, { key, dsaEncoding: "der" }, signature)) {
      throw new NodeStatusSignatureError(
        "the node's status is not signed by the certificate paired with this instance",
      );
    }
    return JSON.parse(payload.toString("utf8")) as NodeStatus;
  }

  /** Close the connections kept open. */
  close(): void {
    this.agent.destroy();
  }
}
