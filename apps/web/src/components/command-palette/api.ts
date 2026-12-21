import { apiFetch } from "@/lib/api";

/**
 * The palette's search across tenants (api features/search, docs/GLOBAL-SEARCH.md S1): protected
 * objects and machines of every tenant the provider admin may enter. Provider admins only.
 */

export interface PaletteObjectHit {
  tenantId: string;
  tenantName: string;
  id: string;
  kind: "mailbox" | "onedrive" | "imap" | "site" | "group";
  displayName: string | null;
  email: string | null;
  externalId: string;
  sourceName: string;
}

export interface PaletteMachineHit {
  tenantId: string;
  tenantName: string;
  id: string;
  hostname: string;
  displayName: string | null;
  revoked: boolean;
}

export interface PaletteSearchResult {
  objects: PaletteObjectHit[];
  machines: PaletteMachineHit[];
}

export function fetchPaletteSearch(search: string): Promise<PaletteSearchResult> {
  const params = new URLSearchParams({ q: search });
  return apiFetch<PaletteSearchResult>(`/search/palette?${params.toString()}`);
}

/** A name found in a backup (api features/search/backups.ts, docs/GLOBAL-SEARCH.md S2). */
export interface BackupHit {
  tenantId: string;
  tenantName: string;
  source: "object" | "file_share";
  containerId: string;
  containerKind: string;
  containerName: string;
  kind: string;
  name: string;
  path: string;
  parentPath: string;
  size: number;
  modifiedAt: string | null;
  deleted: boolean;
  snapshotId: string;
  snapshotAt: string | null;
}

export interface BackupSearchResult {
  hits: BackupHit[];
  truncated: boolean;
  timedOut: boolean;
}

/** The shortest search sent for names in backups. */
export const BACKUP_SEARCH_MIN_LENGTH = 3;

/**
 * Names in backups: of every tenant the provider team role covers (provider admins), or of the
 * active tenant as the viewer's role may see it (everyone else). Audited by the server.
 */
export function fetchBackupSearch(
  search: string,
  acrossTenants: boolean,
): Promise<BackupSearchResult> {
  const params = new URLSearchParams({ q: search });
  const path = acrossTenants ? "/search/backups" : "/search/tenant/backups";
  return apiFetch<BackupSearchResult>(`${path}?${params.toString()}`);
}
