import { JOB_PAUSE_MODES, type JobPauseMode, type JobPausePhase } from "@restow/db";
import { z } from "zod";
import { MAX_PENDING_LICENSE_KEY_LENGTH } from "../../lib/pending-license-key.js";
import {
  type Blocker,
  type DumpInfo,
  LEAD_TIME_PRESETS,
  type MaintenanceStatus,
  type Run,
  type SelfUpdateView,
} from "../../updater/protocol.js";
import type { FleetStatus } from "./fleet.js";

/**
 * Request and response documents of the Updates feature
 * (docs/ARCHITECTURE.md, Updates):
 *
 *   GET    /api/v1/updates                       the Updates tab: settings, check, releases, updater
 *   PATCH  /api/v1/updates/settings              enable the check, source, channel, access token
 *   POST   /api/v1/updates/check                 "Check now"
 *   POST   /api/v1/updates/maintenance           announce an update (version + lead time)
 *   DELETE /api/v1/updates/maintenance           cancel it (until it starts)
 *   POST   /api/v1/updates/maintenance/dismiss   clear a finished run from the tab
 *   POST   /api/v1/updates/maintenance/start-now  stop waiting for running jobs, announce now
 *   GET    /api/v1/updates/jobs                  what runs and waits right now (the install dialog)
 *   POST   /api/v1/updates/fleet/update-now      nodes and agents behind the server update now
 *   GET    /api/v1/maintenance                   the maintenance state, for every signed-in user
 *
 * The access token is write-only: it is accepted by the PATCH and never appears in
 * any response, log line or audit entry (only `tokenSet`).
 */

export const UPDATE_CHANNELS = ["stable", "beta"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** Longest source URL and token the settings accept. */
export const MAX_SOURCE_URL_LENGTH = 300;
export const MAX_TOKEN_LENGTH = 500;

export const updateSettingsInputSchema = z
  .object({
    /** Turn the scheduled check and "Check now" on or off. */
    enabled: z.boolean().optional(),
    channel: z.enum(UPDATE_CHANNELS).optional(),
    /** A repository URL (GitHub, Forgejo or Gitea); null goes back to the default source. */
    sourceUrl: z.string().trim().max(MAX_SOURCE_URL_LENGTH).nullable().optional(),
    /** An access token for a private repository: a string sets or replaces it, null removes it. */
    token: z.string().trim().min(1).max(MAX_TOKEN_LENGTH).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: "Nothing to change.",
  });
export type UpdateSettingsInput = z.infer<typeof updateSettingsInputSchema>;

export const scheduleUpdateInputSchema = z
  .object({
    /** The release to install: one of `releases[].version` of the last check. */
    version: z.string().trim().min(1).max(64),
    /** Seconds until the update starts; one of `leadTimes`. */
    leadSeconds: z
      .number()
      .int()
      .refine((value) => (LEAD_TIME_PRESETS as readonly number[]).includes(value), {
        message: "Choose one of the offered lead times.",
      }),
    /**
     * What happens to running jobs (#46): `wait` until they finish, `drain` (worker jobs
     * checkpoint and stop at once, runs on agents are waited for), or `interrupt` (no
     * wait). New starts are paused in every case from now until the update is over.
     * Omitted: `interrupt`, as before.
     */
    jobs: z.enum(JOB_PAUSE_MODES).optional(),
    /**
     * An exact moment instead of "lead time from now" (0.4.2): the date and the time in the
     * installation's time zone (`timeZone` of the view) at which the update starts; the lead
     * time counts down before it. Omitted: confirmed now.
     */
    at: z
      .object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        time: z.string().regex(/^\d{2}:\d{2}$/),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ScheduleUpdateInput = z.infer<typeof scheduleUpdateInputSchema>;

/** POST /edition/switch: move a Community installation to the full build of its version. */
/** Installation > Database: the directory on the host the database moves to (database.ts). */
export const databaseDirectoryInputSchema = z
  .object({
    targetDir: z.string().trim().min(1).max(200),
  })
  .strict();
export type DatabaseDirectoryInput = z.infer<typeof databaseDirectoryInputSchema>;

export const switchBuildInputSchema = z
  .object({
    /** Seconds until the switch starts; one of `leadTimes`. */
    leadSeconds: z
      .number()
      .int()
      .refine((value) => (LEAD_TIME_PRESETS as readonly number[]).includes(value), {
        message: "Choose one of the offered lead times.",
      }),
  })
  .strict();
export type SwitchBuildInput = z.infer<typeof switchBuildInputSchema>;

/**
 * PUT /edition/license-key: a key kept for the full build (Community installations).
 * Opaque text: the core neither parses nor verifies it (lib/pending-license-key.ts).
 */
export const pendingLicenseKeyInputSchema = z
  .object({ key: z.string().trim().min(1).max(MAX_PENDING_LICENSE_KEY_LENGTH) })
  .strict();
export type PendingLicenseKeyInput = z.infer<typeof pendingLicenseKeyInputSchema>;

/** The build this installation runs, for Installation, Edition. */
export interface EditionView {
  /** `community`: the Apache-2.0 core only; `full`: with the Business and Service Provider modules. */
  build: "full" | "community";
  /** A license key entered on the Community build waits for the full build. */
  pendingLicenseKey: boolean;
  /**
   * The images of the full build at the running version (Community only; null when the
   * version is unknown): the two `.env` lines of a switch by hand.
   */
  fullImages: { app: string; web: string } | null;
}

/** Why a check found nothing: machine-readable, translated by the client. */
export const CHECK_ERROR_CODES = [
  "rate_limited",
  "unauthorized",
  "not_found",
  "forbidden",
  "server_error",
  "network",
  "timeout",
  "invalid_response",
  "no_release",
  "redirect",
] as const;
export type CheckErrorCode = (typeof CHECK_ERROR_CODES)[number];

export interface CheckError {
  code: CheckErrorCode;
  /** The HTTP status when the server answered. */
  status: number | null;
  /** When a rate limit is lifted, if the server said. */
  retryAt: string | null;
  /** A short technical hint (never a header, a URL with credentials or the token). */
  detail: string | null;
}

export interface ReleaseView {
  /** `1.2.3` or `1.2.3-rc.1` (no `v`). */
  version: string;
  /** The tag as published (`v1.2.3`). */
  tag: string;
  name: string | null;
  publishedAt: string | null;
  /** The release page (release notes). */
  url: string | null;
  /** Marked as pre-release or carries a semantic-version pre-release tag. */
  prerelease: boolean;
  /** Release notes as Markdown source, cut at 20,000 characters. Render sanitized. */
  notes: string | null;
  notesTruncated: boolean;
  /** Image digests the release published (`sha256:...`), when it did. */
  digests: { app?: string; web?: string; lab?: string; store?: string };
  /** The release date its images carry (the `released:` line of its notes); null without one. */
  releasedAt: string | null;
  /**
   * Whether the installed licence key covers this release (docs/LICENSING.md, "Updates");
   * null when nothing restricts updates (no Business or Service Provider key).
   */
  covered: boolean | null;
}

/** The update terms of the installed licence key, when they restrict which releases install. */
export interface UpdateCoverageView {
  /** The last day of the update period (`YYYY-MM-DD`); null for a key without one. */
  coveredUntil: string | null;
  /** The series a key without update period covers (`"1"`: 1.x and every 0.x). */
  series: string | null;
  /** The newest offered release the key covers, if any. */
  latestCovered: string | null;
}

export type SourceProvider = "github" | "forgejo" | "feed";
export type SourceOrigin = "default" | "settings" | "environment";

export interface SourceView {
  origin: SourceOrigin;
  /** The repository URL, or the feed URL for a feed-only environment override. */
  url: string;
  provider: SourceProvider;
  /** `owner/repo` when the source is a repository. */
  repository: string | null;
  isDefault: boolean;
  /** The project's alpha repository: unsigned test builds, installed as images like releases. */
  isAlpha: boolean;
}

export type UpdaterAvailability = "unavailable" | "ready" | "blocked" | "busy" | "demo";

export interface UpdaterView {
  /**
   * Whether the updater verifies the release signature of what it installs; false when the
   * operator switched that off (the tab warns); null when no updater answers.
   */
  signatureChecks: boolean | null;
  /**
   * unavailable  no updater answers (not started: show the manual steps)
   * ready        an update can be announced
   * blocked      it answers but cannot update (see `blockers`)
   * busy         an update is announced or running
   * demo         the demo installation is read-only
   */
  state: UpdaterAvailability;
  blockers: Blocker[];
  /**
   * The updater answers but speaks a protocol this version does not understand
   * (it was not restarted after an update): `state` is `unavailable` and the tab
   * says to recreate the updater (`docker compose --profile updater up -d updater`).
   */
  incompatible: boolean;
  /**
   * Version of the running updater; differs from `running` when the updater did not
   * (yet) move itself to the release it installed (see `selfUpdate`).
   */
  version: string | null;
  /**
   * The updater's own update: whether it is on and how the last one went. null when no
   * updater answers, or one that predates it (0.2.0), which never updates itself.
   */
  selfUpdate: SelfUpdateView | null;
  /**
   * The application image of the running version and build, by tag (for example
   * `ghcr.io/restow-backup/restow-community:0.2.1`): the updater runs this same image
   * (`ROLE=updater`), there is no image of its own. null when the version is unknown.
   */
  applicationImage: string | null;
  runner: "cli" | "helper" | null;
  dumps: DumpInfo[];
  checkedAt: string | null;
}

/** What the browser sees while a maintenance is announced or running (any signed-in user). */
export type MaintenanceView = MaintenanceStatus & {
  /** The version the api answering this request runs; a change means the update took effect. */
  runningVersion: string | null;
  /** New job starts are paused for an update (#46); null when they are not. */
  jobPause: MaintenanceJobPause | null;
  /** An update planned for a chosen time (0.4.2), not handed to the updater yet; else null. */
  planned?: { version: string; startsAt: string } | null;
};

/** An update planned for a chosen time, as administrators see it (0.4.2). */
export interface PlannedUpdateView {
  version: string;
  /** When the update starts; the countdown begins `leadSeconds` before. */
  startsAt: string;
  leadSeconds: number;
  jobs: JobPauseMode;
  /** The date and time as chosen, in `timeZone`. */
  at: { date: string; time: string };
  timeZone: string;
  requestedBy: string;
  plannedAt: string;
}

/** The pause of new job starts as every signed-in user sees it. */
export interface MaintenanceJobPause {
  /** `draining`: the update waits for running jobs; `announced`: it is announced or runs. */
  phase: JobPausePhase;
  version: string;
  /** The wait ends here at the latest (the update is then announced anyway). */
  deadlineAt: string;
}

export interface ActivityCountView {
  running: number;
  queued: number;
}

/** What runs and waits right now, in every tenant (GET /updates/jobs). */
export interface JobActivityView {
  /** Jobs of Microsoft 365, IMAP, the mail archive, imports, exports and restores. */
  mail: ActivityCountView;
  /** Runs of the agents on servers and clients. */
  machines: ActivityCountView;
  /** Backups of Proxmox VE guests. */
  pve: ActivityCountView;
  fileShares: ActivityCountView;
  running: number;
  queued: number;
  checkedAt: string;
}

/** The pause of new job starts for an update, for administrators (#46). */
export interface JobPauseView {
  mode: JobPauseMode;
  phase: JobPausePhase;
  version: string;
  leadSeconds: number;
  since: string;
  /**
   * `draining` ends here at the latest: the update is then announced anyway; `fleet` ends here at
   * the latest: the pause lifts although some nodes or agents did not update.
   */
  deadlineAt: string;
  announcedAt: string | null;
  /** The pause lifts itself here in any case. */
  expiresAt: string;
  /** Who confirmed the update. */
  requestedBy: string;
  /** While the update waits: what still runs and waits. */
  activity: JobActivityView | null;
}

/** The current or last run as an administrator sees it (`requestedBy.ip` removed). */
export type RunView = Omit<Run, "requestedBy"> & {
  requestedBy: { userId: string | null; label: string };
};

export interface UpdatesView {
  running: string | null;
  demo: boolean;
  settings: {
    /** The stored switch of the update check. */
    enabled: boolean;
    channel: UpdateChannel;
    /** The stored repository URL; null means the default source. */
    sourceUrl: string | null;
    /** An access token is stored (its value is never returned). */
    tokenSet: boolean;
  };
  /** `RESTOW_UPDATE_CHECK_URL` when set and valid: it wins over the stored source and switch. */
  environmentOverride: { url: string } | null;
  source: SourceView;
  /** `image` pulls the release image, `source` builds it from the repository; derived from the source. */
  mode: "image" | "source";
  /**
   * Whether the updater would install from this source: always for `image` mode;
   * for `source` mode only when the operator named the repository in
   * RESTOW_UPDATER_SOURCE_HOSTS. null when no updater answers (or the demo).
   */
  sourceAllowed: boolean | null;
  check: {
    /** The check runs (the stored switch is on, or the environment override is set). */
    enabled: boolean;
    state: "disabled" | "pending" | "ok" | "failed";
    checkedAt: string | null;
    nextCheckAt: string | null;
    /** Why the last check failed; the last good result stays visible next to it. */
    error: CheckError | null;
  };
  /** Newest release of the channel, when the check ran. */
  latest: ReleaseView | null;
  updateAvailable: boolean | null;
  /** Releases newer than the running version in this channel, newest first (at most 10). */
  releases: ReleaseView[];
  /** null when every release may be installed (no Business or Service Provider key). */
  coverage: UpdateCoverageView | null;
  updater: UpdaterView;
  leadTimes: readonly number[];
  maintenance: MaintenanceView;
  /** The current or last update run; null when there never was one. */
  run: RunView | null;
  /** The build and what a switch to the full build needs. */
  edition: EditionView;
  /** New job starts paused for an update (#46): waiting for running jobs, or announced. */
  jobPause: JobPauseView | null;
  /**
   * The Proxmox VE nodes and endpoint agents against the release they update to (0.4.2): during
   * the pause's `fleet` phase, and after it for the ones that did not update. null in the demo
   * or when it cannot be read.
   */
  fleet: FleetStatus | null;
  /** An update planned for a chosen time (0.4.2); null when none is. */
  planned: PlannedUpdateView | null;
  /** The installation's time zone: chosen times are read in it. */
  timeZone: string;
}
