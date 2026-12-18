import { describe, expect, it } from "vitest";
import { type HostSource, hostMetrics, hostSampler, mapSlots } from "./host-metrics.js";

describe("hostMetrics", () => {
  it("reports the CPUs, the load of the last minute and the memory", () => {
    const source = {
      cpus: () => new Array(8).fill({ times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }),
      loadavg: () => [2.345, 1, 0.5],
      totalmem: () => 16e9,
      freemem: () => 4e9,
    } as unknown as HostSource;
    expect(hostMetrics(source)).toEqual({
      cpus: 8,
      load1: 2.35,
      memTotal: 16e9,
      memAvailable: 4e9,
    });
  });

  it("reports how busy the CPUs were since the last sample, not the load", () => {
    // Two CPUs; between the samples each works 30 ticks of 100 while the load says 6.
    let tick = 0;
    const cpu = () => ({
      times: { user: 20 * tick, nice: 0, sys: 10 * tick, idle: 70 * tick, irq: 0 },
    });
    const source = {
      cpus: () => [cpu(), cpu()],
      loadavg: () => [6, 5, 4],
      totalmem: () => 8e9,
      freemem: () => 2e9,
    } as unknown as HostSource;
    const sample = hostSampler(source);
    // Nothing to compare with yet: no busy share.
    expect(sample().cpuBusy).toBeUndefined();
    tick = 1;
    expect(sample()).toMatchObject({ cpus: 2, cpuBusy: 30, load1: 6 });
    // No time passed: no new share rather than a division by zero.
    expect(sample().cpuBusy).toBeUndefined();
  });

  it("reads this machine without failing", () => {
    const own = hostMetrics();
    expect(own.cpus).toBeGreaterThan(0);
    expect(own.memTotal).toBeGreaterThan(own.memAvailable);
  });
});

describe("mapSlots", () => {
  it("adds the places of backups, restores and checks, each queue's own or the default", () => {
    const handlers = [
      { queue: "backup" },
      { queue: "restore", concurrency: 1 },
      { queue: "verify" },
      { queue: "retention", concurrency: 5 },
    ];
    expect(mapSlots(handlers, 2)).toBe(5);
    expect(mapSlots([{ queue: "scrub" }], 2)).toBe(0);
  });
});
