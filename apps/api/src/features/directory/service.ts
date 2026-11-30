import {
  type AccountIssue,
  type AccountRow,
  type DirectoryLastRun,
  type GroupSummary,
  type ImapAccountInput,
  type InactiveState,
  inactiveState,
  isGraphError,
  isServiceLimitedFailure,
  isSourceWideLoginFailure,
  loginQuestionState,
  normalizeAccounts,
  notBackedUpReason,
  type ProtectionOverride,
  type ProtectionRulesDto,
  parseImapAccountsCsv,
  readDirectoryState,
  readinessWithoutFreshness,
  readProtection,
  rulesToRecord,
  searchGroups,
  TokenAcquisitionError,
  writeDirectoryState,
  writeOverride,
  writeRules,
} from "@restow/core";
import {
  type CredentialStatus,
  type Database,
  type Job,
  jobs,
  legalHolds,
  type ProtectedObject,
  protectedObjects,
  type Source,
  snapshots,
  sources,
  users,
} from "@restow/db";
import { productName } from "@restow/i18n";
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { config as processConfig } from "../../config.js";
import { audit } from "../../lib/audit.js";
import { mailboxLimitGuard } from "../../lib/license-limits.js";
import { deleteSecret, readSecret, replaceSecret, storeSecret } from "../../lib/secrets.js";
import { type Transaction, withTenantTx } from "../../lib/tenant-context.js";
import { ProblemError } from "../../problem.js";
import { coverageOf, loadMailCoverage, type ObjectCoverage } from "../backup-jobs/coverage.js";
import { causeToRecord, type FailureDto, failureDto } from "../failures/dto.js";
import { causeOfImapProbe } from "../failures/probe.js";
import type { JobThrottleDto } from "../jobs/dto.js";
import { enqueueFirstBackups } from "../jobs/service.js";
import { graphClientForSource } from "../sources/entra.js";
import {
  type ImapProbeFailure,
  type ImapProbeInput,
  type ImapProbeResult,
  probeImapConnection,
} from "../sources/imap.js";
import { storedHostMayBePrivate } from "../sources/imap-host.js";
import type { ImapAuthMode } from "../sources/schemas.js";
import { parseReasons } from "../verify/details.js";
import { emptyStateOf, loadEmptyConfirmations } from "../verify/empty.js";
import { loadObjectVerifications, withBackupAgeNow } from "../verify/verification-state.js";
import {
  acknowledgementDto,
  causeCountsDto,
  type WarningAcknowledgementDto,
  type WarningCauseCountDto,
} from "../warnings/dto.js";
import { loadMailWarnings, type WarningFact } from "../warnings/state.js";
import { type EnqueueOutcome, enqueueDirectorySync, findPendingSync } from "./enqueue.js";
import {
  containsPattern,
  decideOverride,
  fullSyncPending,
  isNotSelected,
  modeForKind,
  rulesFromInput,
} from "./logic.js";
import { enqueueLoginProbes, markLoginWorked, resetLoginState } from "./login-state.js";
import {
  type BulkConfirmInactiveInput,
  type BulkProtectionInput,
  type ConfirmInactiveInput,
  type DismissLoginQuestionInput,
  MAX_BULK_OBJECTS,
  type ObjectCredentialInput,
  type ObjectsFilter,
  type ObjectsQuery,
  type PeopleQuery,
  type ProtectionOverrideInput,
  type RulesInput,
} from "./schemas.js";

/**
 * Directory service: the protected objects of a tenant, the rules that decide
 * them, per-object decisions, sync control for M365 sources and the account
 * list of IMAP sources. Everything runs inside the tenant's RLS context and
 * every change is audited.
 */

/** Audit actions of this feature. */
export const DIRECTORY_AUDIT_ACTIONS = {
  rulesUpdated: "directory.rules.updated",
  syncRequested: "directory.sync.requested",
  protectionChanged: "directory.protection.changed",
  bulkProtectionChanged: "directory.protection.bulk_changed",
  accountsImported: "directory.accounts.imported",
  accountDeleted: "directory.account.deleted",
  credentialSet: "directory.account.credential_set",
  credentialTested: "directory.account.credential_tested",
  inactiveConfirmed: "directory.inactive.confirmed",
  inactiveBulkConfirmed: "directory.inactive.bulk_confirmed",
  /** The worker raised the login question of an IMAP account (system actor). */
  loginQuestionRaised: "directory.login.question_raised",
  /** An admin answered "No" to the login question. */
  loginDismissed: "directory.login.dismissed",
  /** A shut-down IMAP account's login works again: by the probe (system) or a test login. */
  loginRestored: "directory.login.restored",
} as const;

/** Who acts: a signed-in person, or an API key on behalf of an integration. */
export interface Actor {
  /** better-auth user id; null for API keys. */
  userId: string | null;
  /** Audit label: an address or `api-key:<id>`. */
  label: string;
  ip: string | null;
}

export type ObjectKind = ProtectedObject["kind"];
export type ObjectStatus = ProtectedObject["status"];
export type RecoveryReadiness = "green" | "yellow" | "red";

export interface ObjectCounts {
  total: number;
  active: number;
  excluded: number;
  orphaned: number;
  mailbox: number;
  onedrive: number;
  imap: number;
  site: number;
  group: number;
  /** Orphaned objects nobody confirmed as intended yet (amber "please confirm"). */
  toConfirm: number;
  /**
   * Active IMAP accounts whose login question waits for an answer ("was this account shut
   * down?"). Not part of `toConfirm`: that count keeps meaning "orphaned and unconfirmed", which
   * feeds the readiness and the warnings.
   */
  loginQuestions: number;
}

export interface PendingSyncDto {
  id: string;
  status: "queued" | "active";
  startedAt: string | null;
  /** While Microsoft Graph makes the running sync wait (`jobs.payload.runtime.throttle`). */
  throttle: JobThrottleDto | null;
}

/** The last sync run as the client sees it: the stored run, its cause turned into a DTO. */
export type DirectoryLastRunDto = Omit<DirectoryLastRun, "failure"> & {
  /** Why the run failed and what to do; null for a green run or a run stored before causes existed. */
  failure: FailureDto | null;
};

export interface SourceSyncDto {
  lastRun: DirectoryLastRunDto | null;
  lastFullSyncAt: string | null;
  /** An admin asked for a full enumeration that has not run yet. */
  fullSyncPending: boolean;
  /**
   * Mailboxes the last run left out because the licence's mailbox limit is reached
   * (docs/LICENSING.md "Limits"); null when it left none out.
   */
  mailboxLimit: { skipped: number; at: string } | null;
  pendingJob: PendingSyncDto | null;
}

export interface DirectorySourceDto {
  id: string;
  name: string;
  kind: Source["kind"];
  status: Source["status"];
  errorMessage: string | null;
  /** The classified cause behind `errorMessage`; null for a healthy source or a text-only row. */
  failure: FailureDto | null;
  lastSyncAt: string | null;
  /** M365: admin consent was granted (the source knows its Entra tenant). */
  consentGranted: boolean;
  /** Null for IMAP sources: they have no directory to apply rules to. */
  rules: ProtectionRulesDto | null;
  overrideCount: number;
  /** Null for IMAP sources. */
  sync: SourceSyncDto | null;
  /** Null for M365 sources; `"shared"` when absent, same default as everywhere else (docs/IMAP.md). */
  imapAuthMode: ImapAuthMode | null;
  counts: ObjectCounts;
}

export interface ProtectedObjectDto {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceKind: Source["kind"];
  kind: ObjectKind;
  origin: ProtectedObject["origin"];
  status: ObjectStatus;
  /**
   * Why an `orphaned` mailbox is not backed up although its user is still in the directory:
   * the account is disabled or has no Exchange Online licence. Its backups are kept, it is never
   * overdue, and it turns active again by itself. Null for every other object, and for an
   * object that was removed from the source.
   */
  statusReason: "account_disabled" | "no_license" | "locked" | "login_refused" | null;
  /**
   * The open question "was this account shut down?" of an active IMAP account whose password
   * login keeps being refused (@restow/core `loginQuestionState`, docs/IMAP.md): `dismissedAt` is
   * set once an admin answered "No" (the question comes back after 90 days or a new streak),
   * `sourceWide` says that the login fails for (almost) the whole source, which points at the
   * source's password first. Null for every other object.
   */
  loginQuestion: {
    askedAt: string;
    failedSince: string | null;
    runs: number;
    dismissedAt: string | null;
    sourceWide: boolean;
  } | null;
  /**
   * An `orphaned` object's confirmation (@restow/core `inactiveState`): `to_confirm` reads amber
   * "Not backed up any more, please confirm" and keeps the tenant from green, `confirmed` grey
   * "Intentionally no longer backed up". Null for every other object.
   */
  inactiveState: InactiveState | null;
  /** When the object last stopped being backed up (turned `orphaned`); null otherwise. */
  inactiveSince: string | null;
  /** Who confirmed it and when: an address, `api-key:<id>`, or `migration` (before 0.4.7). */
  statusConfirmedAt: string | null;
  statusConfirmedBy: string | null;
  /**
   * For a OneDrive Microsoft locked: why its owner's account is inactive (no licence, disabled),
   * when the directory knows it from the owner's mailbox. The usual cause of the lock.
   */
  lockHint: "account_disabled" | "no_license" | null;
  externalId: string;
  displayName: string | null;
  userId: string | null;
  email: string | null;
  upn: string | null;
  /** Sign-in disabled member with a mailbox: shared, resource or blocked. */
  sharedOrBlocked: boolean;
  /** Admin decision that beats the rules (M365 objects only). */
  override: ProtectionOverride | null;
  /**
   * `excluded` only because the source is in `selected` mode and nothing
   * chose this object — the mode's default, not a decision against it. Shown
   * as "Not selected" instead of "Excluded".
   */
  notSelected: boolean;
  lastBackupAt: string | null;
  snapshotCount: number;
  /** An active legal hold is placed on this object: it cannot be removed, and its backups are kept. */
  legalHold: boolean;
  latestBackupJob: {
    id: string;
    status: Job["status"];
    at: string;
    /** Why that backup failed, when it did and the cause is known. */
    failure: FailureDto | null;
    /**
     * A failed run a service held back (Graph throttled or unavailable, the storage asking to
     * slow down, @restow/core `isServiceLimitedFailure`): no failure, the next scheduled run
     * tries again, so the UI shows it amber, never as "backup failed".
     */
    serviceLimited: boolean;
    /**
     * A failed run that did not back up because the account is disabled or unlicensed, with
     * that reason (@restow/core `notBackedUpReason`): neutral, never "backup failed".
     */
    notBackedUp: "account_disabled" | "no_license" | "locked" | "login_refused" | null;
  } | null;
  /**
   * The rating of the newest backup. `empty` (0.5.0): the object reads "empty", neutral, as on
   * the readiness page (verify/empty.ts emptyStateOf): confirmed by an admin, or empty by
   * Microsoft 365 as well; null otherwise.
   */
  readiness: {
    rating: RecoveryReadiness;
    checkedAt: string;
    empty?: "admin" | "source" | null;
  } | null;
  /** The backup job that covers it; null when none does. */
  job: { id: string; name: string; scheduled: boolean } | null;
  /**
   * Whether it is backed up on a schedule: `scheduled` (in a job that runs), `unscheduled` (in a
   * job that is paused or runs by hand only), `none` (in no job); null when it may not be backed
   * up at all (excluded, orphaned, or its source does not work).
   */
  coverage: ObjectCoverage | null;
  /**
   * An active object that no ENABLED mail job covers ("In no backup job"): nothing backs it up,
   * whether no job names it or only a disabled one. Its readiness is the rating of its newest
   * backup without that backup's age, it is never overdue and keeps the tenant from green.
   */
  withoutJob: boolean;
  /**
   * The newest finished backup went through but left items behind (features/warnings): `open`
   * counts as a warning, `acknowledged` was looked at and accepted for these causes. Null when
   * the newest backup is complete, failed outright (see `latestBackupJob`) or missing.
   */
  warning: ObjectWarningDto | null;
  /**
   * The IMAP account's own sealed password (`imapAuthMode: "per_mailbox"`) or a
   * master-user login test (docs/IMAP.md): whether one is set, and the result
   * of the last "test login". Null for every non-IMAP object.
   *
   * `authMode` is the parent source's `imapAuthMode` at read time, so the UI
   * can tell the cases apart: only `per_mailbox` needs, and ever shows, its
   * own password (`hasPassword`/"Set password"); `shared` and `master_user`
   * mailboxes never carry one of their own, so `hasPassword` there is not a
   * missing-credential signal, only the result of the last "test login" is.
   */
  credential: {
    authMode: ImapAuthMode;
    hasPassword: boolean;
    status: CredentialStatus | null;
    checkedAt: string | null;
    error: string | null;
    /** `error`'s reason, for a translated hint; the raw text is only ever secondary detail. */
    errorReason: ImapProbeFailure | null;
    /** The classified cause of a failed login test (why, what to do); null when it passed or was never tested. */
    failure: FailureDto | null;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface ObjectWarningDto {
  state: "open" | "acknowledged";
  /** The run that left the items behind (History opens it). */
  runId: string;
  failedItems: number;
  /** Failed items per cause, most frequent first. */
  causes: WarningCauseCountDto[];
  /** Causes no acknowledgement covers. */
  newCauses: string[];
  acknowledgement: WarningAcknowledgementDto | null;
}

export interface ObjectsPage {
  items: ProtectedObjectDto[];
  total: number;
  page: number;
  pageSize: number;
}

/** Why a sync that a change asked for was not queued. */
export type SyncNotQueuedReason = "source_disabled" | "consent_outstanding" | "queue_unavailable";

export type SyncQueueResult =
  | EnqueueOutcome
  | { status: "not_queued"; reason: SyncNotQueuedReason };

export interface RulesResult {
  rules: ProtectionRulesDto;
  sync: SyncQueueResult;
}

export interface ProtectionResult {
  object: ProtectedObjectDto;
  /** Set when the decision needs a sync to settle (a reset of an M365 object). */
  sync: SyncQueueResult | null;
}

export interface UserProtectionResult {
  userId: string;
  action: ProtectionOverrideInput["action"];
  objects: ProtectedObjectDto[];
  sync: SyncQueueResult | null;
}

export interface BulkProtectionResult {
  sourceId: string;
  action: ProtectionOverrideInput["action"];
  /** Objects named or matched by the filter, before applying to the source's own. */
  matched: number;
  /** Of those, how many actually belong to this source and were changed. */
  updated: number;
  sync: SyncQueueResult | null;
}

export type AccountState = "new" | "existing";

/** One imported account as reported back: never the password itself, only whether it had one. */
export type ImportedAccount = Omit<ImapAccountInput, "password"> & {
  state: AccountState;
  hasPassword: boolean;
};

export interface ImportOutcome {
  created: number;
  existing: number;
  accounts: ImportedAccount[];
  issues: AccountIssue[];
  dryRun: boolean;
}

export interface CsvImportOutcome extends ImportOutcome {
  hasHeader: boolean;
  delimiter: "," | ";" | "\t";
}

const iso = (value: Date | null | undefined): string | null => value?.toISOString() ?? null;

const EMPTY_COUNTS: ObjectCounts = {
  total: 0,
  active: 0,
  excluded: 0,
  orphaned: 0,
  mailbox: 0,
  onedrive: 0,
  imap: 0,
  site: 0,
  group: 0,
  toConfirm: 0,
  loginQuestions: 0,
};

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function sourceNotFound(): ProblemError {
  return new ProblemError(404, "Source not found");
}

async function loadSource(
  tx: Transaction,
  tenantId: string,
  sourceId: string,
  options: { lock?: boolean } = {},
): Promise<Source> {
  const query = tx
    .select()
    .from(sources)
    .where(and(eq(sources.tenantId, tenantId), eq(sources.id, sourceId)));
  const [row] = await (options.lock ? query.for("update") : query).limit(1);
  if (!row) {
    throw sourceNotFound();
  }
  return row;
}

function requireM365(source: Source): Source & { kind: "m365" } {
  if (source.kind !== "m365") {
    throw new ProblemError(409, "Not a Microsoft 365 source", {
      detail: "IMAP sources have no directory; their accounts are maintained by hand.",
    });
  }
  return source as Source & { kind: "m365" };
}

function requireImap(source: Source): void {
  if (source.kind !== "imap") {
    throw new ProblemError(409, "Not an IMAP source", {
      detail: "Accounts of a Microsoft 365 source come from the directory sync.",
    });
  }
}

/** Why the source cannot run a sync right now; null when it can. */
function syncBlocker(source: Source): Exclude<SyncNotQueuedReason, "queue_unavailable"> | null {
  if (source.status === "disabled") {
    return "source_disabled";
  }
  return source.entraTenantId ? null : "consent_outstanding";
}

/** Queue a sync after a change; report instead of failing when it cannot run. */
async function queueSyncAfterChange(
  db: Database,
  tenantId: string,
  source: Source,
): Promise<SyncQueueResult> {
  const blocker = syncBlocker(source);
  if (blocker) {
    return { status: "not_queued", reason: blocker };
  }
  try {
    return await enqueueDirectorySync(db, tenantId, source.id);
  } catch (error) {
    // The change itself is saved; the next scheduled sync applies it.
    if (error instanceof ProblemError && error.status === 503) {
      return { status: "not_queued", reason: "queue_unavailable" };
    }
    throw error;
  }
}

async function objectCounts(tx: Transaction, tenantId: string): Promise<Map<string, ObjectCounts>> {
  const rows = await tx
    .select({
      sourceId: protectedObjects.sourceId,
      kind: protectedObjects.kind,
      status: protectedObjects.status,
      n: count(),
      unconfirmed:
        sql<number>`count(*) filter (where ${protectedObjects.statusConfirmedAt} is null)`.mapWith(
          Number,
        ),
      loginQuestions:
        sql<number>`count(*) filter (where ${protectedObjects.loginQuestionAt} is not null and ${protectedObjects.loginQuestionDismissedAt} is null)`.mapWith(
          Number,
        ),
    })
    .from(protectedObjects)
    .where(eq(protectedObjects.tenantId, tenantId))
    .groupBy(protectedObjects.sourceId, protectedObjects.kind, protectedObjects.status);
  const counts = new Map<string, ObjectCounts>();
  for (const row of rows) {
    const entry = counts.get(row.sourceId) ?? { ...EMPTY_COUNTS };
    entry.total += row.n;
    entry[row.status] += row.n;
    entry[row.kind] += row.n;
    if (row.status === "orphaned") {
      entry.toConfirm += row.unconfirmed;
    }
    if (row.status === "active") {
      entry.loginQuestions += row.loginQuestions;
    }
    counts.set(row.sourceId, entry);
  }
  return counts;
}

async function toSourceDto(
  tx: Transaction,
  source: Source,
  counts: ObjectCounts,
): Promise<DirectorySourceDto> {
  const { rules, overrides } = readProtection(source.config);
  const state = readDirectoryState(source.config);
  const pending =
    source.kind === "m365" ? await findPendingSync(tx, source.tenantId, source.id) : null;
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    status: source.status,
    errorMessage: source.errorMessage,
    failure: failureDto(source.failure),
    lastSyncAt: iso(source.lastSyncAt),
    consentGranted: source.entraTenantId !== null,
    rules: source.kind === "m365" ? rulesToRecord(rules) : null,
    overrideCount: source.kind === "m365" ? Object.keys(overrides).length : 0,
    sync:
      source.kind === "m365"
        ? {
            lastRun: state.lastRun
              ? { ...state.lastRun, failure: failureDto(state.lastRun.failure) }
              : null,
            lastFullSyncAt: state.lastFullSyncAt,
            fullSyncPending: fullSyncPending(state.fullSyncRequestedAt, state.lastFullSyncAt),
            mailboxLimit: state.mailboxLimit,
            pendingJob: pending
              ? {
                  id: pending.id,
                  status: pending.status,
                  startedAt: iso(pending.startedAt),
                  throttle: pending.throttle,
                }
              : null,
          }
        : null,
    imapAuthMode: source.kind === "imap" ? (source.config.imapAuthMode ?? "shared") : null,
    counts,
  };
}

/** A person of the protection directory (not a login account), for pickers. */
export interface DirectoryPersonDto {
  id: string;
  displayName: string | null;
  email: string;
}

/**
 * People of the tenant's protection directory whose name, address or UPN contains `search`, by
 * name; at most `limit` of them and whether there are more. The machine table assigns machines to
 * them (features/endpoints).
 */
export async function listPeople(
  db: Database,
  tenantId: string,
  query: PeopleQuery,
): Promise<{ items: DirectoryPersonDto[]; more: boolean }> {
  return withTenantTx(db, tenantId, async (tx) => {
    const pattern = query.search ? containsPattern(query.search) : null;
    const rows = await tx
      .select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users)
      .where(
        and(
          eq(users.tenantId, tenantId),
          pattern
            ? or(
                ilike(users.displayName, pattern),
                ilike(users.email, pattern),
                ilike(users.upn, pattern),
              )
            : undefined,
        ),
      )
      .orderBy(asc(sql`lower(coalesce(${users.displayName}, ${users.email}))`), asc(users.id))
      .limit(query.limit + 1);
    return { items: rows.slice(0, query.limit), more: rows.length > query.limit };
  });
}

/** Every source of the tenant with its rules, sync state and object counts. */
export async function listSources(db: Database, tenantId: string): Promise<DirectorySourceDto[]> {
  return withTenantTx(db, tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(sources)
      // The import source has no directory, rules or accounts; the Imports pages own it.
      .where(and(eq(sources.tenantId, tenantId), ne(sources.kind, "import")))
      .orderBy(asc(sources.name));
    const counts = await objectCounts(tx, tenantId);
    const result: DirectorySourceDto[] = [];
    for (const row of rows) {
      result.push(await toSourceDto(tx, row, counts.get(row.id) ?? { ...EMPTY_COUNTS }));
    }
    return result;
  });
}

/** Replace the rule set of an M365 source and queue a sync that applies it. */
export async function updateRules(
  db: Database,
  tenantId: string,
  sourceId: string,
  input: RulesInput,
  actor: Actor,
): Promise<RulesResult> {
  const { source, rules } = await withTenantTx(db, tenantId, async (tx) => {
    const current = requireM365(await loadSource(tx, tenantId, sourceId, { lock: true }));
    const next = rulesFromInput(input);
    await tx
      .update(sources)
      .set({ config: writeRules(current.config, next) })
      .where(eq(sources.id, sourceId));
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.rulesUpdated,
      target: sourceId,
      targetType: "source",
      ip: actor.ip,
      details: {
        rules: rulesToRecord(next),
        previous: rulesToRecord(readProtection(current.config).rules),
      },
    });
    return { source: current, rules: next };
  });
  return { rules: rulesToRecord(rules), sync: await queueSyncAfterChange(db, tenantId, source) };
}

/** Queue a sync now; `full` enumerates the whole directory instead of the changes. */
export async function requestSync(
  db: Database,
  tenantId: string,
  sourceId: string,
  options: { full: boolean },
  actor: Actor,
): Promise<EnqueueOutcome> {
  await withTenantTx(db, tenantId, async (tx) => {
    const source = requireM365(await loadSource(tx, tenantId, sourceId, { lock: true }));
    const blocker = syncBlocker(source);
    if (blocker === "source_disabled") {
      throw new ProblemError(409, "Source disabled", {
        detail: "Enable the source before running a directory sync.",
      });
    }
    if (blocker === "consent_outstanding") {
      throw new ProblemError(409, "Consent outstanding", {
        detail: "Admin consent for this Microsoft 365 tenant has not been granted yet.",
      });
    }
    if (options.full) {
      const state = readDirectoryState(source.config);
      await tx
        .update(sources)
        .set({
          config: writeDirectoryState(source.config, {
            ...state,
            fullSyncRequestedAt: new Date().toISOString(),
          }),
        })
        .where(eq(sources.id, sourceId));
    }
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.syncRequested,
      target: sourceId,
      targetType: "source",
      ip: actor.ip,
      details: { full: options.full },
    });
  });
  return enqueueDirectorySync(db, tenantId, sourceId);
}

/** Map Graph and sign-in failures of an interactive lookup onto problems. */
function graphProblem(error: unknown): unknown {
  if (error instanceof TokenAcquisitionError) {
    return new ProblemError(502, "Tenant sign-in failed", {
      type: "urn:restow:problem:graph-sign-in",
      detail: `${productName()} could not sign in to this Microsoft 365 tenant. Check the source's consent.`,
    });
  }
  if (isGraphError(error)) {
    return error.status === 401 || error.status === 403
      ? new ProblemError(502, "Permission missing", {
          type: "urn:restow:problem:graph-permission",
          detail:
            "Microsoft Graph refused to list groups. Grant admin consent again so the app holds Group.Read.All.",
          extensions: { graphStatus: error.status, graphCode: error.code ?? null },
        })
      : new ProblemError(502, "Microsoft Graph unavailable", {
          type: "urn:restow:problem:graph-unavailable",
          detail: "Microsoft Graph did not answer the group search. Try again in a moment.",
          extensions: { graphStatus: error.status, graphCode: error.code ?? null },
        });
  }
  return error;
}

/** Groups of the source's tenant for the rules editor's picker. */
export async function searchSourceGroups(
  db: Database,
  tenantId: string,
  sourceId: string,
  search: string,
): Promise<GroupSummary[]> {
  const source = requireM365(
    await withTenantTx(db, tenantId, (tx) => loadSource(tx, tenantId, sourceId)),
  );
  if (!source.entraTenantId) {
    throw new ProblemError(409, "Consent outstanding", {
      detail: "Admin consent for this Microsoft 365 tenant has not been granted yet.",
    });
  }
  try {
    return await searchGroups(
      graphClientForSource(db, {
        id: source.id,
        tenantId,
        entraTenantId: source.entraTenantId,
        secretRef: source.secretRef,
      }),
      search,
    );
  } catch (error) {
    throw graphProblem(error);
  }
}

// ---------------------------------------------------------------------------
// Protected objects
// ---------------------------------------------------------------------------

type ObjectRow = {
  object: ProtectedObject;
  sourceName: string;
  sourceKind: Source["kind"];
  sourceConfig: unknown;
  email: string | null;
  upn: string | null;
  entraObjectId: string | null;
};

/**
 * True when the row is `excluded` only because its source is in `selected`
 * mode and never chose it (no `exclude` override on the object). Needs the
 * `sources` join, mirroring {@link isNotSelected} in SQL.
 */
// Both predicates are wrapped in coalesce: a config without the key yields
// NULL, and NOT NULL would silently drop the row from the opposite filter.
function notSelectedSql(): SQL {
  return sql`coalesce((
    ${sources.kind} = 'm365'
    and ${protectedObjects.status} = 'excluded'
    and (case when ${protectedObjects.kind} = 'site'
      then (${sources.config}->'protection'->>'sites')
      when ${protectedObjects.kind} = 'group'
      then coalesce(${sources.config}->'protection'->>'groups', 'selected')
      else (${sources.config}->'scope'->>'mode') end) = 'selected'
    and coalesce(${sources.config}->'protection'->'overrides'->>${protectedObjects.externalId}, '') <> 'exclude'
  ), false)`;
}

/** True when the mailbox is sign-in disabled with an address (shared, resource, blocked). */
function sharedOrBlockedSql(): SQL {
  return sql`coalesce((
    ${protectedObjects.kind} = 'mailbox'
    and ${sources.kind} = 'm365'
    and ${users.entraObjectId} is not null
    and (${sources.config}->'directory'->'sharedOrBlockedIds') @> to_jsonb(${users.entraObjectId}::text)
  ), false)`;
}

/**
 * The ids of the objects that match a job filter, or undefined without one. The scope rule of
 * the jobs ("all" covers what no other job has) is applied in code, so the filter becomes an id list.
 */
async function jobFilterIds(
  tx: Transaction,
  tenantId: string,
  job: ObjectsFilter["job"],
): Promise<string[] | undefined> {
  if (!job) {
    return undefined;
  }
  const { objects, links } = await loadMailCoverage(tx, tenantId);
  return objects.filter((object) => coverageOf(object, links) === job).map((object) => object.id);
}

function objectFilters(tenantId: string, query: ObjectsFilter, jobIds?: readonly string[]): SQL {
  const conditions: SQL[] = [eq(protectedObjects.tenantId, tenantId)];
  if (jobIds) {
    conditions.push(jobIds.length > 0 ? inArray(protectedObjects.id, [...jobIds]) : sql`false`);
  }
  if (query.kind) {
    conditions.push(eq(protectedObjects.kind, query.kind));
  }
  if (query.status === "not_selected") {
    conditions.push(notSelectedSql());
  } else if (query.status === "login_question") {
    // An IMAP account whose login question waits for an answer (a "No" takes it out).
    conditions.push(
      and(
        eq(protectedObjects.status, "active"),
        isNotNull(protectedObjects.loginQuestionAt),
        isNull(protectedObjects.loginQuestionDismissedAt),
      ) as SQL,
    );
  } else if (query.status === "to_confirm" || query.status === "confirmed") {
    conditions.push(
      and(
        eq(protectedObjects.status, "orphaned"),
        query.status === "to_confirm"
          ? isNull(protectedObjects.statusConfirmedAt)
          : isNotNull(protectedObjects.statusConfirmedAt),
      ) as SQL,
    );
  } else if (query.status === "excluded") {
    // Apart from `not_selected`: that one has its own filter value.
    conditions.push(and(eq(protectedObjects.status, "excluded"), not(notSelectedSql())) as SQL);
  } else if (query.status) {
    conditions.push(eq(protectedObjects.status, query.status));
  }
  if (query.sourceId) {
    conditions.push(eq(protectedObjects.sourceId, query.sourceId));
  }
  if (query.sharedOrBlocked !== undefined) {
    conditions.push(query.sharedOrBlocked ? sharedOrBlockedSql() : not(sharedOrBlockedSql()));
  }
  if (query.search) {
    const pattern = containsPattern(query.search);
    const match = or(
      ilike(protectedObjects.displayName, pattern),
      ilike(protectedObjects.externalId, pattern),
      ilike(users.email, pattern),
      ilike(users.upn, pattern),
    );
    if (match) {
      conditions.push(match);
    }
  }
  return and(...conditions) as SQL;
}

function orderFor(query: ObjectsQuery): SQL[] {
  const direction = query.order === "desc" ? sql.raw("DESC") : sql.raw("ASC");
  const column = {
    name: sql`lower(coalesce(${protectedObjects.displayName}, ${users.email}, ${protectedObjects.externalId}))`,
    kind: sql`${protectedObjects.kind}`,
    status: sql`${protectedObjects.status}`,
    createdAt: sql`${protectedObjects.createdAt}`,
    updatedAt: sql`${protectedObjects.updatedAt}`,
  }[query.sort];
  return [sql`${column} ${direction}`, sql`${protectedObjects.id} ASC`];
}

function baseObjectQuery(tx: Transaction) {
  return (
    tx
      .select({
        object: protectedObjects,
        sourceName: sources.name,
        sourceKind: sources.kind,
        sourceConfig: sources.config,
        email: users.email,
        upn: users.upn,
        entraObjectId: users.entraObjectId,
      })
      .from(protectedObjects)
      // Imported mailboxes (source kind `import`) have no protection scope; the
      // Imports pages list them, never the directory.
      .innerJoin(
        sources,
        and(eq(protectedObjects.sourceId, sources.id), ne(sources.kind, "import")),
      )
      .leftJoin(users, eq(protectedObjects.userId, users.id))
  );
}

interface BackupFacts {
  lastBackupAt: Date | null;
  snapshotCount: number;
  legalHold: boolean;
  latestJob: { id: string; status: Job["status"]; at: Date; failure: unknown } | null;
  readiness: {
    rating: RecoveryReadiness;
    checkedAt: Date;
    empty: "admin" | "source" | null;
  } | null;
}

function emptyFacts(): BackupFacts {
  return {
    lastBackupAt: null,
    snapshotCount: 0,
    legalHold: false,
    latestJob: null,
    readiness: null,
  };
}

/** Last completed snapshot, latest backup job and the rating of that snapshot per object. */
async function backupFacts(
  tx: Transaction,
  tenantId: string,
  objectIds: string[],
  /**
   * The objects rated without the age of their last backup: those removed from their source
   * (status `orphaned`) and the active ones in no enabled backup job.
   */
  orphanedIds: ReadonlySet<string> = new Set(),
  now: Date = new Date(),
): Promise<Map<string, BackupFacts>> {
  const facts = new Map<string, BackupFacts>();
  if (objectIds.length === 0) {
    return facts;
  }
  const factsOf = (id: string) => {
    const entry = facts.get(id) ?? emptyFacts();
    facts.set(id, entry);
    return entry;
  };

  const snapshotRows = await tx
    .select({
      objectId: snapshots.protectedObjectId,
      total: count(),
      lastBackupAt: sql<Date | null>`max(${snapshots.completedAt}) filter (where ${snapshots.status} = 'active' and ${snapshots.manifestPath} is not null)`,
    })
    .from(snapshots)
    .where(and(eq(snapshots.tenantId, tenantId), inArray(snapshots.protectedObjectId, objectIds)))
    .groupBy(snapshots.protectedObjectId);
  for (const row of snapshotRows) {
    const entry = factsOf(row.objectId);
    entry.snapshotCount = row.total;
    entry.lastBackupAt = row.lastBackupAt ? new Date(row.lastBackupAt) : null;
  }

  const holdRows = await tx
    .select({ objectId: legalHolds.protectedObjectId })
    .from(legalHolds)
    .where(
      and(
        eq(legalHolds.tenantId, tenantId),
        eq(legalHolds.active, true),
        inArray(legalHolds.protectedObjectId, objectIds),
      ),
    )
    .groupBy(legalHolds.protectedObjectId);
  for (const row of holdRows) {
    if (row.objectId) {
      factsOf(row.objectId).legalHold = true;
    }
  }

  const jobRows = await tx
    .selectDistinctOn([jobs.protectedObjectId], {
      objectId: jobs.protectedObjectId,
      id: jobs.id,
      status: jobs.status,
      at: sql<Date>`coalesce(${jobs.completedAt}, ${jobs.startedAt}, ${jobs.createdAt})`,
      failure: jobs.failure,
    })
    .from(jobs)
    .where(
      and(
        eq(jobs.tenantId, tenantId),
        eq(jobs.queue, "backup"),
        inArray(jobs.protectedObjectId, objectIds),
      ),
    )
    .orderBy(jobs.protectedObjectId, desc(jobs.createdAt));
  for (const row of jobRows) {
    if (row.objectId) {
      factsOf(row.objectId).latestJob = {
        id: row.id,
        status: row.status,
        at: new Date(row.at),
        failure: row.failure,
      };
    }
  }

  // The rating of the newest backup only: after a new backup the object has
  // no rating until a check has read that backup back. An object removed from
  // its source keeps its last backup for good: it is rated by whether that
  // backup restores, not by its age, as the readiness view (verify/service.ts
  // readinessOverview) and the statistics rate it.
  // The age of the newest backup judged now, as the readiness page does
  // (verification-state.ts verificationStateNow).
  const verifications = await loadObjectVerifications(tx, tenantId, objectIds);
  const confirmations = await loadEmptyConfirmations(tx, tenantId, objectIds);
  for (const [objectId, objectFacts] of verifications) {
    const report = objectFacts.verification.report;
    if (report) {
      const rating = orphanedIds.has(objectId)
        ? readinessWithoutFreshness(parseReasons(report.reasons))
        : withBackupAgeNow(report.readiness, objectFacts.latestSnapshot?.completedAt, now, false);
      const empty = emptyStateOf(report, confirmations.get(objectId), orphanedIds.has(objectId));
      factsOf(objectId).readiness = { rating, checkedAt: report.checkedAt, empty };
    }
  }
  return facts;
}

async function toObjectDtos(
  tx: Transaction,
  tenantId: string,
  rows: readonly ObjectRow[],
  now: Date = new Date(),
): Promise<ProtectedObjectDto[]> {
  const coverage =
    rows.length > 0
      ? await loadMailCoverage(tx, tenantId)
      : { objects: [], links: new Map(), withoutJob: new Set<string>() };
  const facts = await backupFacts(
    tx,
    tenantId,
    rows.map((row) => row.object.id),
    new Set(
      rows
        .filter((row) => row.object.status === "orphaned" || coverage.withoutJob.has(row.object.id))
        .map((row) => row.object.id),
    ),
    now,
  );
  const eligible = new Map(coverage.objects.map((object) => [object.id, object]));
  const warnings = await loadMailWarnings(tx, tenantId, { ids: rows.map((row) => row.object.id) });
  const lockHints = await ownerInactiveReasons(tx, tenantId, rows);
  const sourceWide = await sourceWideLoginFailures(tx, tenantId, rows);
  // One parse of each source's config per page, not per row.
  const configs = new Map<
    string,
    {
      mode: ProtectionRulesDto["mode"];
      sites: ProtectionRulesDto["sites"];
      groups: ProtectionRulesDto["groups"];
      overrides: Record<string, ProtectionOverride>;
      shared: Set<string>;
      imapAuthMode: ImapAuthMode;
    }
  >();
  const configOf = (row: ObjectRow) => {
    let entry = configs.get(row.object.sourceId);
    if (!entry) {
      const { rules, overrides } = readProtection(row.sourceConfig);
      const raw = row.sourceConfig as { imapAuthMode?: ImapAuthMode } | null | undefined;
      entry = {
        mode: rules.mode,
        sites: rules.sites,
        groups: rules.groups,
        overrides: { ...overrides },
        shared: new Set(readDirectoryState(row.sourceConfig).sharedOrBlockedIds),
        imapAuthMode: raw?.imapAuthMode ?? "shared",
      };
      configs.set(row.object.sourceId, entry);
    }
    return entry;
  };

  return rows.map((row) => {
    const fact = facts.get(row.object.id) ?? emptyFacts();
    const config = configOf(row);
    const m365 = row.sourceKind === "m365";
    const override = m365 ? (config.overrides[row.object.externalId] ?? null) : null;
    return {
      id: row.object.id,
      sourceId: row.object.sourceId,
      sourceName: row.sourceName,
      sourceKind: row.sourceKind,
      kind: row.object.kind,
      origin: row.object.origin,
      status: row.object.status,
      statusReason: row.object.status === "orphaned" ? (row.object.statusReason ?? null) : null,
      loginQuestion:
        row.object.kind === "imap" &&
        loginQuestionState(row.object) !== null &&
        row.object.loginQuestionAt
          ? {
              askedAt: row.object.loginQuestionAt.toISOString(),
              failedSince: iso(row.object.loginFailedSince),
              runs: row.object.loginFailedRuns,
              dismissedAt: iso(row.object.loginQuestionDismissedAt),
              sourceWide: sourceWide.has(row.object.sourceId),
            }
          : null,
      inactiveState: inactiveState(row.object),
      inactiveSince: row.object.status === "orphaned" ? iso(row.object.inactiveSince) : null,
      statusConfirmedAt:
        row.object.status === "orphaned" ? iso(row.object.statusConfirmedAt) : null,
      statusConfirmedBy:
        row.object.status === "orphaned" ? (row.object.statusConfirmedBy ?? null) : null,
      lockHint:
        row.object.status === "orphaned" &&
        row.object.statusReason === "locked" &&
        row.object.userId !== null
          ? (lockHints.get(row.object.userId) ?? null)
          : null,
      externalId: row.object.externalId,
      displayName: row.object.displayName,
      userId: row.object.userId,
      email: row.email,
      upn: row.upn,
      sharedOrBlocked:
        m365 && row.object.kind === "mailbox" && row.entraObjectId !== null
          ? config.shared.has(row.entraObjectId)
          : false,
      override,
      notSelected: isNotSelected(
        row.sourceKind,
        modeForKind(row.object.kind, config),
        row.object.status,
        override,
      ),
      lastBackupAt: iso(fact.lastBackupAt),
      snapshotCount: fact.snapshotCount,
      legalHold: fact.legalHold,
      latestBackupJob: fact.latestJob
        ? {
            id: fact.latestJob.id,
            status: fact.latestJob.status,
            at: fact.latestJob.at.toISOString(),
            failure:
              fact.latestJob.status === "completed" ? null : failureDto(fact.latestJob.failure),
            serviceLimited: isServiceLimitedFailure(
              fact.latestJob.status,
              fact.latestJob.failure as { code?: string | null } | null,
            ),
            notBackedUp: notBackedUpReason(
              fact.latestJob.status,
              fact.latestJob.failure as { code?: string | null } | null,
            ),
          }
        : null,
      readiness: fact.readiness
        ? {
            rating: fact.readiness.rating,
            checkedAt: fact.readiness.checkedAt.toISOString(),
            empty: fact.readiness.empty,
          }
        : null,
      job: coverage.links.get(row.object.id) ?? null,
      withoutJob: row.object.status === "active" && coverage.withoutJob.has(row.object.id),
      coverage: coverageOf(
        eligible.get(row.object.id) ?? { id: row.object.id, eligible: false },
        coverage.links,
      ),
      warning: objectWarningDto(warnings.get(row.object.id)),
      credential:
        row.object.kind === "imap"
          ? {
              authMode: config.imapAuthMode,
              hasPassword: row.object.secretRef !== null,
              status: row.object.credentialStatus,
              checkedAt: iso(row.object.credentialCheckedAt),
              error: row.object.credentialError,
              errorReason: parseCredentialErrorReason(row.object.credentialError),
              failure: failureDto(row.object.credentialFailure),
            }
          : null,
      createdAt: row.object.createdAt.toISOString(),
      updatedAt: row.object.updatedAt.toISOString(),
    };
  });
}

/**
 * The sources among the rows' whose accounts fail to log in almost all at once (core
 * `isSourceWideLoginFailure`): at least two accounts with a refused-login streak and half of the
 * source's active accounts. Only sources of rows that carry a question are looked at.
 */
async function sourceWideLoginFailures(
  tx: Transaction,
  tenantId: string,
  rows: readonly ObjectRow[],
): Promise<Set<string>> {
  const sourceIds = [
    ...new Set(
      rows
        .filter((row) => row.object.kind === "imap" && loginQuestionState(row.object) !== null)
        .map((row) => row.object.sourceId),
    ),
  ];
  if (sourceIds.length === 0) {
    return new Set();
  }
  const totals = await tx
    .select({
      sourceId: protectedObjects.sourceId,
      active: count(),
      failing: sql<number>`count(*) filter (where ${protectedObjects.loginFailedRuns} > 0)`.mapWith(
        Number,
      ),
    })
    .from(protectedObjects)
    .where(
      and(
        eq(protectedObjects.tenantId, tenantId),
        inArray(protectedObjects.sourceId, sourceIds),
        eq(protectedObjects.status, "active"),
      ),
    )
    .groupBy(protectedObjects.sourceId);
  return new Set(
    totals
      .filter((total) => isSourceWideLoginFailure(total.failing, total.active))
      .map((total) => total.sourceId),
  );
}

/**
 * Why the owners of locked OneDrives are inactive, by user id: the reason of their mailbox when
 * that is orphaned as disabled or unlicensed (the directory stores no licences, the mailbox
 * probe knows). Microsoft locks the OneDrive of an unlicensed account, so that is the hint.
 */
async function ownerInactiveReasons(
  tx: Transaction,
  tenantId: string,
  rows: readonly ObjectRow[],
): Promise<Map<string, "account_disabled" | "no_license">> {
  const owners = [
    ...new Set(
      rows.flatMap((row) =>
        row.object.status === "orphaned" &&
        row.object.statusReason === "locked" &&
        row.object.userId !== null
          ? [row.object.userId]
          : [],
      ),
    ),
  ];
  const hints = new Map<string, "account_disabled" | "no_license">();
  if (owners.length === 0) {
    return hints;
  }
  const mailboxes = await tx
    .select({ userId: protectedObjects.userId, reason: protectedObjects.statusReason })
    .from(protectedObjects)
    .where(
      and(
        eq(protectedObjects.tenantId, tenantId),
        eq(protectedObjects.kind, "mailbox"),
        eq(protectedObjects.status, "orphaned"),
        inArray(protectedObjects.userId, owners),
        inArray(protectedObjects.statusReason, ["account_disabled", "no_license"]),
      ),
    );
  for (const mailbox of mailboxes) {
    if (
      mailbox.userId &&
      (mailbox.reason === "account_disabled" || mailbox.reason === "no_license")
    ) {
      hints.set(mailbox.userId, mailbox.reason);
    }
  }
  return hints;
}

/** The warning of an object as its row carries it; null without one. */
function objectWarningDto(fact: WarningFact | undefined): ObjectWarningDto | null {
  if (!fact?.latest) {
    return null;
  }
  const state = fact.evaluation.state;
  if (state !== "open" && state !== "acknowledged") {
    return null;
  }
  return {
    state,
    runId: fact.latest.runId,
    failedItems: fact.latest.failedItems,
    causes: causeCountsDto(fact.causeCounts),
    newCauses: [...fact.evaluation.newCauses],
    acknowledgement: acknowledgementDto(fact.ack, fact.evaluation.ackSuperseded),
  };
}

/** Filtered, searched, paged protected objects with their backup facts. */
export async function listObjects(
  db: Database,
  tenantId: string,
  query: ObjectsQuery,
  now: Date = new Date(),
): Promise<ObjectsPage> {
  return withTenantTx(db, tenantId, async (tx) => {
    const where = objectFilters(tenantId, query, await jobFilterIds(tx, tenantId, query.job));
    const [total] = await tx
      .select({ n: count() })
      .from(protectedObjects)
      // The same join as the rows below: imported mailboxes are listed by the Imports pages only.
      .innerJoin(
        sources,
        and(eq(protectedObjects.sourceId, sources.id), ne(sources.kind, "import")),
      )
      .leftJoin(users, eq(protectedObjects.userId, users.id))
      .where(where);
    const rows = await baseObjectQuery(tx)
      .where(where)
      .orderBy(...orderFor(query))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);
    return {
      items: await toObjectDtos(tx, tenantId, rows, now),
      total: total?.n ?? 0,
      page: query.page,
      pageSize: query.pageSize,
    };
  });
}

async function loadObjectRow(
  tx: Transaction,
  tenantId: string,
  objectId: string,
): Promise<ObjectRow> {
  const [row] = await baseObjectQuery(tx)
    .where(and(eq(protectedObjects.tenantId, tenantId), eq(protectedObjects.id, objectId)))
    .limit(1);
  if (!row) {
    throw new ProblemError(404, "Protected object not found");
  }
  return row;
}

/** What one applied decision did, for the caller to act on afterwards. */
interface ApplyProtectionOutcome {
  /** True when only a directory sync can settle the status (rules may need Graph). */
  readonly needsSync: boolean;
  /** True when this decision is what made the object `active` (it was not before). */
  readonly becameActive: boolean;
  /**
   * True when the object was an IMAP account confirmed as shut down (`login_refused`) and the
   * decision made it active again: its backup resumes at once, with the usual first-backup rule
   * not applying (it has snapshots), so the caller queues one itself.
   */
  readonly resumed: boolean;
}

/**
 * Apply one decision to one object, inside the caller's transaction. Callers
 * re-read the rows afterwards, so several decisions on one source are all
 * reflected in the answer.
 */
async function applyProtection(
  tx: Transaction,
  tenantId: string,
  row: ObjectRow,
  input: ProtectionOverrideInput,
  actor: Actor,
): Promise<ApplyProtectionOutcome> {
  const decision = decideOverride(
    input.action,
    row.object.status,
    row.sourceKind,
    row.object.statusReason,
  );
  if (row.sourceKind === "m365") {
    // The lock also makes a running sync re-plan (its commit sees a new version).
    const source = await loadSource(tx, tenantId, row.object.sourceId, { lock: true });
    await tx
      .update(sources)
      .set({ config: writeOverride(source.config, row.object.externalId, decision.override) })
      .where(eq(sources.id, source.id));
  }
  if (decision.status !== row.object.status) {
    await tx
      .update(protectedObjects)
      .set({
        status: decision.status,
        // Protection (re-)starts now: the readiness view's first-backup
        // grace period counts from here, not from when the row was created.
        ...(decision.status === "active" ? { activeSince: new Date() } : {}),
      })
      .where(eq(protectedObjects.id, row.object.id));
  }
  await audit(tx, {
    tenantId,
    actorUserId: actor.userId,
    actor: actor.label,
    action: DIRECTORY_AUDIT_ACTIONS.protectionChanged,
    target: row.object.id,
    targetType: row.object.kind,
    onBehalfOf: row.email,
    ip: actor.ip,
    details: {
      action: input.action,
      reason: input.reason ?? null,
      externalId: row.object.externalId,
      previousStatus: row.object.status,
      status: decision.status,
    },
  });
  return {
    needsSync: decision.needsSync,
    becameActive: decision.status === "active" && row.object.status !== "active",
    resumed:
      decision.status === "active" &&
      row.object.status === "orphaned" &&
      row.object.statusReason === "login_refused",
  };
}

/** The current rows of the given objects, as the caller's transaction sees them. */
async function reloadObjects(
  tx: Transaction,
  tenantId: string,
  objectIds: readonly string[],
): Promise<ProtectedObjectDto[]> {
  if (objectIds.length === 0) {
    return [];
  }
  const rows = await baseObjectQuery(tx)
    .where(
      and(eq(protectedObjects.tenantId, tenantId), inArray(protectedObjects.id, [...objectIds])),
    )
    .orderBy(asc(protectedObjects.kind), asc(protectedObjects.externalId));
  return toObjectDtos(tx, tenantId, rows);
}

/** Queue one sync per source that needs one, reporting the first outcome. */
async function syncSources(
  db: Database,
  tenantId: string,
  sourceIds: ReadonlySet<string>,
): Promise<SyncQueueResult | null> {
  let first: SyncQueueResult | null = null;
  for (const sourceId of sourceIds) {
    const source = await withTenantTx(db, tenantId, (tx) => loadSource(tx, tenantId, sourceId));
    const result = await queueSyncAfterChange(db, tenantId, source);
    first ??= result;
  }
  return first;
}

/** Include, exclude or reset one protected object. */
export async function setObjectProtection(
  db: Database,
  tenantId: string,
  objectId: string,
  input: ProtectionOverrideInput,
  actor: Actor,
): Promise<ProtectionResult> {
  const result = await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadObjectRow(tx, tenantId, objectId);
    const limit = await mailboxLimitGuard(tx, tenantId);
    const outcome = await applyProtection(tx, tenantId, row, input, actor);
    await limit.check();
    const [object] = await reloadObjects(tx, tenantId, [objectId]);
    if (!object) {
      throw new ProblemError(404, "Protected object not found");
    }
    return { object, ...outcome, sourceId: row.object.sourceId };
  });
  const sync = result.needsSync
    ? await syncSources(db, tenantId, new Set([result.sourceId]))
    : null;
  if (result.becameActive) {
    await enqueueFirstBackups(db, tenantId, [objectId]);
    if (result.resumed) {
      await enqueueLoginProbes(db, tenantId, [objectId]);
    }
  }
  return { object: result.object, sync };
}

/** Audit detail keeps at most this many ids; the count above always tells the full story. */
const MAX_AUDITED_BULK_IDS = 200;

/** The object ids a bulk decision applies to: given outright, or matched by a filter. */
async function resolveBulkObjectIds(
  tx: Transaction,
  tenantId: string,
  sourceId: string,
  input: BulkProtectionInput,
): Promise<string[]> {
  if (input.objectIds) {
    return [...new Set(input.objectIds)];
  }
  const filter = { ...(input.filter ?? {}), sourceId };
  const where = objectFilters(tenantId, filter, await jobFilterIds(tx, tenantId, filter.job));
  const [total] = await tx
    .select({ n: count() })
    .from(protectedObjects)
    .innerJoin(sources, eq(protectedObjects.sourceId, sources.id))
    .leftJoin(users, eq(protectedObjects.userId, users.id))
    .where(where);
  const matched = total?.n ?? 0;
  if (matched > MAX_BULK_OBJECTS) {
    throw new ProblemError(409, "Too many objects match", {
      type: "urn:restow:problem:bulk-selection-too-large",
      detail: `The filter matches ${matched} objects; narrow it to ${MAX_BULK_OBJECTS} or fewer, or apply the change in smaller batches.`,
      extensions: { matched, max: MAX_BULK_OBJECTS },
    });
  }
  const rows = await tx
    .select({ id: protectedObjects.id })
    .from(protectedObjects)
    .innerJoin(sources, eq(protectedObjects.sourceId, sources.id))
    .leftJoin(users, eq(protectedObjects.userId, users.id))
    .where(where);
  return rows.map((row) => row.id);
}

/**
 * Include, exclude or reset every object an admin selected on one source, in
 * one request: the bulk contract behind `POST
 * /sources/:sourceId/protection/bulk`. Objects are given outright (checked
 * boxes) or matched by the same filter the objects list uses ("select all N
 * matching"); either way this reuses {@link applyProtection}, the per-object
 * logic, so a bulk change behaves exactly like the same decisions made one at
 * a time. Ids outside this source are silently dropped rather than failing
 * the whole batch.
 */
export async function bulkSetProtection(
  db: Database,
  tenantId: string,
  sourceId: string,
  input: BulkProtectionInput,
  actor: Actor,
): Promise<BulkProtectionResult> {
  const result = await withTenantTx(db, tenantId, async (tx) => {
    const source = await loadSource(tx, tenantId, sourceId);
    if (input.action === "reset" && source.kind === "imap") {
      // IMAP accounts have no rules to fall back to (see `decideOverride`):
      // "reset" would silently re-protect an account an admin deliberately
      // excluded. The per-object menu already hides this action for IMAP.
      throw new ProblemError(409, "IMAP accounts have no rules to reset to", {
        detail:
          "IMAP accounts are not covered by protection rules; use include or exclude instead.",
      });
    }
    const ids = await resolveBulkObjectIds(tx, tenantId, sourceId, input);
    if (ids.length === 0) {
      return {
        matched: 0,
        updated: 0,
        needsSync: false,
        sourceId,
        becameActiveIds: [],
        resumedIds: [],
      };
    }
    const rows = await baseObjectQuery(tx).where(
      and(
        eq(protectedObjects.tenantId, tenantId),
        eq(protectedObjects.sourceId, sourceId),
        inArray(protectedObjects.id, ids),
      ),
    );
    let needsSync = false;
    const becameActiveIds: string[] = [];
    const resumedIds: string[] = [];
    const limit = await mailboxLimitGuard(tx, tenantId);
    for (const row of rows) {
      const outcome = await applyProtection(
        tx,
        tenantId,
        row,
        { action: input.action, reason: input.reason },
        actor,
      );
      if (outcome.needsSync) {
        needsSync = true;
      }
      if (outcome.becameActive) {
        becameActiveIds.push(row.object.id);
      }
      if (outcome.resumed) {
        resumedIds.push(row.object.id);
      }
    }
    await limit.check();
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.bulkProtectionChanged,
      target: sourceId,
      targetType: "source",
      ip: actor.ip,
      details: {
        action: input.action,
        reason: input.reason ?? null,
        selection: input.objectIds ? "ids" : "filter",
        matched: ids.length,
        updated: rows.length,
        objectIds: rows.map((row) => row.object.id).slice(0, MAX_AUDITED_BULK_IDS),
        truncated: rows.length > MAX_AUDITED_BULK_IDS,
      },
    });
    return {
      matched: ids.length,
      updated: rows.length,
      needsSync,
      sourceId,
      becameActiveIds,
      resumedIds,
    };
  });
  const sync = result.needsSync
    ? await syncSources(db, tenantId, new Set([result.sourceId]))
    : null;
  if (result.becameActiveIds.length > 0) {
    await enqueueFirstBackups(db, tenantId, result.becameActiveIds);
  }
  await enqueueLoginProbes(db, tenantId, result.resumedIds);
  return {
    sourceId: result.sourceId,
    action: input.action,
    matched: result.matched,
    updated: result.updated,
    sync,
  };
}

export interface ConfirmInactiveResult {
  /** Objects confirmed by this request. */
  confirmed: number;
  /** Named or matched, but not waiting for a confirmation (confirmed before, active again). */
  skipped: number;
  objects: ProtectedObjectDto[];
}

/**
 * Confirm "Yes, intended" for objects Restow stopped backing up (status `orphaned`, with or
 * without a reason): they turn from amber "please confirm" to grey "intentionally no longer
 * backed up, confirmed by <who> on <date>" and stop keeping the tenant from green. Only
 * unconfirmed orphans change; one audit entry names them. The confirmation lasts until the
 * object becomes active again, which drops it (migration 0069 trigger).
 */
async function confirmInactiveIds(
  tx: Transaction,
  tenantId: string,
  ids: readonly string[],
  actor: Actor,
): Promise<string[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await tx
    .update(protectedObjects)
    .set({ statusConfirmedAt: sql`now()`, statusConfirmedBy: actor.label, updatedAt: sql`now()` })
    .where(
      and(
        eq(protectedObjects.tenantId, tenantId),
        inArray(protectedObjects.id, [...ids]),
        eq(protectedObjects.status, "orphaned"),
        isNull(protectedObjects.statusConfirmedAt),
      ),
    )
    .returning({ id: protectedObjects.id });
  return rows.map((row) => row.id);
}

/** An IMAP account the answer "Yes, shut down" just turned `login_refused`. */
interface LoginShutDown {
  readonly id: string;
  readonly failedSince: Date | null;
  readonly runs: number;
}

/**
 * The answer "Yes, shut down" to the login question: ONE statement turns each active IMAP account
 * that still has an open (or dismissed) question into `orphaned` with the reason `login_refused`,
 * confirmed by the admin at once (migration 0070: the check `protected_objects_login_refused_ck`
 * keeps every other writer from setting that reason, the trigger keeps the confirmation and plans
 * the first probe a week out). A login that worked meanwhile (the worker reset
 * `login_question_at`) or an account excluded meanwhile makes the row skipped. No follow-up
 * backup is queued: the first probe is due at `login_probe_due_at`.
 */
async function confirmLoginQuestionIds(
  tx: Transaction,
  tenantId: string,
  ids: readonly string[],
  actor: Actor,
): Promise<LoginShutDown[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = await tx
    .update(protectedObjects)
    .set({
      status: "orphaned",
      statusReason: "login_refused",
      statusConfirmedAt: sql`now()`,
      statusConfirmedBy: actor.label,
      loginQuestionAt: null,
      loginQuestionDismissedAt: null,
      loginProbeDueAt: sql`now() + interval '7 days'`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(protectedObjects.tenantId, tenantId),
        inArray(protectedObjects.id, [...ids]),
        eq(protectedObjects.kind, "imap"),
        eq(protectedObjects.status, "active"),
        isNotNull(protectedObjects.loginQuestionAt),
      ),
    )
    .returning({
      id: protectedObjects.id,
      failedSince: protectedObjects.loginFailedSince,
      runs: protectedObjects.loginFailedRuns,
    });
  return rows;
}

/**
 * Confirm one object that is no longer backed up (POST /objects/:id/inactive/confirm). An
 * `active` IMAP account with a login question is accepted too, open or dismissed: "Yes, shut
 * down" is what turns it `orphaned` (see {@link confirmLoginQuestionIds}).
 */
export async function confirmInactiveObject(
  db: Database,
  tenantId: string,
  objectId: string,
  input: ConfirmInactiveInput,
  actor: Actor,
): Promise<ConfirmInactiveResult> {
  return withTenantTx(db, tenantId, async (tx) => {
    const row = await loadObjectRow(tx, tenantId, objectId);
    if (row.object.status === "active" && row.object.kind === "imap") {
      if (!row.object.loginQuestionAt) {
        throw new ProblemError(409, "The login works", {
          type: "urn:restow:problem:login-not-refused",
          detail:
            "Only an IMAP account whose login keeps being refused and that has an open question can be confirmed as shut down.",
          extensions: { status: row.object.status },
        });
      }
      const shutDown = await confirmLoginQuestionIds(tx, tenantId, [objectId], actor);
      if (shutDown.length > 0) {
        await audit(tx, {
          tenantId,
          actorUserId: actor.userId,
          actor: actor.label,
          action: DIRECTORY_AUDIT_ACTIONS.inactiveConfirmed,
          target: objectId,
          targetType: row.object.kind,
          onBehalfOf: row.email,
          ip: actor.ip,
          details: {
            externalId: row.object.externalId,
            reason: "login_refused",
            via: "login_question",
            failedSince: iso(row.object.loginFailedSince),
            runs: row.object.loginFailedRuns,
            note: input.note ?? null,
          },
        });
      }
      return {
        confirmed: shutDown.length,
        skipped: 1 - shutDown.length,
        objects: await reloadObjects(tx, tenantId, [objectId]),
      };
    }
    if (row.object.status !== "orphaned") {
      throw new ProblemError(409, "The object is backed up", {
        type: "urn:restow:problem:object-not-inactive",
        detail: "Only an object that is no longer backed up can be confirmed as intended.",
        extensions: { status: row.object.status },
      });
    }
    const confirmed = await confirmInactiveIds(tx, tenantId, [objectId], actor);
    if (confirmed.length > 0) {
      await audit(tx, {
        tenantId,
        actorUserId: actor.userId,
        actor: actor.label,
        action: DIRECTORY_AUDIT_ACTIONS.inactiveConfirmed,
        target: objectId,
        targetType: row.object.kind,
        onBehalfOf: row.email,
        ip: actor.ip,
        details: {
          externalId: row.object.externalId,
          reason: row.object.statusReason ?? "removed",
          inactiveSince: iso(row.object.inactiveSince),
          note: input.note ?? null,
        },
      });
    }
    return {
      confirmed: confirmed.length,
      skipped: 1 - confirmed.length,
      objects: await reloadObjects(tx, tenantId, [objectId]),
    };
  });
}

/** The answer "No, fix the login" (POST /objects/:id/login-question/dismiss). */
export async function dismissLoginQuestion(
  db: Database,
  tenantId: string,
  objectId: string,
  input: DismissLoginQuestionInput,
  actor: Actor,
): Promise<ProtectedObjectDto> {
  return withTenantTx(db, tenantId, async (tx) => {
    const row = await loadObjectRow(tx, tenantId, objectId);
    const open =
      row.object.kind === "imap" &&
      row.object.status === "active" &&
      loginQuestionState(row.object) === "open";
    if (!open) {
      throw new ProblemError(409, "No open question", {
        type: "urn:restow:problem:no-login-question",
        detail: "This IMAP account has no open question about its refused login.",
        extensions: { status: row.object.status },
      });
    }
    // The read took no lock: the worker (a login worked), an admin's "Yes" or an exclude may have
    // closed the question meanwhile. The guard keeps `protected_objects_login_question_ck` intact
    // and turns that race into the same 409 instead of a 500.
    const dismissed = await tx
      .update(protectedObjects)
      .set({ loginQuestionDismissedAt: sql`now()`, updatedAt: sql`now()` })
      .where(
        and(
          eq(protectedObjects.tenantId, tenantId),
          eq(protectedObjects.id, objectId),
          eq(protectedObjects.kind, "imap"),
          eq(protectedObjects.status, "active"),
          isNotNull(protectedObjects.loginQuestionAt),
          isNull(protectedObjects.loginQuestionDismissedAt),
        ),
      )
      .returning({ id: protectedObjects.id });
    if (dismissed.length === 0) {
      throw new ProblemError(409, "No open question", {
        type: "urn:restow:problem:no-login-question",
        detail: "This IMAP account has no open question about its refused login.",
        extensions: { status: row.object.status },
      });
    }
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.loginDismissed,
      target: objectId,
      targetType: row.object.kind,
      onBehalfOf: row.email,
      ip: actor.ip,
      details: {
        externalId: row.object.externalId,
        failedSince: iso(row.object.loginFailedSince),
        runs: row.object.loginFailedRuns,
        note: input.note ?? null,
      },
    });
    const [object] = await reloadObjects(tx, tenantId, [objectId]);
    if (!object) {
      throw new ProblemError(404, "Protected object not found");
    }
    return object;
  });
}

/**
 * Confirm several objects at once (POST /objects/inactive/confirm): checked rows of the list, or
 * every unconfirmed inactive object its filter matches, tenant-wide (`filter.sourceId` narrows).
 */
export async function bulkConfirmInactive(
  db: Database,
  tenantId: string,
  input: BulkConfirmInactiveInput,
  actor: Actor,
): Promise<ConfirmInactiveResult> {
  return withTenantTx(db, tenantId, async (tx) => {
    let ids: string[];
    if (input.objectIds) {
      ids = [...new Set(input.objectIds)];
    } else {
      // Whatever the list shows, only the objects that wait for an answer are confirmed: the
      // login questions when the list shows them, the unconfirmed inactive objects otherwise.
      const filter = {
        ...(input.filter ?? {}),
        status:
          input.filter?.status === "login_question"
            ? ("login_question" as const)
            : ("to_confirm" as const),
      };
      const where = objectFilters(tenantId, filter, await jobFilterIds(tx, tenantId, filter.job));
      const rows = await tx
        .select({ id: protectedObjects.id })
        .from(protectedObjects)
        .innerJoin(sources, eq(protectedObjects.sourceId, sources.id))
        .leftJoin(users, eq(protectedObjects.userId, users.id))
        .where(where)
        .limit(MAX_BULK_OBJECTS + 1);
      if (rows.length > MAX_BULK_OBJECTS) {
        throw new ProblemError(409, "Too many objects match", {
          type: "urn:restow:problem:bulk-selection-too-large",
          detail: `The filter matches more than ${MAX_BULK_OBJECTS} objects; narrow it, or confirm them in smaller batches.`,
          extensions: { max: MAX_BULK_OBJECTS },
        });
      }
      ids = rows.map((row) => row.id);
    }
    // Explicit ids may mix both kinds: Microsoft 365 objects that wait for a confirmation and
    // IMAP accounts with a login question. Each statement takes what it applies to.
    const shutDown = await confirmLoginQuestionIds(tx, tenantId, ids, actor);
    const confirmedInactive = await confirmInactiveIds(
      tx,
      tenantId,
      ids.filter((id) => !shutDown.some((entry) => entry.id === id)),
      actor,
    );
    const confirmed = [...confirmedInactive, ...shutDown.map((entry) => entry.id)];
    if (confirmed.length > 0) {
      await audit(tx, {
        tenantId,
        actorUserId: actor.userId,
        actor: actor.label,
        action: DIRECTORY_AUDIT_ACTIONS.inactiveBulkConfirmed,
        target: tenantId,
        targetType: "tenant",
        ip: actor.ip,
        details: {
          selection: input.objectIds ? "ids" : "filter",
          matched: ids.length,
          confirmed: confirmed.length,
          objectIds: confirmed.slice(0, MAX_AUDITED_BULK_IDS),
          truncated: confirmed.length > MAX_AUDITED_BULK_IDS,
          note: input.note ?? null,
          // The IMAP accounts among them, shut down by the answer to the login question. The
          // arrays belong to `loginRefusedObjectIds`, not to `objectIds`. `reason` and `via`
          // describe the whole entry, so they appear only when every confirmed object was one.
          ...(shutDown.length > 0
            ? {
                ...(confirmedInactive.length === 0
                  ? { reason: "login_refused", via: "login_question" }
                  : {}),
                loginRefused: shutDown.length,
                loginRefusedObjectIds: shutDown
                  .slice(0, MAX_AUDITED_BULK_IDS)
                  .map((entry) => entry.id),
                loginRefusedFailedSince: shutDown
                  .slice(0, MAX_AUDITED_BULK_IDS)
                  .map((entry) => iso(entry.failedSince)),
                loginRefusedRuns: shutDown
                  .slice(0, MAX_AUDITED_BULK_IDS)
                  .map((entry) => entry.runs),
              }
            : {}),
        },
      });
    }
    return {
      confirmed: confirmed.length,
      skipped: ids.length - confirmed.length,
      objects: await reloadObjects(tx, tenantId, confirmed),
    };
  });
}

/**
 * Include, exclude or reset every protected object of a directory user: the
 * on-/offboarding contract behind `POST /api/v1/users/:id/protection`.
 */
export async function setUserProtection(
  db: Database,
  tenantId: string,
  userId: string,
  input: ProtectionOverrideInput,
  actor: Actor,
): Promise<UserProtectionResult> {
  const result = await withTenantTx(db, tenantId, async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenantId), eq(users.id, userId)))
      .limit(1);
    if (!user) {
      throw new ProblemError(404, "User not found");
    }
    const rows = await baseObjectQuery(tx).where(
      and(eq(protectedObjects.tenantId, tenantId), eq(protectedObjects.userId, userId)),
    );
    const needSync = new Set<string>();
    const becameActiveIds: string[] = [];
    const resumedIds: string[] = [];
    const limit = await mailboxLimitGuard(tx, tenantId);
    for (const row of rows) {
      const outcome = await applyProtection(tx, tenantId, row, input, actor);
      if (outcome.needsSync) {
        needSync.add(row.object.sourceId);
      }
      if (outcome.becameActive) {
        becameActiveIds.push(row.object.id);
      }
      if (outcome.resumed) {
        resumedIds.push(row.object.id);
      }
    }
    await limit.check();
    const objects = await reloadObjects(
      tx,
      tenantId,
      rows.map((row) => row.object.id),
    );
    return { objects, needSync, becameActiveIds, resumedIds };
  });
  const sync = result.needSync.size > 0 ? await syncSources(db, tenantId, result.needSync) : null;
  if (result.becameActiveIds.length > 0) {
    await enqueueFirstBackups(db, tenantId, result.becameActiveIds);
  }
  await enqueueLoginProbes(db, tenantId, result.resumedIds);
  return {
    userId,
    action: input.action,
    objects: result.objects,
    sync,
  };
}

/**
 * Remove an IMAP account from the list. Only accounts without backups or
 * holds: the snapshot index and legal holds hang off the object, and deleting
 * it would silently drop them. Such accounts are excluded instead.
 */
export async function deleteAccount(
  db: Database,
  tenantId: string,
  objectId: string,
  actor: Actor,
): Promise<void> {
  await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadObjectRow(tx, tenantId, objectId);
    if (row.object.origin !== "manual") {
      throw new ProblemError(409, "Managed by the directory", {
        type: "urn:restow:problem:directory-managed",
        detail: "This object comes from the directory sync. Exclude it instead of removing it.",
      });
    }
    const [snapshotRow] = await tx
      .select({ n: count() })
      .from(snapshots)
      .where(and(eq(snapshots.tenantId, tenantId), eq(snapshots.protectedObjectId, objectId)));
    const [holdRow] = await tx
      .select({ n: count() })
      .from(legalHolds)
      .where(and(eq(legalHolds.tenantId, tenantId), eq(legalHolds.protectedObjectId, objectId)));
    if ((snapshotRow?.n ?? 0) > 0 || (holdRow?.n ?? 0) > 0) {
      throw new ProblemError(409, "Account has backups", {
        type: "urn:restow:problem:account-has-backups",
        detail:
          "Backups or legal holds exist for this account. Exclude it instead; retention removes the backups when they expire.",
      });
    }
    await tx.delete(protectedObjects).where(eq(protectedObjects.id, objectId));
    if (row.object.secretRef) {
      // The object row is gone; its sealed per-mailbox password (docs/IMAP.md)
      // has no `secret_ref` pointing at it any more (ON DELETE SET NULL runs
      // the other way, on the secret), so it would otherwise sit in `secrets`
      // forever as an unreferenced, still-decryptable credential.
      await deleteSecret(tx, { id: row.object.secretRef, tenantId });
    }
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.accountDeleted,
      target: objectId,
      targetType: row.object.kind,
      ip: actor.ip,
      details: { externalId: row.object.externalId, sourceId: row.object.sourceId },
    });
  });
}

// ---------------------------------------------------------------------------
// IMAP accounts (manual list, CSV import)
// ---------------------------------------------------------------------------

/** Add entered accounts (a manual list); see {@link storeAccounts}. */
export async function importAccounts(
  db: Database,
  tenantId: string,
  sourceId: string,
  rows: readonly AccountRow[],
  actor: Actor,
  options: { dryRun: boolean },
): Promise<ImportOutcome> {
  const { accounts, issues } = normalizeAccounts(rows);
  return storeAccounts(db, tenantId, sourceId, { accounts, issues }, actor, options);
}

/**
 * Add validated IMAP accounts to a source: one `users` row per address and
 * one `imap` protected object per login. Logins compare case-insensitively;
 * a login already listed keeps its status and history, only name and address
 * are refreshed. `dryRun` reports without writing.
 */
async function storeAccounts(
  db: Database,
  tenantId: string,
  sourceId: string,
  input: { accounts: readonly ImapAccountInput[]; issues: readonly AccountIssue[] },
  actor: Actor,
  options: { dryRun: boolean },
): Promise<ImportOutcome> {
  const { accounts } = input;
  const newlyActiveIds: string[] = [];
  const loginProbeIds: string[] = [];
  const result = await withTenantTx(db, tenantId, async (tx) => {
    const source = await loadSource(tx, tenantId, sourceId);
    requireImap(source);
    // Only per_mailbox mailboxes ever have a password of their own
    // (docs/IMAP.md); a shared or master_user source authenticates every
    // mailbox with the source's own stored credential, so a password
    // column or field there is accepted but never sealed.
    const sealsPasswords = (source.config.imapAuthMode ?? "shared") === "per_mailbox";
    const known = new Map<string, { id: string; secretRef: string | null }>();
    for (let i = 0; i < accounts.length; i += 500) {
      const logins = accounts.slice(i, i + 500).map((account) => account.login.toLowerCase());
      const existing = await tx
        .select({
          id: protectedObjects.id,
          externalId: protectedObjects.externalId,
          secretRef: protectedObjects.secretRef,
        })
        .from(protectedObjects)
        .where(
          and(
            eq(protectedObjects.tenantId, tenantId),
            eq(protectedObjects.sourceId, sourceId),
            inArray(sql`lower(${protectedObjects.externalId})`, logins),
          ),
        );
      for (const row of existing) {
        known.set(row.externalId.toLowerCase(), { id: row.id, secretRef: row.secretRef });
      }
    }
    const listed = accounts.map((account) => ({
      ...account,
      state: (known.has(account.login.toLowerCase()) ? "existing" : "new") as AccountState,
    }));
    const outcome: ImportOutcome = {
      created: listed.filter((account) => account.state === "new").length,
      existing: listed.filter((account) => account.state === "existing").length,
      // Never the password itself, only whether it was actually sealed onto
      // the row (never true outside per_mailbox mode, see `sealsPasswords`).
      accounts: listed.map(({ password, ...rest }) => ({
        ...rest,
        hasPassword: sealsPasswords && password !== undefined,
      })),
      issues: [...input.issues],
      dryRun: options.dryRun,
    };
    if (options.dryRun || listed.length === 0) {
      return outcome;
    }

    const limit = await mailboxLimitGuard(tx, tenantId);
    for (const account of listed) {
      const [user] = await tx
        .insert(users)
        .values({ tenantId, email: account.email, displayName: account.displayName })
        .onConflictDoUpdate({
          target: [users.tenantId, users.email],
          set: { displayName: sql`coalesce(${account.displayName}, ${users.displayName})` },
        })
        .returning({ id: users.id });
      const existingRow = known.get(account.login.toLowerCase());
      const displayName = account.displayName ?? account.email;
      let objectId = existingRow?.id;
      let currentSecretRef = existingRow?.secretRef ?? null;
      if (objectId) {
        await tx
          .update(protectedObjects)
          .set({ userId: user?.id ?? null, displayName })
          .where(eq(protectedObjects.id, objectId));
      } else {
        const [inserted] = await tx
          .insert(protectedObjects)
          .values({
            tenantId,
            sourceId,
            userId: user?.id ?? null,
            kind: "imap",
            origin: "manual",
            status: "active",
            externalId: account.login,
            displayName,
            activeSince: new Date(),
          })
          .returning({ id: protectedObjects.id });
        if (inserted) {
          objectId = inserted.id;
          // Newly added: always `active` (IMAP accounts have no rules to fall
          // back to), so it is always its first backup - unless this is a
          // per_mailbox row with no password yet. Queuing that one now would
          // only produce a first job certain to fail with "no password set"
          // (and a job.failed webhook/ticket for every such mailbox before
          // the admin could reach it); `setObjectCredential` queues it once a
          // password actually exists.
          if (!(sealsPasswords && !account.password)) {
            newlyActiveIds.push(inserted.id);
          }
        }
      }
      // A row's own password (per_mailbox auth mode; docs/IMAP.md), sealed the
      // same way a source's own password is. A shared or master_user source
      // never seals one, whatever the row carries (see `sealsPasswords`).
      if (sealsPasswords && account.password && objectId) {
        if (currentSecretRef) {
          await replaceSecret(tx, { id: currentSecretRef, tenantId }, account.password);
        } else {
          const secret = await storeSecret(tx, {
            tenantId,
            kind: "imap_password",
            plaintext: account.password,
          });
          currentSecretRef = secret.id;
        }
        await tx
          .update(protectedObjects)
          .set({
            secretRef: currentSecretRef,
            credentialStatus: "untested",
            credentialCheckedAt: null,
            credentialError: null,
            credentialFailure: null,
          })
          .where(eq(protectedObjects.id, objectId));
        if (existingRow) {
          // A new password for a listed account starts a new login streak and lets a shut-down
          // account resume at once (docs/IMAP.md).
          loginProbeIds.push(...(await resetLoginState(tx, tenantId, { objectIds: [objectId] })));
        }
      }
    }
    await limit.check();
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.accountsImported,
      target: sourceId,
      targetType: "source",
      ip: actor.ip,
      details: {
        created: outcome.created,
        existing: outcome.existing,
        skipped: outcome.issues.length,
      },
    });
    return outcome;
  });
  if (newlyActiveIds.length > 0) {
    await enqueueFirstBackups(db, tenantId, newlyActiveIds);
  }
  await enqueueLoginProbes(db, tenantId, loginProbeIds);
  return result;
}

/** Parse a CSV and import it, or only preview it with `dryRun`. */
export async function importAccountsCsv(
  db: Database,
  tenantId: string,
  sourceId: string,
  csv: string,
  actor: Actor,
  options: { dryRun: boolean },
): Promise<CsvImportOutcome> {
  const preview = parseImapAccountsCsv(csv);
  const outcome = await storeAccounts(db, tenantId, sourceId, preview, actor, options);
  return { ...outcome, hasHeader: preview.hasHeader, delimiter: preview.delimiter };
}

// ---------------------------------------------------------------------------
// Per-mailbox credentials (imapAuthMode "per_mailbox" and "master_user", docs/IMAP.md)
// ---------------------------------------------------------------------------

function requireImapObject(row: ObjectRow): void {
  if (row.object.kind !== "imap") {
    throw new ProblemError(409, "Not an IMAP account", {
      detail: "Only IMAP accounts have a login that can be set or tested.",
    });
  }
}

/** The source's IMAP auth mode, default `"shared"` when absent (docs/IMAP.md). */
function imapAuthModeOf(row: ObjectRow): ImapAuthMode {
  const config = row.sourceConfig as { imapAuthMode?: ImapAuthMode } | null | undefined;
  return config?.imapAuthMode ?? "shared";
}

/**
 * Only a `per_mailbox` account has a password of its own to set: on `shared`
 * or `master_user`, every mailbox authenticates with the source's own stored
 * credential, and nothing ever reads an object's `secret_ref` there (the CSV
 * import applies the same rule and never seals a password outside
 * `per_mailbox` either). Sealing one anyway would store a secret that sits
 * unused and unaudited by anyone who could later change the source back.
 */
function requirePerMailboxObject(row: ObjectRow): void {
  requireImapObject(row);
  if (imapAuthModeOf(row) !== "per_mailbox") {
    throw new ProblemError(409, "Source has no per-mailbox credentials", {
      type: "urn:restow:problem:imap-not-per-mailbox",
      detail:
        "This account's source authenticates every mailbox with its own stored credential; it has no password of its own to set.",
    });
  }
}

function credentialConfigProblem(detail: string): ProblemError {
  return new ProblemError(409, "IMAP source not ready to test", {
    type: "urn:restow:problem:imap-credential-not-configured",
    detail,
  });
}

/**
 * The login a backup, restore or "test login" would use for this object,
 * mirroring the worker's `imapAccountFor` (apps/worker/src/handlers/backup.ts)
 * without depending on worker code: the API and the worker each resolve it
 * against the same `sources`/`protected_objects` columns, by `imapAuthMode`.
 */
async function resolveImapProbeInput(
  tx: Transaction,
  tenantId: string,
  row: ObjectRow,
): Promise<{ probe: ImapProbeInput; allowPrivateNetworks: boolean }> {
  const source = await loadSource(tx, tenantId, row.object.sourceId);
  if (source.kind !== "imap" || !source.host || !source.port || !source.security) {
    throw credentialConfigProblem("The source has no IMAP server configured yet.");
  }
  // Mirrors testSource and the worker's imapAccountFor: the installation-wide
  // flag counts the same as a per-source approval, so "test login" resolves
  // an internal host exactly like a backup or restore would (docs/IMAP.md).
  const allowPrivateNetworks = storedHostMayBePrivate(
    source.config,
    processConfig.imapAllowPrivateNetworks,
  );
  const server = { host: source.host, port: source.port, security: source.security };
  const mode = source.config.imapAuthMode ?? "shared";

  if (mode === "per_mailbox") {
    if (!row.object.secretRef) {
      throw credentialConfigProblem("This mailbox has no password yet; set one before testing.");
    }
    const password = await readSecret(tx, { id: row.object.secretRef, tenantId });
    if (!password) {
      throw credentialConfigProblem("The stored password could not be read.");
    }
    return {
      probe: { ...server, username: row.object.externalId, password },
      allowPrivateNetworks,
    };
  }

  if (mode === "master_user") {
    if (!source.secretRef) {
      throw credentialConfigProblem("The source has no master credential stored.");
    }
    const masterUser = source.config.masterUser;
    if (!masterUser?.username) {
      throw credentialConfigProblem("The source has no master user configured.");
    }
    const password = await readSecret(tx, { id: source.secretRef, tenantId });
    if (!password) {
      throw credentialConfigProblem("The stored master password could not be read.");
    }
    if (masterUser.style === "sasl_authzid") {
      return {
        probe: {
          ...server,
          username: masterUser.username,
          authzid: row.object.externalId,
          password,
        },
        allowPrivateNetworks,
      };
    }
    const separator = masterUser.separator ?? "*";
    return {
      probe: {
        ...server,
        username: `${masterUser.username}${separator}${row.object.externalId}`,
        password,
      },
      allowPrivateNetworks,
    };
  }

  // shared (default)
  if (!source.secretRef) {
    throw credentialConfigProblem("The source has no stored credential.");
  }
  const password = await readSecret(tx, { id: source.secretRef, tenantId });
  if (!password) {
    throw credentialConfigProblem("The stored password could not be read.");
  }
  return { probe: { ...server, username: row.object.externalId, password }, allowPrivateNetworks };
}

/**
 * `credentialErrorMessage`'s reason, read back out of the stored string: the
 * schema has no separate column for it this iteration, only the composed
 * text (`protected_objects.credential_error`), so the reason travels as the
 * known, stable prefix this same function writes. The DTO exposes it
 * separately (`credential.errorReason`) so the UI can show a translated
 * reason instead of this raw, always-English text (docs/IMAP.md).
 */
function parseCredentialErrorReason(error: string | null): ImapProbeFailure | null {
  const reason = error ? /^IMAP (\w+)/.exec(error)?.[1] : null;
  return reason && (PROBE_FAILURE_REASONS as readonly string[]).includes(reason)
    ? (reason as ImapProbeFailure)
    : null;
}

const PROBE_FAILURE_REASONS: readonly ImapProbeFailure[] = [
  "blocked_address",
  "auth",
  "timeout",
  "tls",
  "starttls_unavailable",
  "dns",
  "refused",
  "unknown",
];

/** A short, non-secret description of a failed probe, for `credential_error`. */
function credentialErrorMessage(probe: ImapProbeResult): string | null {
  if (probe.ok) {
    return null;
  }
  return `IMAP ${probe.reason}${probe.code ? ` (${probe.code})` : ""}: ${probe.message}`;
}

/**
 * Set or replace one IMAP account's own password (`imapAuthMode:
 * "per_mailbox"`): sealed the same way a source's own password is, resets the
 * credential check to `untested`. Rejected with 409 for `shared` or
 * `master_user` sources, which have no password of their own to set (same
 * rule the CSV import applies: {@link requirePerMailboxObject}).
 */
export async function setObjectCredential(
  db: Database,
  tenantId: string,
  objectId: string,
  input: ObjectCredentialInput,
  actor: Actor,
): Promise<ProtectedObjectDto> {
  let loginProbeIds: string[] = [];
  const object = await withTenantTx(db, tenantId, async (tx) => {
    const row = await loadObjectRow(tx, tenantId, objectId);
    requirePerMailboxObject(row);
    if (row.object.secretRef) {
      await replaceSecret(tx, { id: row.object.secretRef, tenantId }, input.password);
    } else {
      const secret = await storeSecret(tx, {
        tenantId,
        kind: "imap_password",
        plaintext: input.password,
      });
      await tx
        .update(protectedObjects)
        .set({ secretRef: secret.id })
        .where(and(eq(protectedObjects.tenantId, tenantId), eq(protectedObjects.id, objectId)));
    }
    await tx
      .update(protectedObjects)
      .set({
        credentialStatus: "untested",
        credentialCheckedAt: null,
        credentialError: null,
        credentialFailure: null,
      })
      .where(and(eq(protectedObjects.tenantId, tenantId), eq(protectedObjects.id, objectId)));
    // A new password starts a new login streak (an open question goes away) and lets a
    // shut-down account resume at once instead of at the next weekly probe.
    loginProbeIds = await resetLoginState(tx, tenantId, { objectIds: [objectId] });
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.credentialSet,
      target: objectId,
      targetType: "imap",
      ip: actor.ip,
      // The value itself never appears here or anywhere else.
      details: { externalId: row.object.externalId, sourceId: row.object.sourceId },
    });
    const [reloaded] = await reloadObjects(tx, tenantId, [objectId]);
    if (!reloaded) {
      throw new ProblemError(404, "Protected object not found");
    }
    return reloaded;
  });
  // Import skips a per_mailbox mailbox's first backup until it has a password
  // (see storeAccounts); once one is set here, that first backup is due. A
  // no-op for an object that already has a snapshot or is mid-run.
  await enqueueFirstBackups(db, tenantId, [objectId]);
  await enqueueLoginProbes(db, tenantId, loginProbeIds);
  return object;
}

/** Result of a "test login": whether it worked, and the object as it now stands. */
export interface CredentialTestResult {
  object: ProtectedObjectDto;
  probe: ImapProbeResult;
}

/**
 * Try the login this object would use for a backup or restore right now
 * (docs/IMAP.md), without writing anything but the result: `credential_status`,
 * `credential_checked_at` and, on failure, `credential_error` (never the
 * password). tenant_admin only, same as every other directory write.
 *
 * Resolving the login and probing it run outside any transaction: the probe
 * is external I/O bounded by its own timeout (imap.ts), and holding a pooled
 * connection and an open transaction for that long starves the pool the same
 * way `testSource` deliberately avoids (apps/features/sources/service.ts).
 * The result is written in a second, short transaction.
 */
export async function testObjectCredential(
  db: Database,
  tenantId: string,
  objectId: string,
  actor: Actor,
): Promise<CredentialTestResult> {
  const row = await withTenantTx(db, tenantId, async (tx) => {
    const loaded = await loadObjectRow(tx, tenantId, objectId);
    requireImapObject(loaded);
    return loaded;
  });
  const { probe: probeInput, allowPrivateNetworks } = await withTenantTx(db, tenantId, (tx) =>
    resolveImapProbeInput(tx, tenantId, row),
  );
  const probe = await probeImapConnection(probeInput, { allowPrivateNetworks });

  let restored = false;
  const tested = await withTenantTx(db, tenantId, async (tx) => {
    await tx
      .update(protectedObjects)
      .set({
        credentialStatus: probe.ok ? "ok" : "failed",
        credentialCheckedAt: new Date(probe.checkedAt),
        credentialError: credentialErrorMessage(probe),
        credentialFailure: causeToRecord(
          causeOfImapProbe(probe, { host: probeInput.host, port: probeInput.port }),
          new Date(probe.checkedAt),
        ),
      })
      .where(and(eq(protectedObjects.tenantId, tenantId), eq(protectedObjects.id, objectId)));
    await audit(tx, {
      tenantId,
      actorUserId: actor.userId,
      actor: actor.label,
      action: DIRECTORY_AUDIT_ACTIONS.credentialTested,
      target: objectId,
      targetType: "imap",
      ip: actor.ip,
      details: {
        externalId: row.object.externalId,
        sourceId: row.object.sourceId,
        ok: probe.ok,
        reason: probe.ok ? null : probe.reason,
      },
    });
    // A login that works ends a streak of refused logins and its question; for an account an
    // admin confirmed as shut down it is the answer to the weekly probe, by hand. A failed test
    // is not a run: it counts for nothing.
    if (probe.ok) {
      restored = (await markLoginWorked(tx, tenantId, objectId)).restored;
      if (restored) {
        await audit(tx, {
          tenantId,
          actorUserId: actor.userId,
          actor: actor.label,
          action: DIRECTORY_AUDIT_ACTIONS.loginRestored,
          target: objectId,
          targetType: "imap",
          ip: actor.ip,
          details: {
            externalId: row.object.externalId,
            sourceId: row.object.sourceId,
            via: "test_login",
          },
        });
      }
    }
    const [object] = await reloadObjects(tx, tenantId, [objectId]);
    if (!object) {
      throw new ProblemError(404, "Protected object not found");
    }
    return { object, probe };
  });
  if (restored) {
    // Back from the shut-down state: back it up now.
    await enqueueLoginProbes(db, tenantId, [objectId]);
  }
  return tested;
}
