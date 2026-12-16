import { beforeAll, describe, expect, it } from "vitest";
import { i18n } from "@/i18n";
import "../i18n.js";

import { MAP } from "./fixtures.js";
import {
  barPercent,
  bottleneckText,
  fillTexts,
  flowColor,
  nodeFacts,
  nodeLine,
  nodeName,
  totalsText,
} from "./presenters.js";

const t = (key: string, values?: Record<string, unknown>) => i18n.t(`resources:${key}`, values);
const node = (id: string) => {
  const found = MAP.nodes.find((entry) => entry.id === id);
  if (!found) throw new Error(id);
  return found;
};

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

describe("the words of the capacity map", () => {
  it("names a group by its kind, a target by its name and the server as Restow's", () => {
    expect(nodeName(node("source:kind:m365"), t)).toBe("Microsoft 365");
    expect(nodeName(node("source:kind:server"), t)).toBe("Servers");
    expect(nodeName(node("server"), t)).toBe("Restow server");
    expect(nodeName(node("target:nas"), t)).toBe("NAS Keller");
    expect(nodeName(node("target:installation_default"), t)).toBe("Default storage");
  });

  it("says what runs under a node, and whose target it is over all tenants", () => {
    expect(nodeLine(node("source:kind:m365"), { all: true }, t, "en")).toBe("2 runs · 40 MB/s");
    expect(nodeLine(node("source:kind:imap"), { all: true }, t, "en")).toBe("3 sources");
    expect(nodeLine(node("target:nas"), { all: true }, t, "en")).toBe(
      "Local storage · Alpha AG · 2 runs · 40 MB/s",
    );
    expect(nodeLine(node("target:nas"), { all: false }, t, "en")).toBe(
      "Local storage · 2 runs · 40 MB/s",
    );
    expect(nodeLine(node("server"), { all: true }, t, "en")).toBe("CPU 46 % · RAM 61 %");
  });

  it("fills a bar only where the size is known and warns of a target full soon", () => {
    expect(barPercent(node("target:nas"))).toBe(75);
    expect(barPercent(node("target:installation_default"))).toBeNull();
    expect(barPercent(node("server"))).toBe(46);
    expect(fillTexts(node("target:nas"), t, "en")).toEqual({
      used: "15 TB / 20 TB",
      forecast: "full in about 41 days",
      soon: true,
    });
    expect(fillTexts(node("server"), t, "en")).toEqual({
      used: "3 / 6 places",
      forecast: "2 waiting",
      soon: true,
    });
  });

  it("lists the server's load and a target's figures", () => {
    const server = Object.fromEntries(
      nodeFacts(node("server"), t, "en").map((fact) => [fact.key, fact.value]),
    );
    expect(server).toMatchObject({
      cpu: "46 %",
      memory: "61 %",
      slots: "6",
      waiting: "2",
      oldestWait: "12 min",
    });
    const nas = Object.fromEntries(
      nodeFacts(node("target:nas"), t, "en").map((fact) => [fact.key, fact.value]),
    );
    expect(nas).toMatchObject({
      tenant: "Alpha AG",
      used: "15 TB",
      total: "20 TB",
      full: "41 days",
    });
  });

  it("says each bottleneck in a sentence", () => {
    expect(MAP.bottlenecks.map((entry) => bottleneckText(entry, t))).toEqual([
      "NAS Keller is full in about 41 days.",
      "The copy to S3 außer Haus is behind for 1 repository.",
      "2 runs wait for a free place, the oldest for 12 min.",
    ]);
  });

  it("colours a copy by its state and never in green", () => {
    expect(flowColor({ category: "copy", state: "failed" })).toBe("var(--chart-destructive)");
    expect(flowColor({ category: "copy", state: "behind" })).toBe("var(--chart-warning)");
    expect(flowColor({ category: "backup", state: "running" })).toBe("var(--chart-info)");
    for (const category of ["backup", "restore", "check", "copy"] as const) {
      expect(flowColor({ category, state: "current" })).not.toMatch(/success/);
    }
  });

  it("sums up the header line", () => {
    expect(totalsText(MAP, t, "en")).toBe("3 runs active · 2 waiting · 40 MB/s");
  });
});
