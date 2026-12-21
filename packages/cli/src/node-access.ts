import { readFileSync } from "node:fs";
import { NodeStorageBackend, type StorageBackend, validateStorageLocation } from "@restow/core";

/**
 * A storage node read with its emergency access (docs/STORAGE-NODE.md, section 10): `--storage
 * node:<file>`, where the file is what `restow-store emergency-access` printed once. The access may
 * read and list only; the node refuses every write from it.
 */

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

/** Open a storage node from its emergency access file. */
export function openNodeAccess(value: string): StorageBackend {
  const path = value.slice(NODE_STORAGE_PREFIX.length);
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
