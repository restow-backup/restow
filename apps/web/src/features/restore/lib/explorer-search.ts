import { z } from "zod";

import { normalizePath } from "@/features/restore/lib/paths";

/**
 * The explorer's state in the URL: which object, which point in time, which
 * folder, which item is open and what is searched. Keeping it in the URL
 * makes every view linkable and lets back/forward walk through folders.
 * Unknown or malformed values are dropped instead of breaking the page.
 */

const optionalUuid = z.string().uuid().optional().catch(undefined);
const optionalText = z.string().max(4096).optional().catch(undefined);

export const explorerSearchSchema = z.object({
  object: optionalUuid,
  snapshot: optionalUuid,
  /** Folder being browsed ("" or absent is the root). */
  path: optionalText,
  /** Path of the entry shown in the details panel. */
  item: optionalText,
  /** Search text within the snapshot. */
  q: z.string().max(200).optional().catch(undefined),
  /**
   * A date window (local days, both inclusive) the list is narrowed to: mail by receipt, events
   * by start, files by change. Either end may be open.
   */
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .catch(undefined),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .catch(undefined),
  /** `period`: search every restore point of the window, so later deleted items show too. */
  across: z.enum(["period"]).optional().catch(undefined),
  /** Item list order; absent means the default (date, newest first). */
  sort: z.enum(["date", "upcoming", "name"]).optional().catch(undefined),
  /** A calendar's view: absent is the list, `month` the month (`month`, YYYY-MM). */
  view: z.enum(["month"]).optional().catch(undefined),
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional()
    .catch(undefined),
  /** The tab: absent is browsing, `recent` the list of recent restores. */
  tab: z.enum(["recent"]).optional().catch(undefined),
  /**
   * `archive`: the list shows the mailbox's archived mail since its newest backup instead
   * of a restore point's folder ("From the archive", administrators only, #48).
   */
  source: z.enum(["archive"]).optional().catch(undefined),
  /** The archived message open in the reading pane (with `source=archive`). */
  archiveItem: optionalUuid,
});

export type ExplorerSearch = z.infer<typeof explorerSearchSchema>;

export function parseExplorerSearch(raw: unknown): ExplorerSearch {
  return explorerSearchSchema.parse(raw ?? {});
}

/** Drop empty values so the URL stays short and canonical. */
export function compactSearch(search: ExplorerSearch): ExplorerSearch {
  const compact: ExplorerSearch = {};
  if (search.object) compact.object = search.object;
  if (search.snapshot) compact.snapshot = search.snapshot;
  const path = normalizePath(search.path);
  if (path) compact.path = path;
  const item = normalizePath(search.item);
  if (item) compact.item = item;
  if (search.q?.trim()) compact.q = search.q;
  if (search.from) compact.from = search.from;
  if (search.to) compact.to = search.to;
  if (search.across && search.from && search.to) compact.across = search.across;
  if (search.sort && search.sort !== "date") compact.sort = search.sort;
  if (search.view) compact.view = search.view;
  if (search.view && search.month) compact.month = search.month;
  if (search.source) compact.source = search.source;
  if (search.source && search.archiveItem) compact.archiveItem = search.archiveItem;
  return compact;
}

/** Another mailbox or drive: everything below the object starts over. */
export function withObject(objectId: string, path?: string): ExplorerSearch {
  return path ? { object: objectId, path: normalizePath(path) } : { object: objectId };
}

/**
 * Another point in time of the same object: keep the folder and the open
 * item, so the same place can be compared across snapshots.
 */
export function withSnapshot(search: ExplorerSearch, snapshotId: string): ExplorerSearch {
  return { ...withoutArchive(search), snapshot: snapshotId };
}

/** The archived mail of the object since its newest backup, in place of a folder. */
export function withArchiveSource(search: ExplorerSearch): ExplorerSearch {
  return {
    object: search.object,
    snapshot: search.snapshot,
    source: "archive",
  };
}

/** Open one archived message (or close it with `undefined`). */
export function withArchiveItem(
  search: ExplorerSearch,
  itemId: string | undefined,
): ExplorerSearch {
  return { ...search, source: "archive", archiveItem: itemId };
}

/** Back from the archive to the restore point's folders. */
export function withoutArchive(search: ExplorerSearch): ExplorerSearch {
  return { ...search, source: undefined, archiveItem: undefined };
}

/**
 * Open a folder: its contents replace the list, the details panel closes. The month view stays
 * while the folder is a calendar too.
 */
export function withFolder(search: ExplorerSearch, path: string): ExplorerSearch {
  const next = normalizePath(path);
  const calendar = isCalendarPath(next);
  return {
    ...withoutArchive(search),
    path: next,
    item: undefined,
    q: undefined,
    view: calendar ? search.view : undefined,
    month: calendar ? search.month : undefined,
  };
}

/** The calendar area of a mailbox restore point (`calendar` and the calendars below it). */
export function isCalendarPath(path: string | undefined): boolean {
  const normalized = normalizePath(path);
  return normalized === "calendar" || normalized.startsWith("calendar/");
}

/** The list or the month view of a calendar, and which month. */
export function withCalendarView(
  search: ExplorerSearch,
  view: "list" | "month",
  month?: string,
): ExplorerSearch {
  return view === "list"
    ? { ...search, view: undefined, month: undefined }
    : { ...search, view: "month", month, item: undefined };
}

/** Show an item's details (and its version history). */
export function withItem(search: ExplorerSearch, path: string | undefined): ExplorerSearch {
  return { ...search, item: path === undefined ? undefined : normalizePath(path) };
}

export function withQuery(search: ExplorerSearch, q: string): ExplorerSearch {
  return { ...search, q: q.length > 0 ? q : undefined, item: undefined };
}

/** Change how the item list orders a folder's contents (folders always come first). */
export function withSort(
  search: ExplorerSearch,
  sort: NonNullable<ExplorerSearch["sort"]>,
): ExplorerSearch {
  return { ...search, sort };
}

/** The object the explorer opens with: the viewer's own mailbox or drive first. */
export function preferredObject<T extends { own: boolean }>(objects: readonly T[]): T | null {
  return objects.find((object) => object.own) ?? objects[0] ?? null;
}

/** Search results replace the folder listing once the query is long enough. */
export const SEARCH_MIN_LENGTH = 2;

export function activeQuery(search: ExplorerSearch): string | null {
  const query = search.q?.trim() ?? "";
  return query.length >= SEARCH_MIN_LENGTH ? query : null;
}

/** What the item list is narrowed to: text, a date window, or both; null for a plain folder. */
export interface ExplorerFilter {
  q: string | null;
  /** Inclusive local days (`YYYY-MM-DD`), null where open. */
  from: string | null;
  to: string | null;
  across: "point" | "period";
}

export function activeFilter(search: ExplorerSearch): ExplorerFilter | null {
  const q = activeQuery(search);
  const from = search.from ?? null;
  const to = search.to ?? null;
  if (q === null && from === null && to === null) {
    return null;
  }
  const across = search.across === "period" && from !== null && to !== null ? "period" : "point";
  return { q, from, to, across };
}

/** Narrow the list to a date window (or clear it with nulls); a period needs both ends. */
export function withDateRange(
  search: ExplorerSearch,
  from: string | null,
  to: string | null,
  across?: "period" | null,
): ExplorerSearch {
  const ordered = from !== null && to !== null && from > to ? [to, from] : [from, to];
  const [start, end] = ordered;
  const period = (across === undefined ? search.across : (across ?? undefined)) === "period";
  return {
    ...search,
    from: start ?? undefined,
    to: end ?? undefined,
    across: period && start && end ? "period" : undefined,
    item: undefined,
  };
}

/** A local day (`YYYY-MM-DD`) as the instant it starts, or the instant after it ends. */
export function localDayInstant(day: string, edge: "start" | "end"): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const start = new Date(year, month - 1, date + (edge === "end" ? 1 : 0), 0, 0, 0, 0);
  return start.toISOString();
}
