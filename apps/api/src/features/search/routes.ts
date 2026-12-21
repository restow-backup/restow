import { Hono } from "hono";
import { z } from "zod";
import { db, providerDb } from "../../db.js";
import { clientIp } from "../../lib/request.js";
import { restoresForTenant } from "../../middleware/rbac.js";
import {
  requireProviderAdmin,
  requireTenant,
  type SessionEnv,
  type TenantEnv,
} from "../../middleware/session.js";
import { parseOrProblem } from "../../schemas.js";
import {
  BACKUP_SEARCH_MIN_LENGTH,
  searchBackupsAcrossTenants,
  searchBackupsInTenant,
} from "./backups.js";
import { PALETTE_SEARCH_MIN_LENGTH, searchableTenants, searchPalette } from "./service.js";

/**
 * /api/v1/search — the command palette's searches (docs/GLOBAL-SEARCH.md, S1 and S2).
 *
 *   GET /palette?q=          provider admins: protected objects and machines of every tenant the
 *                            provider team role covers, by name, address or host name
 *   GET /backups?q=          provider admins: names in the backups of those tenants (Microsoft 365,
 *                            IMAP, file shares), audited in every tenant with hits
 *   GET /tenant/backups?q=   anyone in the active tenant (`X-Restow-Tenant`): names in its backups,
 *                            an end user in their own mailbox and OneDrive only, file shares for
 *                            administrators only; audited
 *
 * A member of the provider team limited to some tenants finds only in those, like the tenant list
 * (lib/provider-access.ts).
 */

const paletteQuerySchema = z.object({
  q: z.string().trim().min(PALETTE_SEARCH_MIN_LENGTH).max(200),
});
const backupQuerySchema = z.object({ q: z.string().trim().min(BACKUP_SEARCH_MIN_LENGTH).max(200) });

export interface SearchRoutesDeps {
  db: typeof db;
  providerDb: typeof providerDb;
}

export function createSearchRoutes(deps: SearchRoutesDeps): Hono<SessionEnv> {
  const routes = new Hono<SessionEnv>();
  routes.get("/palette", requireProviderAdmin, async (c) => {
    const { q } = parseOrProblem(paletteQuerySchema, c.req.query());
    const tenantRows = await searchableTenants(deps.providerDb, c.get("providerAccess"));
    return c.json(await searchPalette(deps.providerDb, tenantRows, q));
  });
  routes.get("/backups", requireProviderAdmin, async (c) => {
    const { q } = parseOrProblem(backupQuerySchema, c.req.query());
    const tenantRows = await searchableTenants(deps.providerDb, c.get("providerAccess"));
    const user = c.get("user");
    return c.json(
      await searchBackupsAcrossTenants(deps, tenantRows, q, {
        email: user.email,
        userId: user.id,
        ip: clientIp(c),
      }),
    );
  });
  return routes;
}

/** Shares are for the roles that may open the file share pages (web features/file-shares). */
const SHARE_ROLES: ReadonlySet<string> = new Set(["provider_admin", "tenant_admin"]);

export function createTenantSearchRoutes(deps: Pick<SearchRoutesDeps, "db">): Hono<TenantEnv> {
  const routes = new Hono<TenantEnv>();
  routes.get("/backups", requireTenant("tenant_user"), async (c) => {
    const { q } = parseOrProblem(backupQuerySchema, c.req.query());
    const tenant = c.get("tenant");
    const role = c.get("role");
    const user = c.get("user");
    return c.json(
      await searchBackupsInTenant(
        deps.db,
        { id: tenant.id, name: tenant.name },
        { ownObjectsOnly: !restoresForTenant(role), sharesVisible: SHARE_ROLES.has(role) },
        q,
        { email: user.email, userId: user.id, ip: clientIp(c) },
      ),
    );
  });
  return routes;
}

export const searchRoutes = createSearchRoutes({ db, providerDb });
export const tenantSearchRoutes = createTenantSearchRoutes({ db });
