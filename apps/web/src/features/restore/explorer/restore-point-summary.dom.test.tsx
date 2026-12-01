// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { i18n } from "@/i18n";

import type { SnapshotSummary } from "../api.js";

let data: SnapshotSummary | undefined;
vi.mock("@/features/restore/use-restore-data", () => ({
  useSnapshotSummary: () => ({ isPending: false, isError: false, data }),
}));

const { RestorePointSummary } = await import("./restore-point-summary.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

const mailbox: SnapshotSummary = {
  snapshot: {
    id: "s1",
    sequence: 169,
    completedAt: "2026-12-01T04:27:00Z",
    itemCount: 7392,
    byteSize: 1,
  },
  object: { id: "o1", kind: "mailbox", displayName: "Lucas", externalId: "l@example.test" },
  areas: [
    { area: "calendar", items: 207, bytes: 3_000_000, deletedItems: 0, folders: 1 },
    { area: "contacts", items: 5, bytes: 10_000, deletedItems: 0, folders: 1 },
    { area: "mail", items: 7117, bytes: 1_500_000_000, deletedItems: 12, folders: 13 },
  ],
  source: {
    service: "mailbox",
    visibleItems: 7130,
    hiddenItems: 0,
    archive: "present",
    rootBytes: null,
    quotaUsed: null,
    quotaDeleted: null,
    measuredAt: "2026-12-01T04:20:00Z",
  },
};

describe("RestorePointSummary", () => {
  let container: HTMLElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function mount(summary: SnapshotSummary, path: string) {
    data = summary;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <RestorePointSummary snapshotId="s1" path={path} />
        </I18nextProvider>,
      );
    });
  }

  it("shows each area with its count and size, and what Microsoft 365 reported", () => {
    mount(mailbox, "mail/Inbox");
    const text = container.textContent ?? "";
    expect(text).toContain("7,117 mails");
    expect(text).toContain("207 appointments");
    expect(text).toContain("5 contacts");
    // Folders, deletions and the note on sizes are behind the info button.
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-slot="restore-point-summary-details"]')
        ?.click(),
    );
    const details = document.body.textContent ?? "";
    expect(details).toContain("Restore point #169");
    expect(details).toContain("13 folders");
    expect(details).toContain("plus 12 deleted at the source");
    expect(details).toContain("Microsoft 365 counts the mailbox size differently");
    expect(text).toContain("7,130 items in the mail folders, 0 in hidden folders");
    expect(text).toContain("Online archive: not backed up");
    // The browsed area stands out.
    const current = container.querySelector('[aria-current="true"]');
    expect(current?.textContent).toContain("mails");
  });

  it("says so when a restore point has no figures from Microsoft 365", () => {
    mount({ ...mailbox, source: null }, "");
    expect(container.textContent).toContain("No figures from Microsoft 365");
  });

  it("shows a drive's quota with its recycle bin", () => {
    mount(
      {
        ...mailbox,
        object: { ...mailbox.object, kind: "onedrive" },
        areas: [{ area: "files", items: 42, bytes: 5_000_000, deletedItems: 0, folders: 3 }],
        source: {
          service: "onedrive",
          visibleItems: null,
          hiddenItems: null,
          archive: null,
          rootBytes: 4_000_000,
          quotaUsed: 9_000_000,
          quotaDeleted: 1_000_000,
          measuredAt: null,
        },
      },
      "Documents",
    );
    const text = container.textContent ?? "";
    expect(text).toContain("42 files");
    expect(text).toContain("in the recycle bin");
  });
});
