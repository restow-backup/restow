// The reading emergency drill (./restore-drill.ts) against a real chunk store on disk: the keys
// are opened from the store with the master key, a restore point is found by listing, and the
// sample reconstructs; a wrong master key, a damaged chunk and a target without restore points
// end as they must.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkIdKeyFor } from "@restow/cli";
import {
  type Dek,
  encryptChunk,
  LocalStorageBackend,
  MANIFEST_VERSION,
  PackWriter,
  type SnapshotManifest,
  serializeManifest,
  storedId,
  wrapDek,
} from "@restow/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_DRILL_OBJECTS,
  runRestoreDrill,
  runWholeObjectDrill,
  sampleObjects,
} from "./restore-drill.js";

const TENANT = "tenant-drill";
const dek: Dek = { version: 1, material: Buffer.alloc(32, 0x08) };
const kek = Buffer.alloc(32, 0x11);
const hmac = chunkIdKeyFor(TENANT, [dek]) as Buffer;

let root: string;
let keyFile: string;

async function store(name: string, damage = false): Promise<LocalStorageBackend> {
  const backend = new LocalStorageBackend(join(root, name));
  await backend.put(`tenants/${TENANT}/keys/1`, wrapDek(kek, dek));
  const writer = new PackWriter(TENANT);
  const objects: SnapshotManifest["objects"] = [];
  for (let i = 0; i < 3; i++) {
    const data = Buffer.from(`object ${i} of the drill`);
    const id = storedId(hmac, data);
    const sealed = encryptChunk(dek, data, id);
    if (damage && i === 1) {
      sealed[sealed.length - 1] ^= 0xff;
    }
    writer.append(id, sealed);
    objects.push({
      path: `docs/${i}.txt`,
      size: data.length,
      mtime: 0,
      chunks: [id.toString("hex")],
    });
  }
  const pack = `tenants/${TENANT}/packs/00/pack-1`;
  await backend.put(pack, writer.finalize());
  const manifest: SnapshotManifest = {
    version: MANIFEST_VERSION,
    tenantId: TENANT,
    snapshotId: "snap-1",
    createdAt: Date.UTC(2026, 11, 29),
    source: { type: "m365", id: "mailbox-1" },
    packs: [pack],
    objects,
  };
  await backend.put(
    `tenants/${TENANT}/manifests/snap-1.json.zst`,
    await serializeManifest(manifest),
  );
  return backend;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "restow-drill-"));
  keyFile = join(root, "kek.key");
  await writeFile(keyFile, kek.toString("hex"), "utf8");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the reading emergency drill", () => {
  it("reads a restore point with the master key alone and hash-checks the sample [VERIFY-010]", async () => {
    const result = await runRestoreDrill(await store("good"), TENANT, { keyRef: keyFile });
    expect(result.steps.map((s) => `${s.step}:${s.result}`)).toEqual([
      "keys:ok",
      "restore_point:ok",
      "index:ok",
      "objects:ok",
    ]);
    expect(result.outcome).toBe("passed");
    expect(result.key).toBe(`tenants/${TENANT}/manifests/snap-1.json.zst`);
    expect(result.bytes).toBe(3 * "object 0 of the drill".length);
  });

  it("fails when the master key does not open the keys, or an object does not reconstruct [VERIFY-010]", async () => {
    const wrongKey = join(root, "wrong.key");
    await writeFile(wrongKey, Buffer.alloc(32, 0x22).toString("hex"), "utf8");
    const keys = await runRestoreDrill(await store("keys"), TENANT, { keyRef: wrongKey });
    expect(keys.outcome).toBe("failed");
    expect(keys.steps.at(-1)?.step).toBe("keys");

    const damaged = await runRestoreDrill(await store("damaged", true), TENANT, {
      keyRef: keyFile,
    });
    expect(damaged.outcome).toBe("failed");
    expect(damaged.steps.at(-1)).toMatchObject({ step: "objects", result: "failed" });
    expect(damaged.steps.at(-1)?.answer).toMatch(
      /^1 of 3 objects did not reconstruct: docs\/1\.txt/,
    );
  });

  it("skips a target without a restore point of the tenant", async () => {
    const empty = new LocalStorageBackend(join(root, "empty"));
    const result = await runRestoreDrill(empty, TENANT, { keyRef: keyFile });
    expect(result.outcome).toBe("skipped");
  });

  it("samples at most the count and the bytes it may read", () => {
    const objects = Array.from({ length: 80 }, (_, i) => ({
      path: `f${i}`,
      size: 10,
      mtime: 0,
      chunks: ["ab"],
    }));
    const manifest = { objects } as unknown as SnapshotManifest;
    expect(sampleObjects(manifest, () => 0.5)).toHaveLength(MAX_DRILL_OBJECTS);
    const huge = {
      objects: [{ path: "big", size: 2 ** 40, mtime: 0, chunks: ["ab"] }],
    } as unknown as SnapshotManifest;
    expect(sampleObjects(huge, () => 0.5).map((o) => o.path)).toEqual(["big"]);
  });

  it("restores a whole restore point into a scratch folder, checks and deletes it [VERIFY-012]", async () => {
    const scratch = join(root, "scratch");
    const pick = {
      manifestKey: `tenants/${TENANT}/manifests/snap-1.json.zst`,
      name: "mailbox-1",
      byteSize: 60,
    };
    const result = await runWholeObjectDrill(await store("whole"), TENANT, pick, {
      keyRef: keyFile,
      scratchDir: scratch,
      reserveBytes: 0,
    });
    expect(result.steps.map((s) => `${s.step}:${s.result}`)).toEqual([
      "space:ok",
      "keys:ok",
      "restore_point:ok",
      "index:ok",
      "restore:ok",
      "cleanup:ok",
    ]);
    expect(result.outcome).toBe("passed");
    expect(result.bytes).toBe(3 * "object 0 of the drill".length);
    expect(await readdir(scratch)).toEqual([]);

    const damaged = await runWholeObjectDrill(await store("whole-damaged", true), TENANT, pick, {
      keyRef: keyFile,
      scratchDir: scratch,
      reserveBytes: 0,
    });
    expect(damaged.outcome).toBe("failed");
    expect(damaged.steps.find((s) => s.step === "restore")?.answer).toMatch(/docs\/1\.txt/);
    expect(await readdir(scratch)).toEqual([]);
  });

  it("does not start a whole restore without the space for it", async () => {
    const result = await runWholeObjectDrill(
      await store("tight"),
      TENANT,
      {
        manifestKey: `tenants/${TENANT}/manifests/snap-1.json.zst`,
        name: "big",
        byteSize: 2 ** 60,
      },
      { keyRef: keyFile, scratchDir: join(root, "scratch-tight") },
    );
    expect(result.outcome).toBe("error");
    expect(result.steps).toEqual([expect.objectContaining({ step: "space", result: "error" })]);
  });
});
