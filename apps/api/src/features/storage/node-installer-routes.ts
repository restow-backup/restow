import {
  ENDPOINT_QUEUES,
  markNodeInstallerQueued,
  nodeInstallerStoreDir,
  readReleaseKey,
  verifiedNodeInstaller,
} from "@restow/core";
import { Hono } from "hono";
import { db } from "../../db.js";
import { requireFeature } from "../../lib/features.js";
import { requireTenant, type TenantEnv } from "../../middleware/session.js";
import { ProblemError } from "../../problem.js";
import { agentRoot } from "../endpoints/distribution.js";
import { adminForDownload, recoveryIsoResponse } from "../endpoints/recovery-iso.js";
import { isMissingQueueSchema, jobQueue } from "../jobs/queue.js";
import { nodeInstallerState, servableNodeInstaller } from "./node-installer.js";

/**
 * /api/v1/storage-node-installer: what a storage node is set up from (node-installer.ts,
 * docs/STORAGE-NODE.md 9.1), and the copy of the appliance's ISO on this instance.
 *
 *   GET  /             the installer ISO and the pinned image (tenant admins)
 *   POST /fetch        keep the ISO on this instance: the worker downloads and checks it (202;
 *                      appliance only)
 *   GET  /file/:file   the verified copy (appliance only; a plain navigation, so the tenant may
 *                      come as `?tenant=`)
 */
export const storageNodeInstallerRoutes = new Hono<TenantEnv>();

storageNodeInstallerRoutes.get("/", requireTenant("tenant_admin"), async (c) => {
  c.header("Cache-Control", "no-store");
  return c.json(await nodeInstallerState());
});

storageNodeInstallerRoutes.post("/fetch", requireTenant("tenant_admin"), async (c) => {
  await requireFeature("storageNode.appliance");
  const storeDir = nodeInstallerStoreDir();
  if (!storeDir) {
    throw new ProblemError(409, "No place for the ISO", {
      type: "urn:restow:problem:node-installer-no-store",
      detail:
        "This installation has no data volume for the ISO. Set RESTOW_NODE_ISO_STORE_DIR, or download the ISO from the release.",
    });
  }
  const key = await readReleaseKey().catch(() => "");
  const release = await verifiedNodeInstaller(agentRoot(), key || null);
  if (!release.ok) {
    throw new ProblemError(409, "No installer ISO for this release", {
      type: "urn:restow:problem:node-installer-unavailable",
      detail: "The release's signed checksums list no installer ISO of the storage node.",
      extensions: { problem: release.problem },
    });
  }
  const state = await nodeInstallerState({ storeDir });
  const status = state.iso.local?.status;
  if (status === "verified" || status === "queued" || status === "fetching") {
    return c.json(state, 200);
  }
  await markNodeInstallerQueued(storeDir, release.candidate);
  try {
    await jobQueue(db).send(
      ENDPOINT_QUEUES.nodeInstaller,
      {},
      {
        singletonKey: ENDPOINT_QUEUES.nodeInstaller,
      },
    );
  } catch (error) {
    if (!isMissingQueueSchema(error)) {
      throw error;
    }
    throw new ProblemError(503, "Job queue not ready", {
      type: "urn:restow:problem:queue-not-ready",
      detail: "The worker has not started yet. Try again in a moment.",
    });
  }
  return c.json(await nodeInstallerState({ storeDir }), 202);
});

storageNodeInstallerRoutes.get("/file/:file", adminForDownload, async (c) => {
  await requireFeature("storageNode.appliance");
  const file = c.req.param("file");
  const found = await servableNodeInstaller(file);
  if (!found) {
    throw new ProblemError(404, "Not Found", {
      detail: "This installation holds no verified copy of that file.",
    });
  }
  return recoveryIsoResponse(found, file);
});
