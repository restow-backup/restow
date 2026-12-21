import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import {
  NODE_PROTOCOL_VERSION,
  type NodeCredentials,
  NodeStorageBackend,
  type NodeStorageLocation,
  parseNodeClientSecret,
  serializeNodeClientSecret,
  validateStorageLocation,
} from "@restow/core";
import { type Database, type StorageNodePairing, storageNodePairings } from "@restow/db";
import { and, eq, isNull } from "drizzle-orm";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { audit } from "../../lib/audit.js";
import { deleteSecret, readSecret, replaceSecret, storeSecret } from "../../lib/secrets.js";
import { type DbExecutor, withTenantTx } from "../../lib/tenant-context.js";
import { ProblemError } from "../../problem.js";
import { type RandomSource, randomBase62 } from "../apikeys/tokens.js";

/**
 * Pairing a storage node (docs/STORAGE-NODE.md, section 5).
 *
 * An admin starts a pairing and gets a code: `rsn1.` and base64url JSON `{u, t, k}` with the
 * address of this instance (`u`), a one-time token (`t`, an hour) and the SHA-256 of the public key
 * the node is to trust as this instance (`k`). At the node, `restow-store pair` redeems it:
 *
 *   1. GET  /api/v1/storage-node-pairing  (Bearer token)  -> this instance's public key; the node
 *      checks it against `k`, so a man in the middle of a plain HTTP connection cannot swap it;
 *   2. the node signs a client certificate for that key with its own key and accepts it;
 *   3. POST /api/v1/storage-node-pairing  (Bearer token)  -> the node's address, certificate and
 *      the signed client certificate. Restow connects to the node with them before it answers.
 *
 * The private key is made when the pairing starts and sealed into the tenant's secret store; it
 * never leaves it. A paired node becomes a target when the admin saves it ({@link claimPairing}).
 */

export const PAIRING_TOKEN_PREFIX = "rsn_";
const TOKEN = /^rsn_[0-9A-Za-z]{40}$/;
const KEY_LABEL = "restow/storage-node-pairing/v1";
const CODE_PREFIX = "rsn1.";
/** How long a code can be redeemed. */
export const PAIRING_LIFETIME_MS = 60 * 60_000;
/** How long Restow waits for the node when it checks the pairing. */
const NODE_CHECK_TIMEOUT_MS = 15_000;

export const NODE_PAIRING_AUDIT_ACTIONS = {
  started: "storage.node_pairing_started",
  paired: "storage.node_paired",
  revoked: "storage.node_pairing_revoked",
} as const;

type Env = Record<string, string | undefined>;

function problem(
  status: ContentfulStatusCode,
  title: string,
  detail: string,
  code: string,
): ProblemError {
  return new ProblemError(status, title, {
    type: `urn:restow:problem:storage-node-${code.replaceAll("_", "-")}`,
    detail,
    extensions: { code },
  });
}

/** The key the token hashes are made with, from BETTER_AUTH_SECRET (like cluster join tokens). */
function tokenKey(env: Env): Buffer {
  const secret = env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set");
  }
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(KEY_LABEL, "utf8").digest();
}

export function hashPairingToken(token: string, env: Env = process.env): string {
  return createHmac("sha256", tokenKey(env)).update(token, "utf8").digest("hex");
}

export function isWellFormedPairingToken(token: string): boolean {
  return TOKEN.test(token);
}

/** The lowercase hex SHA-256 of a public key's DER (SPKI). */
export function publicKeyFingerprint(publicKeyPem: string): string {
  const der = Buffer.from(
    publicKeyPem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, ""),
    "base64",
  );
  return createHash("sha256").update(der).digest("hex");
}

export interface PairingCode {
  readonly url: string;
  readonly token: string;
  readonly keyFingerprint: string;
}

export function encodePairingCode(code: PairingCode): string {
  const json = JSON.stringify({ u: code.url, t: code.token, k: code.keyFingerprint });
  return `${CODE_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
}

export function decodePairingCode(value: string): PairingCode | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith(CODE_PREFIX)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(trimmed.slice(CODE_PREFIX.length), "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (
      typeof parsed.u !== "string" ||
      typeof parsed.t !== "string" ||
      typeof parsed.k !== "string"
    ) {
      return null;
    }
    return { url: parsed.u, token: parsed.t, keyFingerprint: parsed.k };
  } catch {
    return null;
  }
}

/** The address of this instance as the node is to reach it: http(s) origin only. */
export function instanceOrigin(value: string | undefined | null): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export interface PairingActor {
  readonly id: string;
  readonly email: string;
  readonly ip: string | null;
}

export type PairingStatus = "pending" | "paired" | "used" | "expired" | "revoked";

export interface PairingDto {
  readonly id: string;
  readonly status: PairingStatus;
  readonly expiresAt: string;
  /** The node, once it paired. */
  readonly node: {
    readonly url: string;
    readonly fingerprint: string;
    readonly version: string | null;
    readonly minLockSeconds: number | null;
    readonly totalBytes: number | null;
    readonly freeBytes: number | null;
    readonly pairedAt: string;
  } | null;
  readonly targetId: string | null;
}

export interface StartedPairingDto extends PairingDto {
  /** Shown once: what the admin enters at the node. */
  readonly code: string;
  /** The SHA-256 of this instance's key, as the node shows it while pairing. */
  readonly keyFingerprint: string;
}

export function pairingStatus(row: StorageNodePairing, now: Date = new Date()): PairingStatus {
  if (row.revokedAt) {
    return "revoked";
  }
  if (row.usedAt) {
    return "used";
  }
  if (row.pairedAt) {
    return "paired";
  }
  return row.expiresAt.getTime() <= now.getTime() ? "expired" : "pending";
}

export function toPairingDto(row: StorageNodePairing, now: Date = new Date()): PairingDto {
  return {
    id: row.id,
    status: pairingStatus(row, now),
    expiresAt: row.expiresAt.toISOString(),
    node:
      row.pairedAt && row.nodeUrl && row.nodeFingerprint
        ? {
            url: row.nodeUrl,
            fingerprint: row.nodeFingerprint,
            version: row.nodeVersion,
            minLockSeconds: row.nodeMinLockSeconds,
            totalBytes: row.nodeTotalBytes,
            freeBytes: row.nodeFreeBytes,
            pairedAt: row.pairedAt.toISOString(),
          }
        : null,
    targetId: row.targetId,
  };
}

export interface StartPairingOptions {
  readonly env?: Env;
  readonly random?: RandomSource;
  readonly now?: () => Date;
}

/** Start pairing a storage node: a key pair for this instance and a one-time code. */
export async function startPairing(
  db: Database,
  tenantId: string,
  instanceUrl: string,
  actor: PairingActor,
  options: StartPairingOptions = {},
): Promise<StartedPairingDto> {
  const env = options.env ?? process.env;
  const now = options.now?.() ?? new Date();
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const token = `${PAIRING_TOKEN_PREFIX}${randomBase62(40, options.random ?? randomBytes)}`;
  const keyFingerprint = publicKeyFingerprint(publicKeyPem);
  const row = await withTenantTx(db, tenantId, async (tx) => {
    const secret = await storeSecret(tx, {
      tenantId,
      kind: "node_client",
      plaintext: JSON.stringify({ privateKey: privateKeyPem }),
    });
    const [inserted] = await tx
      .insert(storageNodePairings)
      .values({
        tenantId,
        tokenHash: hashPairingToken(token, env),
        clientPublicKey: publicKeyPem,
        clientSecretId: secret.id,
        expiresAt: new Date(now.getTime() + PAIRING_LIFETIME_MS),
        createdBy: actor.id,
      })
      .returning();
    if (!inserted) {
      throw new Error("storage node pairing insert returned no row");
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      ip: actor.ip,
      action: NODE_PAIRING_AUDIT_ACTIONS.started,
      target: inserted.id,
      targetType: "storage_node_pairing",
      details: { keyFingerprint, expiresAt: inserted.expiresAt.toISOString() },
    });
    return inserted;
  });
  return {
    ...toPairingDto(row, now),
    code: encodePairingCode({ url: instanceUrl, token, keyFingerprint }),
    keyFingerprint,
  };
}

async function loadPairing(tx: DbExecutor, tenantId: string, id: string) {
  const [row] = await tx
    .select()
    .from(storageNodePairings)
    .where(and(eq(storageNodePairings.tenantId, tenantId), eq(storageNodePairings.id, id)))
    .limit(1);
  if (!row) {
    throw problem(
      404,
      "Pairing not found",
      "There is no such pairing in this tenant.",
      "not_found",
    );
  }
  return row;
}

export async function getPairing(db: Database, tenantId: string, id: string): Promise<PairingDto> {
  return toPairingDto(await withTenantTx(db, tenantId, (tx) => loadPairing(tx, tenantId, id)));
}

/** Withdraw a pairing that did not become a target; its key is deleted. */
export async function revokePairing(
  db: Database,
  tenantId: string,
  id: string,
  actor: PairingActor,
): Promise<PairingDto> {
  const row = await withTenantTx(db, tenantId, async (tx) => {
    const current = await loadPairing(tx, tenantId, id);
    if (current.usedAt || current.revokedAt) {
      return current;
    }
    const [updated] = await tx
      .update(storageNodePairings)
      .set({ revokedAt: new Date(), clientSecretId: null })
      .where(eq(storageNodePairings.id, id))
      .returning();
    if (current.clientSecretId) {
      await deleteSecret(tx, { id: current.clientSecretId, tenantId });
    }
    await audit(tx, {
      tenantId,
      actor: actor.email,
      actorUserId: actor.id,
      ip: actor.ip,
      action: NODE_PAIRING_AUDIT_ACTIONS.revoked,
      target: id,
      targetType: "storage_node_pairing",
      details: {},
    });
    return updated ?? current;
  });
  return toPairingDto(row);
}

// ---------------------------------------------------------------------------
// Redemption by the node (public route, no session)
// ---------------------------------------------------------------------------

const invalidToken = () =>
  problem(
    401,
    "Pairing code not valid",
    "The pairing code is unknown, used, withdrawn or expired. Start a new pairing in Restow.",
    "invalid_token",
  );

/** Look the token up on the installation role (no tenant is known yet). */
async function redeemable(
  installation: Database,
  token: string,
  env: Env,
  now: Date,
): Promise<StorageNodePairing> {
  if (!isWellFormedPairingToken(token)) {
    throw invalidToken();
  }
  const [row] = await installation
    .select()
    .from(storageNodePairings)
    .where(eq(storageNodePairings.tokenHash, hashPairingToken(token, env)))
    .limit(1);
  if (!row || row.usedAt || row.revokedAt || row.expiresAt.getTime() <= now.getTime()) {
    throw invalidToken();
  }
  return row;
}

export interface PairingKeyResponse {
  readonly publicKey: string;
  readonly protocol: number;
}

/** Step 1: the public key the node is to sign a client certificate for. */
export async function pairingKey(
  installation: Database,
  token: string,
  env: Env = process.env,
  now: Date = new Date(),
): Promise<PairingKeyResponse> {
  const row = await redeemable(installation, token, env, now);
  return { publicKey: row.clientPublicKey, protocol: NODE_PROTOCOL_VERSION };
}

export interface CompletePairingInput {
  readonly token: string;
  readonly ip: string | null;
  /** Where Restow reaches the node: `https://host[:port]`. */
  readonly address: string;
  /** The node's own certificate (PEM). */
  readonly certificate: string;
  /** The client certificate the node signed for this instance's key (PEM). */
  readonly clientCertificate: string;
}

/** How Restow checks the node before it says yes; replaced in tests. */
export type NodeCheck = (
  location: NodeStorageLocation,
  credentials: NodeCredentials,
) => Promise<{
  readonly protocol: number;
  readonly version: string;
  readonly minLockSeconds: number;
  readonly totalBytes: number | null;
  readonly freeBytes: number | null;
}>;

/** Attempts of {@link checkNode}: a node that has just accepted the certificate may need a moment. */
const NODE_CHECK_ATTEMPTS = 3;
const NODE_CHECK_PAUSE_MS = 2_000;

async function checkNodeOnce(
  location: NodeStorageLocation,
  credentials: NodeCredentials,
): ReturnType<NodeCheck> {
  const backend = new NodeStorageBackend(location, credentials);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(Object.assign(new Error("the node did not answer in time"), { code: "ETIMEDOUT" })),
      NODE_CHECK_TIMEOUT_MS,
    );
  });
  try {
    const state = await Promise.race([backend.state(), deadline]);
    const space = await Promise.race([backend.freeSpace(), deadline]);
    return {
      protocol: state.protocol,
      version: state.version,
      minLockSeconds: state.minLockSeconds,
      totalBytes: space?.totalBytes ?? null,
      freeBytes: space?.freeBytes ?? null,
    };
  } finally {
    clearTimeout(timer);
    backend.close();
  }
}

export const checkNode: NodeCheck = async (location, credentials) => {
  let last: unknown;
  for (let attempt = 1; attempt <= NODE_CHECK_ATTEMPTS; attempt++) {
    try {
      return await checkNodeOnce(location, credentials);
    } catch (error) {
      last = error;
      if (attempt < NODE_CHECK_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, NODE_CHECK_PAUSE_MS));
      }
    }
  }
  throw last;
};

function describeCheckError(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error ? error.message : String(error);
  return typeof code === "string" ? `${code}: ${message}`.slice(0, 300) : message.slice(0, 300);
}

/** Step 3: the node's address and certificates; Restow checks the node, then records it. */
export async function completePairing(
  installation: Database,
  db: Database,
  input: CompletePairingInput,
  options: { env?: Env; now?: Date; check?: NodeCheck } = {},
): Promise<PairingDto> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const row = await redeemable(installation, input.token, env, now);

  const validation = validateStorageLocation("node", {
    url: input.address,
    certificate: input.certificate,
  });
  if (!validation.ok || validation.location.kind !== "node") {
    const fields = validation.ok ? "" : validation.issues.map((issue) => issue.field).join(", ");
    throw problem(
      400,
      "Address or certificate not usable",
      `The node's address must be https://host[:port] and its certificate a PEM certificate (${fields}).`,
      "invalid_node",
    );
  }
  const location = validation.location;
  if (row.pairedAt) {
    // A repeated call after a lost answer is fine; another node may not take the pairing over.
    if (row.nodeFingerprint === location.fingerprint) {
      return toPairingDto(row, now);
    }
    throw problem(
      409,
      "Already paired",
      "This code already paired another node.",
      "already_paired",
    );
  }

  let client: X509Certificate;
  let node: X509Certificate;
  try {
    client = new X509Certificate(input.clientCertificate);
    node = new X509Certificate(location.certificate);
  } catch {
    throw problem(
      400,
      "Client certificate not readable",
      "Send the client certificate as PEM.",
      "invalid_client_certificate",
    );
  }
  const clientKey = client.publicKey.export({ type: "spki", format: "pem" }).toString();
  if (
    publicKeyFingerprint(clientKey) !== publicKeyFingerprint(row.clientPublicKey) ||
    !client.verify(node.publicKey)
  ) {
    throw problem(
      400,
      "Client certificate does not match",
      "The client certificate must be for this instance's key and signed by the node's own key.",
      "client_certificate_mismatch",
    );
  }
  if (!row.clientSecretId) {
    throw invalidToken();
  }
  const secretRef = { id: row.clientSecretId, tenantId: row.tenantId };
  const sealed = await readSecret(db, secretRef);
  const privateKey = sealed ? (JSON.parse(sealed) as { privateKey?: unknown }).privateKey : null;
  if (typeof privateKey !== "string") {
    throw invalidToken();
  }
  const credentials = { certificate: input.clientCertificate.trim().concat("\n"), privateKey };

  let state: Awaited<ReturnType<NodeCheck>>;
  try {
    state = await (options.check ?? checkNode)(location, credentials);
  } catch (error) {
    // Not used up: the address or a firewall is corrected and the node tries again.
    throw problem(
      502,
      "Node not reachable from Restow",
      `Restow could not reach the node at ${location.url} with the new certificates (${describeCheckError(error)}). Check the address, the port and the firewall between Restow and the node.`,
      "node_unreachable",
    );
  }
  if (state.protocol !== NODE_PROTOCOL_VERSION) {
    throw problem(
      409,
      "Different protocol",
      `The node speaks protocol ${state.protocol}; this instance speaks ${NODE_PROTOCOL_VERSION}. Update the older side.`,
      "protocol_mismatch",
    );
  }

  const updated = await withTenantTx(db, row.tenantId, async (tx) => {
    const [current] = await tx
      .update(storageNodePairings)
      .set({
        nodeUrl: location.url,
        nodeCertificate: location.certificate,
        nodeFingerprint: location.fingerprint,
        nodeVersion: state.version.slice(0, 64),
        nodeMinLockSeconds: state.minLockSeconds,
        nodeTotalBytes: state.totalBytes,
        nodeFreeBytes: state.freeBytes,
        pairedAt: now,
        pairedFrom: input.ip,
      })
      .where(eq(storageNodePairings.id, row.id))
      .returning();
    await replaceSecret(tx, secretRef, serializeNodeClientSecret(credentials));
    await audit(tx, {
      tenantId: row.tenantId,
      actor: "storage-node",
      actorUserId: null,
      ip: input.ip,
      action: NODE_PAIRING_AUDIT_ACTIONS.paired,
      target: row.id,
      targetType: "storage_node_pairing",
      details: {
        url: location.url,
        fingerprint: location.fingerprint,
        version: state.version,
        minLockSeconds: state.minLockSeconds,
      },
    });
    return current ?? row;
  });
  return toPairingDto(updated, now);
}

// ---------------------------------------------------------------------------
// Becoming a target
// ---------------------------------------------------------------------------

const notPaired = () =>
  problem(
    409,
    "Node not paired",
    "The pairing is not (or no longer) waiting to be saved: pair the node first, or start a new pairing.",
    "not_paired",
  );

/** The location of a paired node, for the checks before a target is created. */
export async function pairedLocation(
  db: Database,
  tenantId: string,
  pairingId: string,
): Promise<{ location: NodeStorageLocation; credentials: NodeCredentials }> {
  const row = await withTenantTx(db, tenantId, (tx) => loadPairing(tx, tenantId, pairingId));
  if (pairingStatus(row) !== "paired" || !row.clientSecretId) {
    throw notPaired();
  }
  const validation = validateStorageLocation("node", {
    url: row.nodeUrl,
    certificate: row.nodeCertificate,
  });
  if (!validation.ok || validation.location.kind !== "node") {
    throw notPaired();
  }
  const sealed = await readSecret(db, { id: row.clientSecretId, tenantId });
  if (!sealed) {
    throw notPaired();
  }
  return { location: validation.location, credentials: parseNodeClientSecret(sealed) };
}

/**
 * In the transaction that creates the target: mark the pairing used and hand its client secret
 * to the target. Refuses a pairing that is not paired (anymore), so one node certificate never
 * serves two targets. {@link linkPairingTarget} records the new target afterwards.
 */
export async function claimPairing(
  tx: DbExecutor,
  tenantId: string,
  pairingId: string,
  now: Date = new Date(),
): Promise<string> {
  const row = await loadPairing(tx, tenantId, pairingId);
  if (pairingStatus(row, now) !== "paired" || !row.clientSecretId) {
    throw notPaired();
  }
  const claimed = await tx
    .update(storageNodePairings)
    .set({ usedAt: now })
    .where(
      and(
        eq(storageNodePairings.id, pairingId),
        eq(storageNodePairings.tenantId, tenantId),
        isNull(storageNodePairings.usedAt),
        isNull(storageNodePairings.revokedAt),
      ),
    )
    .returning({ id: storageNodePairings.id });
  if (claimed.length !== 1) {
    throw notPaired();
  }
  return row.clientSecretId;
}

export async function linkPairingTarget(
  tx: DbExecutor,
  tenantId: string,
  pairingId: string,
  targetId: string,
): Promise<void> {
  await tx
    .update(storageNodePairings)
    .set({ targetId })
    .where(and(eq(storageNodePairings.id, pairingId), eq(storageNodePairings.tenantId, tenantId)));
}
