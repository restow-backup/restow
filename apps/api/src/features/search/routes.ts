import { Hono } from "hono";
import { z } from "zod";
import { providerDb } from "../../db.js";
import { requireProviderAdmin, type SessionEnv } from "../../middleware/session.js";
import { parseOrProblem } from "../../schemas.js";
import { PALETTE_SEARCH_MIN_LENGTH, searchableTenants, searchPalette } from "./service.js";

/**
 * /api/v1/search — the command palette's search across tenants (docs/GLOBAL-SEARCH.md, S1).
 * Provider admins only: a tenant's own roles search their tenant through its objects and machines
 * pages. A member of the provider team limited to some tenants finds only in those, like the
 * tenant list (lib/provider-access.ts).
 *
 *   GET /palette?q=   protected objects and machines whose name, address or host name contains q
 */

const querySchema = z.object({ q: z.string().trim().min(PALETTE_SEARCH_MIN_LENGTH).max(200) });

export interface SearchRoutesDeps {
  providerDb: typeof providerDb;
}

export function createSearchRoutes(deps: SearchRoutesDeps): Hono<SessionEnv> {
  const routes = new Hono<SessionEnv>();
  routes.get("/palette", requireProviderAdmin, async (c) => {
    const { q } = parseOrProblem(querySchema, c.req.query());
    const tenantRows = await searchableTenants(deps.providerDb, c.get("providerAccess"));
    return c.json(await searchPalette(deps.providerDb, tenantRows, q));
  });
  return routes;
}

export const searchRoutes = createSearchRoutes({ providerDb });
