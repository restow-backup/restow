import type { Database } from "@restow/db";
import { type SQL, sql } from "drizzle-orm";
import { audit } from "../../lib/audit.js";
import { withTenantTx } from "../../lib/tenant-context.js";
import { containsPattern } from "../directory/logic.js";
import { SNAPSHOT_AUDIT_ACTIONS } from "../snapshots/service.js";

/**
 * Search by name across backups (docs/GLOBAL-SEARCH.md, S2): files, folders, mails (their names
 * carry the subject), attachments, events and contacts of Microsoft 365 and IMAP objects
 * (`manifest_versions`), and the files and folders of file shares (`file_share_catalog`). A hit is
 * the newest version of one path of one object that a restore point still holds, with that restore
 * point, so the explorer can open it there.
 *
 * Two scopes, one query shape:
 *
 *   provider   every tenant the provider admin may enter, on the installation pool restricted to
 *              their ids (as the capacity map reads them); file shares included
 *   tenant     one tenant in its pinned transaction (Row Level Security); an end user
 *              (`tenant_user`) finds only in their own mailbox and OneDrive and no file shares,
 *              as the restore explorer shows them (snapshots/access.ts)
 *
 * Every search that found something is audited in each tenant it found something in, like every
 * other read of backup contents (`snapshot.searched`, `details.view = "global_search"`). Only
 * names, paths and sizes come back, nothing of the contents.
 */

/** Hits per search. */
export const BACKUP_SEARCH_LIMIT = 20;
/** The shortest search: two characters match too much in a large installation. */
export const BACKUP_SEARCH_MIN_LENGTH = 3;

export interface BackupHitDto {
  tenantId: string;
  tenantName: string;
  /** Where the hit lies: a Microsoft 365 or IMAP object, or a file share. */
  source: "object" | "file_share";
  /** The protected object or the file share. */
  containerId: string;
  /** mailbox, onedrive, site, group, imap; `file_share` for a share. */
  containerKind: string;
  containerName: string;
  /** mail, folder, file, event, contact. */
  kind: string;
  name: string;
  path: string;
  parentPath: string;
  size: number;
  modifiedAt: string | null;
  /** The source removed it; the restore point still holds it. */
  deleted: boolean;
  /** The newest restore point that holds this version. */
  snapshotId: string;
  snapshotAt: string | null;
}

export interface BackupSearchDto {
  hits: BackupHitDto[];
  /** More than `limit` matched; the search should be narrowed. */
  truncated: boolean;
  /** The search took too long and was stopped; it should be narrowed. */
  timedOut: boolean;
}

export interface BackupSearchReader {
  email: string;
  userId: string | null;
  ip: string | null;
}

interface HitRow extends Record<string, unknown> {
  tenant_id: string;
  source: BackupHitDto["source"];
  container_id: string;
  container_kind: string;
  container_name: string | null;
  kind: string;
  name: string;
  path: string;
  parent_path: string;
  size: string | number;
  modified_at: Date | string | null;
  deleted: boolean;
  snapshot_id: string;
  snapshot_at: Date | string | null;
}

const idArray = (ids: readonly string[]) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

/** Matching versions read per kind before the newest per path is chosen. */
const CANDIDATES = 500;
/** A search that takes longer is stopped: it asks too broadly. */
const SEARCH_TIMEOUT = "5s";

interface QueryScope {
  /** Restricts manifest versions (`mv`) by tenant. */
  versions: SQL;
  /** Further restricts protected objects (`o`) and their owner (`u`); `true` for none. */
  objects: SQL;
  /** Restricts the file share catalog (`fc`) by tenant; null leaves file shares out. */
  shares: SQL | null;
}

/**
 * The hits of one scope: at most `limit + 1` rows, the last only telling that more matched. Each
 * kind first takes at most {@link CANDIDATES} matching versions (names that start with the search
 * first, then the newest), so a word every second file contains cannot make it sort millions.
 */
function hitsQuery(scope: QueryScope, search: string, limit: number): SQL {
  const lower = search.toLowerCase();
  const pattern = containsPattern(lower);
  const prefix = `${lower.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const objectHits = sql`
    SELECT o.tenant_id::text AS tenant_id, 'object'::text AS source, o.id::text AS container_id,
           o.kind::text AS container_kind,
           coalesce(o.display_name, u.email, o.external_id) AS container_name,
           v.kind::text AS kind, v.name, v.path, v.parent_path, v.size,
           v.mtime AS modified_at, v.deleted, s.id::text AS snapshot_id,
           coalesce(s.completed_at, s.started_at) AS snapshot_at
      FROM (
        SELECT DISTINCT ON (c.protected_object_id, c.path) c.*
          FROM (
            SELECT mv.* FROM manifest_versions mv
             WHERE ${scope.versions} AND lower(mv.name) LIKE ${pattern}
             ORDER BY (lower(mv.name) LIKE ${prefix}) DESC, mv.last_sequence DESC
             LIMIT ${CANDIDATES}
          ) c
         ORDER BY c.protected_object_id, c.path, c.last_sequence DESC
      ) v
      JOIN protected_objects o ON o.id = v.protected_object_id
      LEFT JOIN users u ON u.id = o.user_id
      JOIN LATERAL (
        SELECT sn.id, sn.completed_at, sn.started_at FROM snapshots sn
         WHERE sn.protected_object_id = v.protected_object_id
           AND sn.sequence BETWEEN v.first_sequence AND v.last_sequence
           AND sn.status = 'active'
         ORDER BY sn.sequence DESC LIMIT 1
      ) s ON true
     WHERE ${scope.objects}`;
  const shareHits = scope.shares
    ? sql`
    UNION ALL
    SELECT c.tenant_id::text, 'file_share'::text, fs.id::text, 'file_share'::text, fs.name,
           'file'::text, c.name, c.path, '' AS parent_path, c.size, c.mtime, false,
           ss.id::text, ss.snapshot_time
      FROM (
        SELECT DISTINCT ON (k.file_share_id, k.path) k.*
          FROM (
            SELECT fc.* FROM file_share_catalog fc
             WHERE ${scope.shares} AND lower(fc.name) LIKE ${pattern}
             ORDER BY (lower(fc.name) LIKE ${prefix}) DESC, fc.first_seq DESC
             LIMIT ${CANDIDATES}
          ) k
         ORDER BY k.file_share_id, k.path, k.first_seq DESC
      ) c
      JOIN file_shares fs ON fs.id = c.file_share_id
      JOIN LATERAL (
        SELECT sn.id, sn.snapshot_time FROM file_share_snapshots sn
         WHERE sn.file_share_id = c.file_share_id
           AND sn.sequence >= c.first_seq
           AND (c.end_seq IS NULL OR sn.sequence < c.end_seq)
           AND sn.status = 'active'
         ORDER BY sn.sequence DESC LIMIT 1
      ) ss ON true`
    : sql``;
  return sql`
    SELECT * FROM (${objectHits}${shareHits}) hits
     ORDER BY (lower(hits.name) LIKE ${prefix}) DESC, hits.snapshot_at DESC NULLS LAST,
              hits.path, hits.container_id
     LIMIT ${limit + 1}`;
}

/** True for PostgreSQL's "canceling statement due to statement timeout". */
function isStatementTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code;
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "57014" || causeCode === "57014";
}

function toDto(
  rows: readonly HitRow[],
  names: ReadonlyMap<string, string>,
  limit: number,
): BackupSearchDto {
  return {
    timedOut: false,
    hits: rows.slice(0, limit).map(
      (row): BackupHitDto => ({
        tenantId: row.tenant_id,
        tenantName: names.get(row.tenant_id) ?? "",
        source: row.source,
        containerId: row.container_id,
        containerKind: row.container_kind,
        containerName: row.container_name ?? "",
        kind: row.kind,
        name: row.name,
        path: row.path,
        parentPath: row.parent_path,
        size: Number(row.size),
        modifiedAt: iso(row.modified_at),
        deleted: row.deleted === true,
        snapshotId: row.snapshot_id,
        snapshotAt: iso(row.snapshot_at),
      }),
    ),
    truncated: rows.length > limit,
  };
}

/** Audit the search in every tenant it found something in. */
async function auditSearch(
  db: Database,
  reader: BackupSearchReader,
  search: string,
  hits: readonly BackupHitDto[],
  scope: "provider" | "tenant",
): Promise<void> {
  const byTenant = new Map<string, BackupHitDto[]>();
  for (const hit of hits) {
    byTenant.set(hit.tenantId, [...(byTenant.get(hit.tenantId) ?? []), hit]);
  }
  for (const [tenantId, tenantHits] of byTenant) {
    const containers = (source: BackupHitDto["source"]) =>
      [
        ...new Set(tenantHits.filter((hit) => hit.source === source).map((hit) => hit.containerId)),
      ].sort();
    await audit(db, {
      tenantId,
      actor: reader.email,
      actorUserId: reader.userId,
      ip: reader.ip,
      action: SNAPSHOT_AUDIT_ACTIONS.searched,
      target: null,
      targetType: null,
      onBehalfOf: null,
      details: {
        view: "global_search",
        scope,
        query: search,
        hits: tenantHits.length,
        matchedObjectIds: containers("object"),
        matchedFileShareIds: containers("file_share"),
      },
    });
  }
}

/** Search every tenant in `tenantRows` (the provider admin's, searchableTenants in service.ts). */
export async function searchBackupsAcrossTenants(
  deps: { db: Database; providerDb: Database },
  tenantRows: readonly { id: string; name: string }[],
  search: string,
  reader: BackupSearchReader,
  limit: number = BACKUP_SEARCH_LIMIT,
): Promise<BackupSearchDto> {
  const text = search.trim();
  if (text.length < BACKUP_SEARCH_MIN_LENGTH || tenantRows.length === 0) {
    return { hits: [], truncated: false, timedOut: false };
  }
  const ids = idArray(tenantRows.map((row) => row.id));
  let rows: HitRow[];
  try {
    rows = await deps.providerDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${SEARCH_TIMEOUT}'`));
      const result = await tx.execute<HitRow>(
        hitsQuery(
          {
            versions: sql`mv.tenant_id = any(${ids})`,
            objects: sql`true`,
            shares: sql`fc.tenant_id = any(${ids})`,
          },
          text,
          limit,
        ),
      );
      return result.rows;
    });
  } catch (error) {
    if (isStatementTimeout(error)) {
      return { hits: [], truncated: false, timedOut: true };
    }
    throw error;
  }
  const dto = toDto(rows, new Map(tenantRows.map((row) => [row.id, row.name])), limit);
  await auditSearch(deps.db, reader, text, dto.hits, "provider");
  return dto;
}

/** Search one tenant as the viewer may see it. */
export async function searchBackupsInTenant(
  db: Database,
  tenant: { id: string; name: string },
  viewer: { ownObjectsOnly: boolean; sharesVisible: boolean },
  search: string,
  reader: BackupSearchReader,
  limit: number = BACKUP_SEARCH_LIMIT,
): Promise<BackupSearchDto> {
  const text = search.trim();
  if (text.length < BACKUP_SEARCH_MIN_LENGTH) {
    return { hits: [], truncated: false, timedOut: false };
  }
  const email = reader.email.trim().toLowerCase();
  const own = viewer.ownObjectsOnly
    ? sql`o.kind IN ('mailbox', 'onedrive', 'imap')
          AND (lower(u.email) = ${email} OR lower(o.external_id) = ${email})`
    : sql`true`;
  let rows: HitRow[];
  try {
    rows = await withTenantTx(db, tenant.id, async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${SEARCH_TIMEOUT}'`));
      const result = await tx.execute<HitRow>(
        hitsQuery(
          {
            versions: sql`mv.tenant_id = ${tenant.id}`,
            objects: own,
            shares: viewer.sharesVisible ? sql`fc.tenant_id = ${tenant.id}` : null,
          },
          text,
          limit,
        ),
      );
      return result.rows;
    });
  } catch (error) {
    if (isStatementTimeout(error)) {
      return { hits: [], truncated: false, timedOut: true };
    }
    throw error;
  }
  const dto = toDto(rows, new Map([[tenant.id, tenant.name]]), limit);
  await auditSearch(db, reader, text, dto.hits, "tenant");
  return dto;
}
