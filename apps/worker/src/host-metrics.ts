import os from "node:os";

/**
 * What a worker reports of its host with every heartbeat, for the server column of the capacity
 * map (apps/api features/capacity/map/read.ts): the CPUs, how busy they were since the last
 * heartbeat, the load of the last minute and the memory, total and available. Inside a container
 * these are the host's figures, which is what the map shows: whether the machine Restow runs on
 * has room. Never a hostname or an address.
 *
 * `cpuBusy` is what the map shows as CPU (0.6.3). The load average is not: on Linux it counts
 * the processes waiting for a disk or the network as well, and a backup host waits on them most
 * of the time, so its load stays above its CPUs while they are mostly idle (the map showed 100 %).
 */
export interface HostMetrics {
  cpus: number;
  /** The share of the CPUs' time spent working since the last sample, 0 to 100; absent on the first. */
  cpuBusy?: number;
  load1: number;
  memTotal: number;
  memAvailable: number;
}

/** The parts of node:os read here, so a test can pass its own. */
export type HostSource = Pick<typeof os, "cpus" | "loadavg" | "totalmem" | "freemem">;

interface CpuTicks {
  busy: number;
  total: number;
}

/**
 * Busy and total ticks over all CPUs. libuv reads /proc/stat on Linux: user, nice, sys, idle and
 * irq; the time waiting for I/O is in none of them, so it counts neither as busy nor at all.
 */
function ticksOf(source: HostSource): CpuTicks {
  let busy = 0;
  let total = 0;
  for (const { times } of source.cpus()) {
    const working = times.user + times.nice + times.sys + times.irq;
    busy += working;
    total += working + times.idle;
  }
  return { busy, total };
}

/**
 * A sampler for the heartbeat: each call reports the host, with the CPUs' busy share since the
 * call before.
 */
export function hostSampler(source: HostSource = os): () => HostMetrics {
  let previous: CpuTicks | null = null;
  return () => {
    const ticks = ticksOf(source);
    const elapsed = previous ? ticks.total - previous.total : 0;
    const busy =
      previous && elapsed > 0
        ? Math.min(100, Math.max(0, ((ticks.busy - previous.busy) / elapsed) * 100))
        : null;
    previous = ticks;
    const [load1 = 0] = source.loadavg();
    return {
      cpus: source.cpus().length,
      ...(busy === null ? {} : { cpuBusy: Math.round(busy * 10) / 10 }),
      load1: Math.round(load1 * 100) / 100,
      memTotal: source.totalmem(),
      // libuv reads MemAvailable on Linux: what can be used without swapping, caches included.
      memAvailable: source.freemem(),
    };
  };
}

/** One look at the host, without a busy share (there is nothing to compare with). */
export function hostMetrics(source: HostSource = os): HostMetrics {
  return hostSampler(source)();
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
