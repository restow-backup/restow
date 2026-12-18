/**
 * The vocabulary of failure explanations.
 *
 * An operator who sees a failed job, a failed item, a broken source or a red
 * verification needs three answers: what happened, why, and what to do. The
 * worker classifies every error it stores into a {@link FailureCause}: a
 * stable machine code plus a few scalar parameters, so the UI (and mails,
 * webhooks, integrations) can explain it in the operator's language without
 * parsing English error text. The raw, redacted detail stays available for a
 * support case (`technical`).
 *
 * Adding a code means: add it to {@link FAILURE_CODES}, give it an entry in
 * the catalog (./catalog.ts) and texts in both languages
 * (packages/i18n/resources/{en,de}/failures.json); a test fails until all
 * three exist.
 */

/** Where a failure comes from; groups the catalog and picks the right hint. */
export type FailureCategory =
  | "microsoft"
  | "imap"
  | "network"
  | "storage"
  | "crypto"
  | "verify"
  | "config"
  | "endpoint"
  | "share"
  | "system";

export const FAILURE_CODES = [
  // Microsoft 365 (Entra token endpoint and Microsoft Graph)
  "graph.consent_missing",
  "graph.app_credentials_invalid",
  "graph.tenant_not_found",
  "graph.token_rejected",
  "graph.permission_missing",
  "graph.access_denied",
  "graph.mailbox_not_licensed",
  "graph.user_not_found",
  // The mailbox's account is disabled or has no Exchange Online licence (failures/limits.ts).
  "graph.mailbox_inactive",
  // The OneDrive or site is locked (HTTP 423 resourceLocked; Microsoft locks the OneDrive of an
  // unlicensed account): not a failed backup either (failures/limits.ts).
  "graph.object_locked",
  "graph.onedrive_unavailable",
  "graph.site_unavailable",
  "graph.group_unavailable",
  "graph.throttled",
  "graph.service_unavailable",
  // A request that creates something got no answer that says whether it was carried out
  // (504, 503 without Retry-After, timeout); it was not sent again (graph/errors.ts).
  "graph.outcome_unknown",
  // The mailbox has an online archive (In-Place Archive) the backup does not reach
  // (backup/exchange/online-archive.ts). A warning on every run of that mailbox.
  "graph.online_archive_not_covered",
  // Graph did not answer whether a mailbox has an online archive: never plain green.
  "graph.online_archive_unknown",
  // Events of a group calendar with attachments: Graph does not hand those to the app
  // (backup/exchange/calendar.ts). One warning per run and group.
  "graph.group_event_attachments_not_covered",
  // Posts of group conversations whose attachments Graph refused to the app
  // (backup/groups/conversations.ts). One warning per run and group.
  "graph.group_post_attachments_refused",
  // Posts whose attachments (items, files without bytes) could not be read: read again next run.
  "graph.group_post_attachments_unreadable",
  // A group calendar read through calendarView (Graph refused the plain listing): events
  // outside the window are kept as last backed up (backup/exchange/calendar.ts).
  "graph.group_calendar_windowed",
  // A changed message whose content Graph did not let the backup check: kept as stored,
  // checked again next run (backup/exchange/mail.ts).
  "graph.mail_content_unchecked",
  // A message whose MIME Graph refused with server errors for several runs, stored as JSON
  // for now and asked again on later runs (backup/exchange/mail.ts).
  "graph.mail_stored_without_mime",
  "graph.item_not_found",
  "graph.item_too_large",
  "graph.item_unreadable",
  "graph.item_incomplete",
  "graph.delta_expired",
  "graph.quota_exceeded",
  "graph.request_rejected",
  // Archive capture by Graph change notifications (docs/MICROSOFT.md "Change notifications")
  "graph.subscription_failed",
  "graph.notification_url_unavailable",
  // IMAP
  "imap.auth_failed",
  "imap.oauth_failed",
  "imap.credential_missing",
  "imap.starttls_unavailable",
  "imap.address_blocked",
  "imap.config_invalid",
  "imap.command_failed",
  "imap.mailbox_full",
  "imap.server_limit",
  "imap.connection_lost",
  "imap.message_missing",
  // A Gmail account whose All Mail is hidden from IMAP: backed up folder by folder, so every
  // message once per label (backup/imap/gmail.ts). A warning; nothing is missing.
  "imap.gmail_all_mail_hidden",
  // Archive capture over IMAP (0.4.4): why an account is polled instead of watched with IDLE.
  // Informational: the account is still captured, only with the delay of the poll.
  "imap.idle_unsupported",
  "imap.idle_disabled",
  "imap.idle_budget",
  // Network (any remote host: Microsoft, an IMAP server, ...)
  "network.dns",
  "network.unreachable",
  "network.timeout",
  "network.tls",
  // Storage targets
  "storage.path_missing",
  "storage.not_writable",
  "storage.full",
  // The size and space guard held the run (#99): far larger than usual, or the target too full.
  "storage.run_held",
  "storage.access_denied",
  "storage.credentials_invalid",
  "storage.bucket_missing",
  "storage.wrong_region",
  "storage.unreachable",
  "storage.timeout",
  "storage.tls",
  "storage.rate_limited",
  "storage.integrity",
  "storage.error",
  // Encryption
  "crypto.key_missing",
  "crypto.key_invalid",
  // Verification and readiness
  "verify.hash_mismatch",
  "verify.chunk_missing",
  "verify.pack_unreadable",
  "verify.storage_corrupt",
  "verify.storage_unreadable",
  "verify.storage_unreadable_persistent",
  "verify.restore_test_failed",
  "verify.manifest_unreadable",
  "verify.manifest_missing",
  "verify.no_snapshot",
  "verify.snapshot_outdated",
  "verify.snapshot_stale",
  "verify.backup_incomplete",
  "verify.backup_incomplete_persistent",
  "verify.snapshot_empty",
  "verify.snapshot_empty_source",
  "verify.backup_missing_source_content",
  "verify.nothing_to_verify",
  "verify.restore_test_unconfirmed",
  "verify.incomplete",
  "verify.check_incomplete",
  // Configuration the operator has to fix first
  "config.source_not_connected",
  "config.source_disabled",
  "config.object_excluded",
  "config.object_orphaned",
  "config.object_inactive",
  "config.app_not_configured",
  "config.invalid",
  // Servers and clients backed up by the agent (docs/AGENT.md)
  "endpoint.no_paths",
  "endpoint.pre_hook_failed",
  "endpoint.post_hook_failed",
  "endpoint.hooks_not_allowed",
  "endpoint.snapshot_failed",
  "endpoint.snapshot_unavailable",
  "endpoint.layout_capture_failed",
  // Bare metal (docs/BAREMETAL.md 12.1, 12.3): stage 1 or the boot probe found a problem of the
  // backup; sent as `job.failed` with the red report.
  "endpoint.baremetal_check_failed",
  "endpoint.boot_probe_failed",
  "endpoint.source_unreadable",
  "endpoint.source_is_mount_point",
  "endpoint.timeout",
  "endpoint.target_not_empty",
  "endpoint.invalid_task",
  "endpoint.hash_mismatch",
  "endpoint.file_missing",
  "endpoint.file_not_regular",
  "endpoint.read_error",
  "endpoint.restic_failed",
  "endpoint.repository_locked",
  "endpoint.repository_missing",
  "endpoint.repository_password",
  "endpoint.repository_refused",
  "endpoint.repository_damaged",
  "endpoint.network",
  "endpoint.agent_stopped",
  "endpoint.interrupted",
  "endpoint.silent",
  "endpoint.backup_overdue",
  // The native SQL Server backup of Windows machines (W2a, docs/BAREMETAL-WINDOWS.md 5.1)
  "endpoint.sql_instance_unreachable",
  "endpoint.sql_login_missing",
  "endpoint.sql_permission_missing",
  "endpoint.sql_powershell_constrained",
  "endpoint.sql_strict_encryption",
  "endpoint.sql_fci_unsupported",
  "endpoint.sql_mode_unsupported",
  "endpoint.sql_staging_unusable",
  "endpoint.sql_staging_too_small",
  "endpoint.sql_database_unavailable",
  "endpoint.sql_backup_failed",
  "endpoint.sql_snapshot_failed",
  "endpoint.sql_script_failed",
  "endpoint.sql_restore_name_taken",
  "endpoint.sql_restore_no_space",
  "endpoint.sql_restore_failed",
  "endpoint.sql_backup_mismatch",
  "endpoint.sql_verify_no_space",
  "endpoint.sql_verify_timeout",
  "endpoint.sql_verify_system_db",
  // File shares, SMB and NFS (docs/FILESHARES.md section 11)
  "share.auth_failed",
  "share.unreachable",
  "share.not_found",
  "share.version_mismatch",
  "share.permission_denied",
  "share.client_missing",
  "share.mount_failed",
  "share.address_blocked",
  "share.wrong_filesystem",
  "share.empty_source",
  "share.include_missing",
  "share.locked_files",
  "share.read_errors",
  "share.files_dropped",
  "share.acl_partial",
  "share.offline_skipped",
  "share.restore_not_allowed",
  "share.copy_no_verified_point",
  "share.copy_unsafe_target",
  "share.copy_empty_source",
  "share.restore_partial",
  "share.repository_locked",
  "share.repository_damaged",
  "share.repository_unavailable",
  "share.repository_repair_running",
  "share.quota_exceeded",
  "share.out_of_memory",
  "share.timeout",
  "share.mounter_unavailable",
  "share.runner_failed",
  "share.runner_lost",
  "share.runner_stalled",
  // Mail export (docs/IMPORT.md)
  "export.quota_exceeded",
  // The platform itself
  "database.unavailable",
  "database.error",
  "directory.conflict",
  "job.interrupted",
  // Held in restore mode: the job is from before a restored database dump (docs/STORAGE.md).
  "job.restore_mode_hold",
  // The queue dropped the job before any worker took it (its retention ran out, apps/worker reconcile.ts).
  "job.dropped",
  "unknown",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

export function isFailureCode(value: unknown): value is FailureCode {
  return typeof value === "string" && (FAILURE_CODES as readonly string[]).includes(value);
}

/** Which subsystem a failing call belongs to, when the caller knows. */
export type FailureRole = "microsoft" | "imap" | "storage" | "database";

/**
 * Scalars an explanation text or a step may interpolate: the permission that
 * is missing, the host that is unreachable, the seconds Microsoft asked to
 * wait. Never secrets, never message bodies.
 */
export type FailureParams = Record<string, string | number | boolean | null>;

/**
 * What a support case needs (all redacted): HTTP status, Graph error code,
 * request and client-request id, server time, the endpoint (no query string),
 * the IMAP response text. Rendered as a plain key/value list.
 */
export type FailureTechnical = Record<string, string | number>;

/** A classified error. */
export interface FailureCause {
  code: FailureCode;
  /** Retrying by itself may help; the job is retried automatically while budget remains. */
  transient: boolean;
  params: FailureParams;
  technical: FailureTechnical;
}

/** Automatic retry state of a job whose run failed but is queued again. */
export interface FailureRetry {
  /** The attempt that just failed (1 = first run). */
  attempt: number;
  /** Attempts the queue allows in total. */
  limit: number;
  /** When the next attempt starts at the earliest-to-latest estimate; null when unknown. */
  nextAttemptAt: string | null;
}

/** What is stored next to `jobs.error_message` and `item_failures.reason` (jsonb). */
export interface FailureRecord extends FailureCause {
  /** Format version; readers ignore what they do not understand. */
  v: 1;
  /** ISO 8601 time the error happened. */
  occurredAt: string;
  /** The step the job was in (engine phase such as "download"), when known. */
  step: string | null;
  retry: FailureRetry | null;
}

export const FAILURE_RECORD_VERSION = 1;

/** Pages an operator can be sent to; the UI maps them to routes. */
export type FailureTarget =
  | "settings_microsoft"
  | "sources"
  | "source"
  | "directory"
  | "storage"
  | "verify"
  | "jobs"
  /** The file share the failure concerns (its page), else the file share list. */
  | "file_share"
  /** The file share runners of the installation (Installation > Default repository & network shares). */
  | "file_share_runners"
  /** The backups the size and space guard held (#99): the page where they are decided. */
  | "held_backups";

/** One thing to do, with an optional place in the UI to do it. */
export interface FailureStep {
  /** Key under `failures:steps.<id>` in the translations. */
  id: FailureStepId;
  target: FailureTarget | null;
}

export const FAILURE_STEP_IDS = [
  "regrant_consent",
  "verify_permissions",
  "grant_permission",
  "check_app_credentials",
  "configure_app",
  "check_tenant_id",
  "check_server_clock",
  "assign_license",
  "enable_account",
  "exclude_object",
  "include_object",
  "assign_onedrive_license",
  "unlock_object",
  "sync_directory",
  "check_access_policy",
  "wait_automatic",
  "wait_throttled",
  "check_service_health",
  "open_item_at_source",
  "contact_microsoft_support",
  "item_stays_failed",
  "free_target_space",
  "check_app_password",
  "enable_imap_access",
  "show_gmail_all_mail_in_imap",
  "check_archive_policy",
  "store_group_attachments_in_files",
  "reauthorize_oauth",
  "set_object_password",
  "check_host_reachable",
  "check_dns",
  "check_tls_certificate",
  "check_imap_security",
  "approve_private_network",
  "check_server_limits",
  "check_source_settings",
  "enable_source",
  "reconnect_source",
  "check_storage_path",
  "free_storage_space",
  "check_storage_credentials",
  "check_storage_permissions",
  "check_bucket",
  "check_storage_endpoint",
  "check_storage_health",
  "check_master_key",
  "restore_key_backup",
  "run_backup_again",
  "run_health_check",
  "restore_from_copy",
  "check_test_target",
  "check_endpoint_paths",
  "check_endpoint_source",
  "mount_endpoint_volume",
  "check_endpoint_hooks",
  "allow_endpoint_hooks",
  "check_endpoint_snapshot",
  "check_endpoint_snapshot_service",
  "check_endpoint_layout_tools",
  "read_baremetal_report",
  "run_boot_probe_again",
  "check_endpoint_agent",
  "check_endpoint_file_access",
  "choose_empty_restore_folder",
  "wait_endpoint_retry",
  "create_sql_login",
  "grant_sql_permissions",
  "start_sql_instance",
  "allow_sql_powershell",
  "check_sql_encryption",
  "check_sql_staging",
  "free_sql_staging",
  "check_sql_database",
  "choose_sql_restore_name",
  "free_sql_restore_space",
  "wait_for_exports_to_expire",
  "export_less_mail",
  "raise_export_limit",
  "check_database",
  "worker_resources",
  "start_again_if_needed",
  "check_workers_take_queue",
  "check_share_account",
  "check_share_server",
  "check_share_path",
  "choose_share_version",
  "grant_share_read",
  "install_share_client",
  "check_share_content",
  "back_up_empty_share_once",
  "allow_share_restore",
  "check_copy_target",
  "wait_share_restore_check",
  "raise_share_budget",
  // The size and space guard held a backup (#99).
  "decide_held_backup",
  "exclude_large_folder",
  "raise_runner_memory",
  "raise_run_hours",
  "start_mounter",
  "read_technical_details",
  "set_public_https_url",
] as const;

export type FailureStepId = (typeof FAILURE_STEP_IDS)[number];
