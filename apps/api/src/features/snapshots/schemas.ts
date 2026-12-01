import { z } from "zod";

/** Request schemas for the snapshot explorer (same style as apps/api/src/schemas.ts). */

/**
 * A logical path inside a source ("Inbox/Projects", "Documents/report.docx").
 * Leading and trailing slashes are tolerated and stripped; "" is the root.
 */
export const objectPathSchema = z
  .string()
  .max(4096)
  .transform((value) => value.replace(/^\/+|\/+$/g, ""));

const booleanFlag = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .default(fallback ? "true" : "false")
    .transform((value) => value === "true");

export const uuidParamSchema = z.object({ id: z.string().uuid() });

export const snapshotEntryParamSchema = z.object({
  snapshotId: z.string().uuid(),
  entryId: z.string().uuid(),
});

/** `att-<index>`: the attachment's position within the message, stable for one snapshot. */
export const attachmentParamSchema = snapshotEntryParamSchema.extend({
  attachmentId: z.string().regex(/^att-\d+$/, "not an attachment id"),
});

export const listSnapshotsQuerySchema = z.object({
  objectId: z.string().uuid().optional(),
  /** Only restore points completed at or before this instant (jump to a point in time). */
  before: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type ListSnapshotsQuery = z.infer<typeof listSnapshotsQuerySchema>;

/** `withBackup` (default): only objects with a completed snapshot. `all`: every visible object. */
export const listObjectsQuerySchema = z.object({
  include: z.enum(["withBackup", "all"]).default("withBackup"),
});
export type ListObjectsQuery = z.infer<typeof listObjectsQuerySchema>;

export const treeQuerySchema = z.object({
  path: objectPathSchema.default(""),
  /** Include objects the source had deleted by the time of the snapshot. */
  includeDeleted: booleanFlag(true),
  /** Only folders (the explorer's folder tree). */
  foldersOnly: booleanFlag(false),
  /**
   * Mail and events sort by date (default, newest first) or name; `upcoming` puts the events
   * still ahead first, soonest first, then the rest newest first. Folders are always first,
   * files always by name.
   */
  sort: z.enum(["date", "upcoming", "name"]).default("date"),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
  offset: z.coerce.number().int().min(0).default(0),
});
export type TreeQuery = z.infer<typeof treeQuerySchema>;

export const versionsQuerySchema = z.object({
  path: objectPathSchema.refine((path) => path.length > 0, "path must name an item"),
  /** Also match the source item id, so a renamed or moved item keeps its history. */
  itemId: z.string().min(1).max(1024).optional(),
  /** Also list the versions the source itself kept, as captured in this snapshot. */
  snapshotId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type VersionsQuery = z.infer<typeof versionsQuerySchema>;

export const searchQuerySchema = z
  .object({
    /** The text to match; may be left out when `from` or `to` narrows the search by date. */
    q: z.string().trim().min(2).max(200).optional(),
    /** Restrict to one protected object (otherwise every visible object is searched). */
    objectId: z.string().uuid().optional(),
    /** Search this snapshot instead of the latest snapshot of each object. */
    snapshotId: z.string().uuid().optional(),
    /**
     * Only items dated in this window (mail: received, event: start, anything else: modified),
     * `from` inclusive, `to` exclusive. Folders have no date and are left out once it is set.
     */
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    /**
     * `point` (default): the named snapshot, else the latest of each object. `period`: every
     * snapshot of the object (`objectId`, or the named snapshot's object) completed from `from`
     * to `to`, plus the one in effect at `from`, each item once in its newest version there, so
     * items deleted in the meantime are found too.
     */
    across: z.enum(["point", "period"]).default("point"),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .refine((query) => query.q !== undefined || query.from !== undefined || query.to !== undefined, {
    message: "a search needs q, from or to",
    path: ["q"],
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      Date.parse(query.to) > Date.parse(query.from),
    { message: "to must be after from", path: ["to"] },
  )
  .refine(
    (query) =>
      query.across === "point" ||
      ((query.objectId !== undefined || query.snapshotId !== undefined) &&
        query.from !== undefined &&
        query.to !== undefined),
    {
      message: "a search across a period needs objectId or snapshotId, from and to",
      path: ["across"],
    },
  );
export type SearchQuery = z.infer<typeof searchQuerySchema>;

/** At most this many days between `from` and `to` of one calendar view (ten years). */
export const CALENDAR_MAX_SPAN_DAYS = 3660;

/**
 * The events of a calendar (or of all calendars below a path) that take place in a window, every
 * series expanded into its occurrences; with `entryId`, the occurrences of that one series.
 */
export const calendarQuerySchema = z
  .object({
    path: objectPathSchema.default("calendar"),
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    entryId: z.string().uuid().optional(),
  })
  .refine((query) => Date.parse(query.to) > Date.parse(query.from), {
    message: "to must be after from",
    path: ["to"],
  })
  .refine(
    (query) => Date.parse(query.to) - Date.parse(query.from) <= CALENDAR_MAX_SPAN_DAYS * 86_400_000,
    { message: `the window may span at most ${CALENDAR_MAX_SPAN_DAYS} days`, path: ["to"] },
  );
export type CalendarQuery = z.infer<typeof calendarQuerySchema>;

/**
 * One page of the explorer's left column (#49): people (a person's mailbox, OneDrive and IMAP
 * account together) or SharePoint and Teams sites, the viewer's own entry first, then by name.
 * `after` is the `next` cursor of the previous page; `q` searches names, addresses and account
 * ids (every word must match); `kind` keeps the entries that have an object of that kind.
 * `objectId` answers the one entry that object belongs to instead of a page.
 */
export const peopleQuerySchema = z.object({
  section: z.enum(["people", "sites"]).default("people"),
  q: z.string().trim().max(200).default(""),
  kind: z.enum(["mailbox", "onedrive", "imap", "site", "group"]).optional(),
  include: z.enum(["withBackup", "all"]).default("all"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: z.string().max(2048).optional(),
  objectId: z.string().uuid().optional(),
});
export type PeopleQuery = z.infer<typeof peopleQuerySchema>;

/**
 * One page of a person's Teams and sites (#89): the Microsoft 365 group mailboxes and SharePoint
 * sites the person (`key`, `user:<directory user id>` as the people list hands it out) owns or
 * belongs to, owned ones first. `after` is the `next` cursor of the previous page.
 */
export const personMembershipsQuerySchema = z.object({
  key: z
    .string()
    .regex(/^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "not a person"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: z.string().max(2048).optional(),
});
export type PersonMembershipsQuery = z.infer<typeof personMembershipsQuerySchema>;
