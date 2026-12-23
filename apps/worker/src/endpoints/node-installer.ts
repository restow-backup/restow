/**
 * The copy of the storage node's installer ISO on this instance (docs/STORAGE-NODE.md 9.1): one
 * pass of `fetchNodeInstaller` from @restow/core, queued by the api when an administrator asks for
 * it. A pass that failed for a reason worth another try soon (the network, a cut-off transfer)
 * throws, so the queue retries it and the next attempt continues the file.
 */
import {
  fetchNodeInstaller,
  type NodeInstallerFetchOptions,
  type NodeInstallerFetchResult,
  nodeInstallerStoreDir,
} from "@restow/core";
import type { EndpointJobDeps } from "./common.js";

/** The pass failed for a reason worth a retry soon; the state file says which. */
export class NodeInstallerRetryError extends Error {
  constructor(readonly result: NodeInstallerFetchResult) {
    super(`storage node installer ISO: ${result.state.problem ?? "failed"}`);
    this.name = "NodeInstallerRetryError";
  }
}

export function nodeInstallerOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): NodeInstallerFetchOptions {
  return { storeDir: nodeInstallerStoreDir(env) };
}

export async function endpointNodeInstaller(
  deps: Pick<EndpointJobDeps, "runtime">,
  options: NodeInstallerFetchOptions = nodeInstallerOptionsFromEnv(),
): Promise<NodeInstallerFetchResult> {
  const { logger } = deps.runtime;
  const result = await fetchNodeInstaller(options);
  const { state } = result;
  const fields = {
    status: state.status,
    version: state.version,
    fileName: state.fileName,
    problem: state.problem,
    detail: state.detail,
  };
  if (result.busy) {
    logger.info("storage node installer pass skipped, another pass holds the store", fields);
  } else if (state.status === "failed") {
    logger.warn("storage node installer pass failed", fields);
  } else {
    logger.info("storage node installer pass", fields);
  }
  if (result.transient) {
    throw new NodeInstallerRetryError(result);
  }
  return result;
}
