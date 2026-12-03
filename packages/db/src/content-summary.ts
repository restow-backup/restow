import { sql } from "drizzle-orm";

import { type ManifestExecutor, manifestEntries } from "./manifest-versions.js";

/**
 * What a restore point holds, per area (the first segment of a path: a mailbox's `mail`,
 * `calendar`, `contacts`; a drive's top folders), as the restore explorer shows it (0.6.0):
 * items the source still had and their bytes, items it had deleted that the restore point still
 * keeps, and folders. Attachments stored next to a JSON-format message and the attachments
 * folder are part of their message, not items of their own; a drive's own versions
 * (`:versions/` in the path) are counted apart. Kept on the snapshot row by the worker when the
 * backup commits (`snapshots.content_summary`), and computed the same way for restore points
 * made before.
 */
export interface ContentSummaryArea {
  items: number;
  bytes: number;
  deletedItems: number;
  folders: number;
}

export interface ContentSummary {
  version: 1;
  /** By the first segment of the path. */
  areas: Record<string, ContentSummaryArea>;
  /** A drive's own versions of its files. */
  versions: { items: number; bytes: number };
}

/** The metadata key that marks an attachment of a JSON-format message (its message's path). */
const ATTACHMENT_PARENT_KEY = "messagePath";
const FOLDER_KIND_KEY = "folderKind";
const ATTACHMENTS_FOLDER_KIND = "attachments";
const NATIVE_VERSION_MARKER = ":versions/";

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A stored `snapshots.content_summary`, or null when there is none or it is not one. */
export function parseContentSummary(value: unknown): ContentSummary | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as { version?: unknown; areas?: unknown; versions?: unknown };
  if (raw.version !== 1 || raw.areas === null || typeof raw.areas !== "object") return null;
  const areas: Record<string, ContentSummaryArea> = {};
  for (const [area, figures] of Object.entries(raw.areas as Record<string, unknown>)) {
    const f = (figures ?? {}) as Record<string, unknown>;
    const items = count(f.items);
    const bytes = count(f.bytes);
    const deletedItems = count(f.deletedItems);
    const folders = count(f.folders);
    if (items === null || bytes === null || deletedItems === null || folders === null) return null;
    areas[area] = { items, bytes, deletedItems, folders };
  }
  const v = (raw.versions ?? {}) as Record<string, unknown>;
  const versions = { items: count(v.items), bytes: count(v.bytes) };
  if (versions.items === null || versions.bytes === null) return null;
  return { version: 1, areas, versions: { items: versions.items, bytes: versions.bytes } };
}

export async function summarizeSnapshotContent(
  db: ManifestExecutor,
  tenantId: string,
  snapshotId: string,
): Promise<ContentSummary> {
  const entries = manifestEntries({ tenantId, snapshots: sql`s.id = ${snapshotId}::uuid` });
  const result = await db.execute<{
    area: string;
    version: boolean;
    items: string | number;
    bytes: string | number | null;
    deleted_items: string | number;
    folders: string | number;
  }>(sql`
    SELECT split_part(m.path, '/', 1) AS area,
           strpos(m.path, ${NATIVE_VERSION_MARKER}::text) > 0 AS version,
           count(*) FILTER (WHERE m.kind <> 'folder' AND NOT m.deleted) AS items,
           coalesce(sum(m.size) FILTER (WHERE m.kind <> 'folder' AND NOT m.deleted), 0) AS bytes,
           count(*) FILTER (WHERE m.kind <> 'folder' AND m.deleted) AS deleted_items,
           count(*) FILTER (WHERE m.kind = 'folder') AS folders
    FROM ${entries} AS m
    WHERE (m.metadata ->> ${ATTACHMENT_PARENT_KEY}::text) IS NULL
      AND (m.kind <> 'folder'
           OR (m.metadata ->> ${FOLDER_KIND_KEY}::text) IS DISTINCT FROM ${ATTACHMENTS_FOLDER_KIND}::text)
    GROUP BY 1, 2
  `);
  const summary: ContentSummary = { version: 1, areas: {}, versions: { items: 0, bytes: 0 } };
  for (const row of result.rows) {
    if (row.version) {
      summary.versions.items += Number(row.items);
      summary.versions.bytes += Number(row.bytes ?? 0);
      continue;
    }
    if (row.area === "") {
      continue;
    }
    summary.areas[row.area] = {
      items: Number(row.items),
      bytes: Number(row.bytes ?? 0),
      deletedItems: Number(row.deleted_items),
      folders: Number(row.folders),
    };
  }
  return summary;
}
