import { countTenantLicensedMailboxes, type Database, tenants } from "@restow/db";
import { and, count, eq, ne } from "drizzle-orm";
import { ProblemError } from "../problem.js";
import { licenseLimits } from "./features.js";
import type { DbExecutor } from "./tenant-context.js";
import { withTenantTx } from "./tenant-context.js";

/**
 * The limits of the licence key (docs/LICENSING.md "Limits"): the most mailboxes that count
 * (accounts that can sign in) and the most customer tenants. They refuse adding more, with a
 * problem that says so and where to ask for a larger key; nothing that is protected, running or
 * restorable ever stops because of them, and keys issued before 0.6.0 have none.
 */

export const LICENSE_LIMIT_PROBLEM = "urn:restow:problem:license-limit";

/** Where a quote for a larger licence is asked for: by mail to the licence desk. */
export const LICENSE_QUOTE_EMAIL = "license@restowbackup.com";
export const LICENSE_QUOTE_URL = `mailto:${LICENSE_QUOTE_EMAIL}?subject=${encodeURIComponent("Restow licence: quote for a larger key")}`;

export type LicenseLimitKind = "mailboxes" | "tenants";

/** 409 for something the licence key leaves no room for. */
export function licenseLimitReached(
  kind: LicenseLimitKind,
  limit: number,
  inUse: number,
): ProblemError {
  return new ProblemError(409, "Licence limit reached", {
    type: LICENSE_LIMIT_PROBLEM,
    detail:
      kind === "mailboxes"
        ? `The licence key covers ${limit} mailboxes, and ${inUse} are protected. Existing backups keep running; for more mailboxes ask for a quote at ${LICENSE_QUOTE_EMAIL}.`
        : `The licence key covers ${limit} customer tenants, and ${inUse} exist. Existing tenants keep running; for more tenants ask for a quote at ${LICENSE_QUOTE_EMAIL}.`,
    extensions: { kind, limit, inUse, quoteUrl: LICENSE_QUOTE_URL },
  });
}

/** Customer tenants that count towards the limit: every one not being deleted. */
export async function customerTenantsInUse(providerDb: Database): Promise<number> {
  const [row] = await providerDb
    .select({ n: count() })
    .from(tenants)
    .where(and(eq(tenants.kind, "customer"), ne(tenants.status, "deleting")));
  return Number(row?.n ?? 0);
}

/** Refuse a further customer tenant when the key's tenant limit is reached. */
export async function assertTenantRoom(providerDb?: Database): Promise<void> {
  const pool = providerDb ?? (await installationPool());
  const { tenants: limit } = await licenseLimits(pool);
  if (limit === null) {
    return;
  }
  const inUse = await customerTenantsInUse(pool);
  if (inUse >= limit) {
    throw licenseLimitReached("tenants", limit, inUse);
  }
}

/** Mailboxes of the installation that count, tenant by tenant in each one's pinned transaction. */
export async function licensedMailboxesInUse(providerDb: Database): Promise<number> {
  const rows = await providerDb
    .select({ id: tenants.id })
    .from(tenants)
    .where(ne(tenants.status, "deleting"));
  let total = 0;
  for (const row of rows) {
    total += await withTenantTx(providerDb, row.id, (tx) =>
      countTenantLicensedMailboxes(tx, row.id),
    );
  }
  return total;
}

/** How many more mailboxes the key covers; null: no limit. */
export async function mailboxRoom(
  providerDb?: Database,
): Promise<{ limit: number; inUse: number; room: number } | null> {
  const pool = providerDb ?? (await installationPool());
  const { mailboxes: limit } = await licenseLimits(pool);
  if (limit === null) {
    return null;
  }
  const inUse = await licensedMailboxesInUse(pool);
  return { limit, inUse, room: Math.max(0, limit - inUse) };
}

/** Refuse `adding` more counted mailboxes when the key's mailbox limit leaves no room for them. */
export async function assertMailboxRoom(
  providerDb: Database | undefined,
  adding: number,
): Promise<void> {
  if (adding <= 0) {
    return;
  }
  const room = await mailboxRoom(providerDb);
  if (room && adding > room.room) {
    throw licenseLimitReached("mailboxes", room.limit, room.inUse);
  }
}

/** The API's installation pool, imported when first needed (as lib/features.ts does). */
async function installationPool(): Promise<Database> {
  return (await import("../db.js")).providerDb;
}

/**
 * Guard a change of one tenant that may protect mailboxes (an include, an imported list of
 * IMAP accounts): counts the tenant's counted mailboxes before and, with `check`, after the
 * change inside the same transaction, and refuses when the change adds more than the key's
 * limit leaves room for. The transaction then rolls back, so nothing of the change stays.
 */
export async function mailboxLimitGuard(
  tx: DbExecutor,
  tenantId: string,
): Promise<{ check(): Promise<void> }> {
  const room = await mailboxRoom();
  if (!room) {
    return { check: async () => undefined };
  }
  const before = await countTenantLicensedMailboxes(tx, tenantId);
  return {
    async check() {
      const added = (await countTenantLicensedMailboxes(tx, tenantId)) - before;
      if (added > room.room) {
        throw licenseLimitReached("mailboxes", room.limit, room.inUse);
      }
    },
  };
}
