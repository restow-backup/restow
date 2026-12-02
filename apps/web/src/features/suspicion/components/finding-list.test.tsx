import { beforeAll, describe, expect, it } from "vitest";

import { render } from "@/components/kit/test-utils";
import { i18n } from "@/i18n";

import type { Suspicion } from "../api";
import { FindingList } from "./suspicion-dialog";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

function judgement(findings: Suspicion["findings"]): Suspicion {
  return {
    id: "j1",
    objectKind: "m365",
    objectId: "o1",
    runId: "r1",
    restorePointId: "s1",
    restorePointAt: "2026-12-01T10:00:00.000Z",
    verdict: "suspicious",
    active: true,
    findings,
    signals: { deletions: "fired" },
    signaturesVersion: "2026.10-1",
    alerted: true,
    falseAlarm: null,
    judgedAt: "2026-12-01T10:05:00.000Z",
  } as Suspicion;
}

describe("FindingList", () => {
  it("names the areas of a mailbox's mass deletions in the reader's language (0.6.0)", () => {
    const html = render(
      <FindingList
        judgement={judgement([
          {
            code: "mass_deletions",
            value: 5000,
            threshold: 1000,
            share: 0.714,
            examples: ["mail"],
          },
        ])}
      />,
    );
    expect(html).toContain("5,000 items deleted from Mail, 71.4% of the items before");
  });

  it("keeps the files of a machine's mass deletions", () => {
    const html = render(
      <FindingList
        judgement={judgement([
          { code: "mass_deletions", value: 3000, threshold: 1000, share: 0.6 },
        ])}
      />,
    );
    expect(html).toContain("3,000 files deleted, 60% of the files before");
  });
});
