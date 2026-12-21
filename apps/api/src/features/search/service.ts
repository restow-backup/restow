import { type Database, tenants } from "@restow/db";
import { asc, ne, sql } from "drizzle-orm";
import { type ProviderAccess, providerMayEnterTenant } from "../../lib/provider-access.js";
import { containsPattern } from "../directory/logic.js";

/**
 * The command palette's search across tenants (docs/GLOBAL-SEARCH.md, S1): protected objects
 * (mailboxes, OneDrives, sites, groups, IMAP accounts) and machines of every tenant the provider
 * admin may enter, found by name, address or host name. One query per kind over all those tenants
 * on the installation pool, restricted to their ids, as the capacity map reads them: hundreds of
 * tenants must not mean hundreds of transactions for every keystroke. Nothing here writes.
 *
 * Only names and addresses come back, what the objects and machines pages of each tenant already
 * show the same viewer; nothing of the backups' content.
 */

/** Hits per kind. */
export const PALETTE_SEARCH_LIMIT = 8;
/** The shortest search the palette sends. */
export const PALETTE_SEARCH_MIN_LENGTH = 2;

export interface PaletteObjectHitDto {
  tenantId: string;
  tenantName: string;
  id: string;
  kind: "mailbox" | "onedrive" | "imap" | "site" | "group";
  displayName: string | null;
  email: string | null;
  externalId: string;
  sourceName: string;
}

export interface PaletteMachineHitDto {
  tenantId: string;
  tenantName: string;
  id: string;
  hostname: string;
  displayName: string | null;
  revoked: boolean;
}

export interface PaletteSearchDto {
  objects: PaletteObjectHitDto[];
  machines: PaletteMachineHitDto[];
}

interface TenantRow {
  id: string;
  name: string;
}

/** The tenants the viewer may enter, without those being deleted. */
export async function searchableTenants(
  providerDb: Database,
  access: ProviderAccess | null,
): Promise<TenantRow[]> {
  const rows = await providerDb
    .select({ id: tenants.id, name: tenants.name })
    .from(tenants)
    .where(ne(tenants.status, "deleting"))
    .orderBy(asc(tenants.name));
  return access ? rows.filter((row) => providerMayEnterTenant(access, row.id)) : rows;
}

const idArray = (ids: readonly string[]) =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

interface ObjectRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  kind: PaletteObjectHitDto["kind"];
  display_name: string | null;
  email: string | null;
  external_id: string;
  source_name: string;
}

interface MachineRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  hostname: string;
  display_name: string | null;
  status: string;
}

/** Objects and machines of `tenantIds` whose name, address or host name contains `search`. */
export async function searchPalette(
  providerDb: Database,
  tenantRows: readonly TenantRow[],
  search: string,
  limit: number = PALETTE_SEARCH_LIMIT,
): Promise<PaletteSearchDto> {
  const text = search.trim();
  if (text.length < PALETTE_SEARCH_MIN_LENGTH || tenantRows.length === 0) {
    return { objects: [], machines: [] };
  }
  const names = new Map(tenantRows.map((row) => [row.id, row.name]));
  const ids = idArray(tenantRows.map((row) => row.id));
  const pattern = containsPattern(text);
  const prefix = `${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const [objects, machines] = await Promise.all([
    providerDb.execute<ObjectRow>(sql`
      SELECT o.tenant_id::text AS tenant_id, o.id::text AS id, o.kind::text AS kind,
             o.display_name, u.email, o.external_id, s.name AS source_name
        FROM protected_objects o
        JOIN sources s ON s.id = o.source_id
        LEFT JOIN users u ON u.id = o.user_id
       WHERE o.tenant_id = any(${ids})
         AND (o.display_name ILIKE ${pattern} OR o.external_id ILIKE ${pattern}
              OR u.email ILIKE ${pattern} OR u.upn ILIKE ${pattern})
       ORDER BY (coalesce(o.display_name, u.email, o.external_id) ILIKE ${prefix}) DESC,
                lower(coalesce(o.display_name, u.email, o.external_id)), o.id
       LIMIT ${limit}`),
    providerDb.execute<MachineRow>(sql`
      SELECT e.tenant_id::text AS tenant_id, e.id::text AS id, e.hostname, e.display_name,
             e.status::text AS status
        FROM endpoints e
       WHERE e.tenant_id = any(${ids})
         AND (e.hostname ILIKE ${pattern} OR e.display_name ILIKE ${pattern})
       ORDER BY (coalesce(e.display_name, e.hostname) ILIKE ${prefix}) DESC,
                lower(coalesce(e.display_name, e.hostname)), e.id
       LIMIT ${limit}`),
  ]);
  return {
    objects: objects.rows.map((row) => ({
      tenantId: row.tenant_id,
      tenantName: names.get(row.tenant_id) ?? "",
      id: row.id,
      kind: row.kind,
      displayName: row.display_name,
      email: row.email,
      externalId: row.external_id,
      sourceName: row.source_name,
    })),
    machines: machines.rows.map((row) => ({
      tenantId: row.tenant_id,
      tenantName: names.get(row.tenant_id) ?? "",
      id: row.id,
      hostname: row.hostname,
      displayName: row.display_name,
      revoked: row.status === "revoked",
    })),
  };
}
