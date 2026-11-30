import { countLicensedMailboxes } from "@restow/core";
import { and, desc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { protectedObjects, sources } from "./schema/sources.js";
import { license } from "./schema/system.js";
import { users } from "./schema/users.js";

// biome-ignore lint/suspicious/noExplicitAny: a pool or transaction of any schema of this package.
type Reader = Pick<NodePgDatabase<any>, "select">;

/** The limits of a licence key; null: no limit (docs/LICENSING.md "Limits"). */
export interface InstalledLicenseLimits {
  mailboxes: number | null;
  tenants: number | null;
}

/** Whether the operator asked to run as Community (`RESTOW_RUN_AS_COMMUNITY`): no key applies. */
function runsAsCommunity(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = (env.RESTOW_RUN_AS_COMMUNITY ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/**
 * The limits of the active licence key, for the parts of the installation that do not ask the
 * licence module (the worker's directory sync): none without a key, for a Community row, while
 * the installation runs as Community, and for keys issued before 0.6.0.
 */
export async function readLicenseLimits(
  db: Reader,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<InstalledLicenseLimits> {
  const [row] = await db
    .select({
      edition: license.edition,
      mailboxLimit: license.mailboxLimit,
      tenantLimit: license.tenantLimit,
    })
    .from(license)
    .where(eq(license.active, true))
    .orderBy(desc(license.createdAt))
    .limit(1);
  if (!row || row.edition === "community" || runsAsCommunity(env)) {
    return { mailboxes: null, tenants: null };
  }
  return { mailboxes: row.mailboxLimit, tenants: row.tenantLimit };
}

/**
 * True for a Microsoft 365 mailbox or OneDrive whose account cannot sign in (shared and
 * resource mailboxes, blocked accounts), as the directory sync recorded it.
 */
export const signInDisabledSql = sql<boolean>`coalesce((
  ${sources.kind} = 'm365'
  and ${users.entraObjectId} is not null
  and (${sources.config}->'directory'->'sharedOrBlockedIds') @> to_jsonb(${users.entraObjectId}::text)
), false)`;

/**
 * Mailboxes of one tenant that count towards a licence's mailbox limit (@restow/core
 * `countLicensedMailboxes`: accounts that can sign in; imported mailboxes never count). Call
 * inside that tenant's pinned transaction.
 */
export async function countTenantLicensedMailboxes(tx: Reader, tenantId: string): Promise<number> {
  const rows = await tx
    .select({
      kind: protectedObjects.kind,
      status: protectedObjects.status,
      userId: protectedObjects.userId,
      signInDisabled: signInDisabledSql,
    })
    .from(protectedObjects)
    .innerJoin(sources, eq(sources.id, protectedObjects.sourceId))
    .leftJoin(users, eq(users.id, protectedObjects.userId))
    .where(
      and(
        eq(protectedObjects.tenantId, tenantId),
        eq(protectedObjects.status, "active"),
        sql`${sources.kind} <> 'import'`,
      ),
    );
  return countLicensedMailboxes(rows);
}
