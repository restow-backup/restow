import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  NodeStorageBackend,
  openAccessCode,
  type StorageBackend,
  validateStorageLocation,
} from "@restow/core";

/**
 * A storage node read with its emergency access (docs/STORAGE-NODE.md, section 10), in one of two
 * forms:
 *
 * - `--storage node:<file>`: the access file of `restow-store emergency-access` (or the one the
 *   appliance's console wrote onto a USB stick);
 * - `--storage node:https://<node>:8443`: with the emergency access code of `restow-store
 *   emergency-code` or the appliance's console, from RESTOW_NODE_ACCESS_CODE or asked for.
 *
 * The access may read and list only; the node refuses every write from it.
 */

/** Where the code comes from when RESTOW_NODE_ACCESS_CODE is not set: a question on the terminal. */
export type CodeReader = (url: string) => Promise<string>;

export const askForCode: CodeReader = async (url) => {
  if (!process.stdin.isTTY) {
    throw new Error(
      `--storage node:${url}: set RESTOW_NODE_ACCESS_CODE to the node's emergency access code`,
    );
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await prompt.question(`Emergency access code of ${url}: `);
  } finally {
    prompt.close();
  }
};

export const NODE_STORAGE_PREFIX = "node:";

interface AccessFile {
  version: number;
  kind: string;
  url: string;
  nodeCertificate: string;
  certificate: string;
  privateKey: string;
}

function isAccessFile(value: unknown): value is AccessFile {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.version === 1 &&
    record.kind === "restow-node-access" &&
    typeof record.url === "string" &&
    typeof record.nodeCertificate === "string" &&
    typeof record.certificate === "string" &&
    typeof record.privateKey === "string"
  );
}

/** Whether a `--storage` value names a storage node instead of a directory. */
export function isNodeStorage(value: string): boolean {
  return value.startsWith(NODE_STORAGE_PREFIX);
}

/** Open a storage node from its emergency access file or with its emergency access code. */
export async function openNodeAccess(
  value: string,
  readCode: CodeReader = askForCode,
): Promise<StorageBackend> {
  const rest = value.slice(NODE_STORAGE_PREFIX.length);
  if (rest.startsWith("https://")) {
    return openWithCode(value, rest, readCode);
  }
  const path = rest;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `--storage ${value}: not a readable access file (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isAccessFile(parsed)) {
    throw new Error(
      `--storage ${value}: not an emergency access file of a storage node (made by restow-store emergency-access)`,
    );
  }
  const validation = validateStorageLocation("node", {
    url: parsed.url,
    certificate: parsed.nodeCertificate,
  });
  if (!validation.ok || validation.location.kind !== "node") {
    throw new Error(`--storage ${value}: the node's address or certificate is not usable`);
  }
  return new NodeStorageBackend(validation.location, {
    certificate: parsed.certificate,
    privateKey: parsed.privateKey,
  });
}

async function openWithCode(
  value: string,
  url: string,
  readCode: CodeReader,
): Promise<StorageBackend> {
  const typed = process.env.RESTOW_NODE_ACCESS_CODE?.trim() || (await readCode(url));
  let access: Awaited<ReturnType<typeof openAccessCode>>;
  try {
    access = await openAccessCode(url, typed);
  } catch (error) {
    throw new Error(
      `--storage ${value}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const validation = validateStorageLocation("node", { url, certificate: access.nodeCertificate });
  if (!validation.ok || validation.location.kind !== "node") {
    throw new Error(`--storage ${value}: the node's address or certificate is not usable`);
  }
  const backend = new NodeStorageBackend(validation.location, {
    certificate: access.certificate,
    privateKey: access.privateKey,
  });
  // The node checks the key only after the handshake: one read says whether it knows the code.
  try {
    await backend.head("restow-node-access-check");
  } catch {
    throw new Error(
      `--storage ${value}: the node does not accept this code (withdrawn, or the code of another node)`,
    );
  }
  return backend;
}
