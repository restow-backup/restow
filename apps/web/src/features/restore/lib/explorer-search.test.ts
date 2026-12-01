import { describe, expect, it } from "vitest";

import {
  activeFilter,
  activeQuery,
  compactSearch,
  localDayInstant,
  parseExplorerSearch,
  preferredObject,
  withArchiveItem,
  withArchiveSource,
  withCalendarView,
  withDateRange,
  withFolder,
  withItem,
  withObject,
  withoutArchive,
  withQuery,
  withSnapshot,
  withSort,
} from "./explorer-search";

const OBJECT = "3f5c9c2e-7d0f-4c2e-9a4b-1d2f3e4a5b6c";
const SNAPSHOT = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const OTHER_SNAPSHOT = "9b2f2c6e-3d1a-4a1b-8e3f-0c1d2e3f4a5b";

describe("parseExplorerSearch", () => {
  it("keeps valid values and drops malformed ones instead of failing", () => {
    expect(
      parseExplorerSearch({
        object: OBJECT,
        snapshot: "not-a-uuid",
        path: "mail/Inbox",
        item: 42,
        q: "report",
      }),
    ).toEqual({
      object: OBJECT,
      snapshot: undefined,
      path: "mail/Inbox",
      item: undefined,
      q: "report",
    });
    expect(parseExplorerSearch(undefined)).toEqual({});
  });
});

describe("compactSearch", () => {
  it("normalizes paths and removes empty values", () => {
    expect(
      compactSearch({ object: OBJECT, snapshot: SNAPSHOT, path: "/mail/", item: "", q: "  " }),
    ).toEqual({ object: OBJECT, snapshot: SNAPSHOT, path: "mail" });
  });

  it("drops the default sort but keeps a non-default choice", () => {
    expect(compactSearch({ sort: "date" })).toEqual({});
    expect(compactSearch({ sort: "name" })).toEqual({ sort: "name" });
  });
});

describe("withSort", () => {
  it("sets the item list order without touching anything else", () => {
    expect(withSort({ object: OBJECT, path: "mail/Inbox" }, "name")).toEqual({
      object: OBJECT,
      path: "mail/Inbox",
      sort: "name",
    });
  });
});

describe("transitions", () => {
  const base = {
    object: OBJECT,
    snapshot: SNAPSHOT,
    path: "mail/Inbox",
    item: "mail/Inbox/a.eml",
    q: "quarter",
  };

  it("starts over for another object", () => {
    expect(withObject("x")).toEqual({ object: "x" });
  });

  it("keeps folder and item when the point in time changes", () => {
    expect(withSnapshot(base, OTHER_SNAPSHOT)).toEqual({ ...base, snapshot: OTHER_SNAPSHOT });
  });

  it("closes details and search when a folder opens", () => {
    expect(withFolder(base, "/mail/Sent/")).toEqual({
      object: OBJECT,
      snapshot: SNAPSHOT,
      path: "mail/Sent",
      item: undefined,
      q: undefined,
    });
  });

  it("opens and closes details", () => {
    expect(withItem(base, "/mail/Inbox/b.eml").item).toBe("mail/Inbox/b.eml");
    expect(withItem(base, undefined).item).toBeUndefined();
  });

  it("sets and clears the query, closing the details", () => {
    expect(withQuery(base, "invoice")).toMatchObject({ q: "invoice", item: undefined });
    expect(withQuery(base, "").q).toBeUndefined();
  });

  it("searches only with at least two characters", () => {
    expect(activeQuery({ q: " a " })).toBeNull();
    expect(activeQuery({ q: " ab " })).toBe("ab");
    expect(activeQuery({})).toBeNull();
  });
});

describe("preferredObject", () => {
  it("opens the viewer's own object first, else the first one", () => {
    expect(
      preferredObject([
        { own: false, id: "a" },
        { own: true, id: "b" },
      ])?.id,
    ).toBe("b");
    expect(preferredObject([{ own: false, id: "a" }])?.id).toBe("a");
    expect(preferredObject([])).toBeNull();
  });
});

describe("the calendar's view in the address", () => {
  it("keeps the month view and its month, and drops a month without the view", () => {
    const parsed = parseExplorerSearch({ path: "calendar/Team", view: "month", month: "2026-09" });
    expect(compactSearch(parsed)).toEqual({
      path: "calendar/Team",
      view: "month",
      month: "2026-09",
    });
    expect(compactSearch(parseExplorerSearch({ month: "2026-09" }))).toEqual({});
    expect(parseExplorerSearch({ view: "week", month: "2026-13" })).toMatchObject({
      view: undefined,
      month: undefined,
    });
    expect(parseExplorerSearch({ sort: "upcoming" }).sort).toBe("upcoming");
  });

  it("keeps the month view from one calendar to another, and leaves it outside the calendar", () => {
    const month = withCalendarView({ object: "o", path: "calendar" }, "month", "2026-09");
    expect(withFolder(month, "calendar/Team")).toMatchObject({ view: "month", month: "2026-09" });
    expect(withFolder(month, "mail/Inbox")).toMatchObject({ view: undefined, month: undefined });
    expect(withCalendarView(month, "list")).toMatchObject({ view: undefined, month: undefined });
  });
});

describe("the source From the archive", () => {
  const ITEM = "5d2f2c6e-3d1a-4a1b-8e3f-0c1d2e3f4a5b";

  it("keeps the account and its restore point and opens one archived message", () => {
    const browsing = { object: OBJECT, snapshot: SNAPSHOT, path: "mail/Inbox", item: "mail/x.eml" };
    const archive = withArchiveSource(browsing);
    expect(archive).toEqual({ object: OBJECT, snapshot: SNAPSHOT, source: "archive" });
    expect(compactSearch(withArchiveItem(archive, ITEM))).toEqual({
      object: OBJECT,
      snapshot: SNAPSHOT,
      source: "archive",
      archiveItem: ITEM,
    });
    expect(parseExplorerSearch({ source: "archive", archiveItem: ITEM })).toMatchObject({
      source: "archive",
      archiveItem: ITEM,
    });
    expect(parseExplorerSearch({ source: "elsewhere", archiveItem: "nope" })).toMatchObject({
      source: undefined,
      archiveItem: undefined,
    });
    // An archived message without the source is not kept in the address.
    expect(compactSearch({ object: OBJECT, archiveItem: ITEM })).toEqual({ object: OBJECT });
  });

  it("leaves the archive for a folder, another restore point or on the way back", () => {
    const archive = withArchiveItem({ object: OBJECT, snapshot: SNAPSHOT }, ITEM);
    expect(compactSearch(withFolder(archive, "mail/Inbox"))).toEqual({
      object: OBJECT,
      snapshot: SNAPSHOT,
      path: "mail/Inbox",
    });
    expect(compactSearch(withSnapshot(archive, OTHER_SNAPSHOT))).toEqual({
      object: OBJECT,
      snapshot: OTHER_SNAPSHOT,
    });
    expect(compactSearch(withoutArchive(archive))).toEqual({ object: OBJECT, snapshot: SNAPSHOT });
  });
});

describe("the date window (0.6.0)", () => {
  it("is a filter on its own or with text, and a period only with both ends", () => {
    expect(activeFilter({ object: OBJECT })).toBeNull();
    expect(activeFilter({ q: "a" })).toBeNull();
    expect(activeFilter({ q: "invoice" })).toEqual({
      q: "invoice",
      from: null,
      to: null,
      across: "point",
    });
    expect(activeFilter({ from: "2025-01-01" })).toEqual({
      q: null,
      from: "2025-01-01",
      to: null,
      across: "point",
    });
    expect(activeFilter({ from: "2025-01-01", across: "period" })?.across).toBe("point");
    expect(activeFilter({ from: "2025-01-01", to: "2025-03-31", across: "period" })?.across).toBe(
      "period",
    );
  });

  it("orders the ends, keeps the period only with both, and closes the open item", () => {
    const base = { object: OBJECT, snapshot: SNAPSHOT, item: "mail/Inbox/a.eml" };
    expect(withDateRange(base, "2025-03-31", "2025-01-01", "period")).toEqual({
      object: OBJECT,
      snapshot: SNAPSHOT,
      item: undefined,
      from: "2025-01-01",
      to: "2025-03-31",
      across: "period",
    });
    const period = withDateRange(base, "2025-01-01", "2025-03-31", "period");
    expect(withDateRange(period, "2025-01-01", null).across).toBeUndefined();
    expect(compactSearch(withDateRange(period, null, null, null))).toEqual({
      object: OBJECT,
      snapshot: SNAPSHOT,
    });
    expect(parseExplorerSearch({ from: "1.1.2025", to: "2025-03-31" })).toMatchObject({
      from: undefined,
      to: "2025-03-31",
    });
  });

  it("turns local days into the instants they start and end", () => {
    const start = new Date(localDayInstant("2025-03-30", "start"));
    const end = new Date(localDayInstant("2025-03-30", "end"));
    expect([start.getFullYear(), start.getMonth(), start.getDate(), start.getHours()]).toEqual([
      2025, 2, 30, 0,
    ]);
    expect([end.getFullYear(), end.getMonth(), end.getDate(), end.getHours()]).toEqual([
      2025, 2, 31, 0,
    ]);
  });
});
