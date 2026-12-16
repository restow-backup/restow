import os from "node:os";

/**
 * What a worker reports of its host with every heartbeat, for the server column of the capacity
 * map (apps/api features/capacity/map/read.ts): the CPUs, the load of the last minute and the
 * memory, total and available. Inside a container these are the host's figures, which is what the
 * map shows: whether the machine Restow runs on has room. Never a hostname or an address.
 */
export interface HostMetrics {
  cpus: number;
  load1: number;
  memTotal: number;
  memAvailable: number;
}

/** The parts of node:os read here, so a test can pass its own. */
export type HostSource = Pick<typeof os, "cpus" | "loadavg" | "totalmem" | "freemem">;

export function hostMetrics(source: HostSource = os): HostMetrics {
  const [load1 = 0] = source.loadavg();
  return {
    cpus: source.cpus().length,
    load1: Math.round(load1 * 100) / 100,
    memTotal: source.totalmem(),
    // libuv reads MemAvailable on Linux: what can be used without swapping, caches included.
    memAvailable: source.freemem(),
  };
}

/** The queues whose places the map compares with the jobs waiting for one. */
const MAP_QUEUES: ReadonlySet<string> = new Set(["backup", "restore", "verify"]);

/** The places this worker offers to backups, restores and checks together. */
export function mapSlots(
  handlers: readonly { queue: string; concurrency?: number }[],
  concurrency: number,
): number {
  return handlers
    .filter((handler) => MAP_QUEUES.has(handler.queue))
    .reduce((sum, handler) => sum + (handler.concurrency ?? concurrency), 0);
}
