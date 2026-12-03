// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { i18n } from "@/i18n";

import type { ListedSnapshot } from "../api.js";

const fetchSnapshotAt = vi.fn();
vi.mock("@/features/restore/api", async (original) => ({
  ...(await original<typeof import("@/features/restore/api")>()),
  fetchSnapshotAt: (...args: unknown[]) => fetchSnapshotAt(...args),
}));

const { JumpToTime } = await import("./jump-to-time.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

function point(sequence: number, at: string): ListedSnapshot {
  return {
    id: `p${sequence}`,
    objectId: "o1",
    sequence,
    itemCount: 1,
    byteSize: 1,
    startedAt: at,
    completedAt: at,
    createdAt: at,
    verification: { state: "green", checkedAt: at, reportId: `r${sequence}` },
  };
}

/** Newest first: Sep 22, 21 and 20, each at 10:00 local time. */
const local = (day: number, hour = 10) => new Date(2026, 8, day, hour, 0, 0).toISOString();
const points = [point(3, local(22)), point(2, local(21)), point(1, local(20))];

describe("JumpToTime", () => {
  let container: HTMLElement;
  let root: Root;

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    fetchSnapshotAt.mockReset();
  });

  function mount(complete: boolean, onChange: (id: string) => void) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={i18n}>
          <JumpToTime
            objectId="o1"
            restorePoints={points}
            complete={complete}
            onChange={onChange}
          />
        </I18nextProvider>,
      );
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="jump-to-time"]');
    act(() => trigger?.click());
  }

  async function jumpTo(value: string) {
    const input = document.querySelector<HTMLInputElement>("#restore-jump-at");
    if (!input) throw new Error("no date input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form?.requestSubmit();
    });
  }

  it("opens the newest restore point completed at or before the chosen time", async () => {
    const onChange = vi.fn();
    mount(true, onChange);
    await jumpTo("2026-09-21T23:00");
    expect(onChange).toHaveBeenCalledWith("p2");
    await jumpTo("2026-09-22T10:00");
    expect(onChange).toHaveBeenLastCalledWith("p3");
    expect(fetchSnapshotAt).not.toHaveBeenCalled();
  });

  it("asks the API for an older one than the loaded list holds, and says when there is none", async () => {
    const onChange = vi.fn();
    fetchSnapshotAt.mockResolvedValueOnce(point(0, local(1)));
    mount(false, onChange);
    await jumpTo("2026-09-05T12:00");
    expect(fetchSnapshotAt).toHaveBeenCalledWith("o1", new Date(2026, 8, 5, 12, 0).toISOString());
    expect(onChange).toHaveBeenCalledWith("p0");

    fetchSnapshotAt.mockResolvedValueOnce(null);
    await jumpTo("2025-01-01T12:00");
    expect(document.body.textContent).toContain("No restore point existed yet at that time");
  });
});
