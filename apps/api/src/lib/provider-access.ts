import { extensionProviderRouteRule } from "../extensions.js";

/**
 * What a provider admin may do (pure functions, no I/O).
 *
 * Every provider admin (better-auth `user.role = "admin"`, middleware/rbac.ts)
 * holds one of four roles from the provider team (packages/db
 * schema/provider-team.ts) and a tenant scope: every tenant, or a chosen few.
 * A provider admin without a team row is an owner with every tenant, which is
 * what every installation had before the team existed.
 *
 * The rules are per API route, in one table ({@link PROVIDER_ROUTE_RULES}) for
 * the core's routes plus the rules each extension contributes for its own
 * (extensions.ts `providerRouteRules`), checked by the session middlewares
 * (middleware/session.ts) for every request a provider admin makes, against
 * the route that actually answers it.
 * A route missing from the table is refused to everyone but an owner (fail
 * closed), and app.provider-access.test.ts fails for every registered route
 * that has no rule, so a new route cannot slip through unclassified.
 *
 * The tenant scope is checked where a request enters a tenant
 * (`resolveTenantAccess`) and, for the provider-wide routes, here: a member
 * limited to some tenants may not use a route that reads or changes every
 * tenant at once, unless its rule names how the route narrows itself to the
 * member's tenants.
 */

export const PROVIDER_ROLES = ["owner", "administrator", "technician", "read_only"] as const;
export type ProviderRole = (typeof PROVIDER_ROLES)[number];

const RANK: Record<ProviderRole, number> = {
  read_only: 1,
  technician: 2,
  administrator: 3,
  owner: 4,
};

/** True when `role` grants at least what `minimum` requires. */
export function providerRoleSatisfies(role: ProviderRole, minimum: ProviderRole): boolean {
  return RANK[role] >= RANK[minimum];
}

export interface ProviderAccess {
  role: ProviderRole;
  /** Every tenant, including those created later. */
  allTenants: boolean;
  /** The tenants a member limited to some may reach; ignored when `allTenants`. */
  tenantIds: ReadonlySet<string>;
}

/** A provider admin without a team row (the setup wizard's first admin, older installations). */
export const OWNER_ACCESS: ProviderAccess = {
  role: "owner",
  allTenants: true,
  tenantIds: new Set(),
};

/** Whether the member may reach `tenantId` at all. */
export function providerMayEnterTenant(access: ProviderAccess, tenantId: string): boolean {
  return access.allTenants || access.tenantIds.has(tenantId);
}

/**
 * How a route relates to tenants, for a member limited to some of them:
 *
 *   tenant      the request enters one tenant through the tenant context
 *               (requireTenant / resolveTenantAccess), which checks the scope
 *   provider    reads or changes every tenant, or the installation itself:
 *               only for members with every tenant
 *   list        lists tenants and narrows the list to the member's own
 *               (the handler applies {@link providerMayEnterTenant})
 *   param       names one tenant in a path parameter (`param` names it)
 *   none        concerns no tenant (the member's own identity)
 */
export type RouteScope =
  | { kind: "tenant" }
  | { kind: "provider" }
  | { kind: "list" }
  | { kind: "param"; param: string }
  | { kind: "none" };

export interface ProviderRouteRule {
  /** The least role that may use the route. */
  min: ProviderRole;
  scope: RouteScope;
}

const TENANT: RouteScope = { kind: "tenant" };
const PROVIDER: RouteScope = { kind: "provider" };
const LIST: RouteScope = { kind: "list" };
const NONE: RouteScope = { kind: "none" };
const byParam = (param: string): RouteScope => ({ kind: "param", param });

const view = (scope: RouteScope = TENANT): ProviderRouteRule => ({ min: "read_only", scope });
const operate = (scope: RouteScope = TENANT): ProviderRouteRule => ({ min: "technician", scope });
const configure = (scope: RouteScope = TENANT): ProviderRouteRule => ({
  min: "administrator",
  scope,
});
const own = (scope: RouteScope = PROVIDER): ProviderRouteRule => ({ min: "owner", scope });

/**
 * Routes nobody signs in for (setup, set-password links, OpenAPI, the admin
 * consent callback) and the health checks: no provider admin rule applies.
 */
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  "GET /healthz",
  "GET /readyz",
  // Guarded by the updater's shared secret, not by a session (features/updates/internal.ts).
  "GET /internal/updater/source-token",
  // File share runners (docs/FILESHARES.md 5.2): the runner authenticates with its run's own
  // credential (HTTP Basic), on the internal network only (features/file-shares/runner-routes.ts).
  "GET /internal/file-shares/v1/session",
  "POST /internal/file-shares/v1/progress",
  "POST /internal/file-shares/v1/items",
  "POST /internal/file-shares/v1/samples",
  "POST /internal/file-shares/v1/finish",
  "GET /api/v1/setup/state",
  "POST /api/v1/setup",
  "POST /api/v1/setup/token",
  // Restoring an installation from a dump in the wizard (routes/setup-restore.ts): the setup token.
  "GET /api/v1/setup/restore",
  "POST /api/v1/setup/restore/uploads",
  "PUT /api/v1/setup/restore/uploads/:id",
  "POST /api/v1/setup/restore/uploads/:id/complete",
  "POST /api/v1/setup/restore/start",
  "POST /api/v1/setup/restore/activate",
  "POST /api/v1/setup/restore/abort",
  // A worker node joins with its one-time token (features/cluster/join-routes.ts).
  "GET /api/v1/cluster-join/version",
  "POST /api/v1/cluster-join",
  // A storage node redeeming its pairing code (features/storage/node-pairing-routes.ts).
  "GET /api/v1/storage-node-pairing",
  "POST /api/v1/storage-node-pairing",
  "GET /api/v1/accounts/set-password/:token",
  "POST /api/v1/accounts/set-password",
  "GET /api/v1/openapi.json",
  "GET /api/v1/sources/m365/consent/callback",
  "GET /api/auth/*",
  "POST /api/auth/*",
  // Endpoint backup (docs/AGENT.md): the agent authenticates with its own secret
  // (HTTP Basic), and the install scripts and binaries are public downloads.
  "POST /agent/v1/enroll",
  "GET /agent/v1/config",
  "POST /agent/v1/heartbeat",
  "POST /agent/v1/runs",
  "POST /agent/v1/runs/:runId/progress",
  "POST /agent/v1/runs/:runId/finish",
  "GET /agent/v1/update",
  // A connection test of the module "Databases" (docs/DATABASES.md 4.3): the agent's own secret.
  "GET /agent/v1/databases/probes/:probeId",
  "POST /agent/v1/databases/probes/:probeId/result",
  // The health checks of the module "Databases" (D2, docs/DATABASES.md 8): the agent's own secret.
  "GET /agent/v1/databases/health/:taskId",
  "POST /agent/v1/databases/health/:taskId/samples",
  // Backup and restore runs (D3, docs/DATABASES.md 16): the agent's own secret; the run's spec once.
  "GET /agent/v1/databases/runs/:runId",
  "GET /agent/v1/databases/runs/:runId/dump",
  "POST /agent/v1/databases/runs/:runId/finish",
  // The recovery ISO (docs/BAREMETAL.md 9): the exchange carries only the code proof (throttled
  // per address), the session routes authenticate with the session's own secret (HTTP Basic).
  "POST /agent/v1/recovery/sessions",
  "GET /agent/v1/recovery/sessions/current",
  "GET /agent/v1/recovery/sessions/current/credentials",
  "GET /agent/v1/recovery/sessions/current/ssh-keys",
  "POST /agent/v1/recovery/sessions/current/progress",
  "POST /agent/v1/recovery/sessions/current/log",
  "POST /agent/v1/recovery/sessions/current/event",
  "POST /agent/v1/recovery/sessions/current/release",
  "POST /agent/v1/recovery/sessions/current/finish",
  "POST /agent/v1/recovery/sessions/current/rebind",
  // A oneshot restore (docs/BAREMETAL-ONESHOT.md 6): the command on a fresh machine exchanges its
  // code with the proof alone; the rest authenticates with the session's secret.
  "POST /agent/v1/recovery/oneshot",
  "POST /agent/v1/recovery/sessions/current/oneshot/checks",
  "POST /agent/v1/recovery/sessions/current/oneshot/booted",
  "GET /agent/v1/recovery/sessions/current/iso",
  "GET /agent/v1/recovery/sessions/current/iso/sums",
  "GET /agent/v1/recovery/sessions/current/iso/signature",
  "GET /install/linux.sh",
  "GET /install/macos.sh",
  "GET /install/windows.ps1",
  "GET /install/oneshot.sh",
  "GET /install/agent/:version/:file",
  "GET /install/agent/:version/:target/:file",
  // The recovery ISO from RESTOW_RECOVERY_ISO_DIR (docs/BAREMETAL.md 8.5): a public download of
  // exactly the file the signed checksums of a release list.
  "GET /install/recovery/:version/:file",
  // Proxmox VE (docs/PVE.md): the node helper authenticates with its own secret,
  // the node installer is a public download.
  "POST /agent/pve/v1/enroll",
  "POST /agent/pve/v1/enroll/preflight",
  "POST /agent/pve/v1/heartbeat",
  "POST /agent/pve/v1/inventory",
  "GET /agent/pve/v1/listing",
  "GET /agent/pve/v1/restore-points",
  "GET /agent/pve/v1/update",
  "POST /agent/pve/v1/runs",
  "PUT /agent/pve/v1/runs/:runId/blocks",
  "POST /agent/pve/v1/runs/:runId/commit",
  "POST /agent/pve/v1/runs/:runId/finish",
  "POST /agent/pve/v1/runs/:runId/incremental",
  "POST /agent/pve/v1/runs/:runId/log",
  "POST /agent/pve/v1/runs/:runId/progress",
  "POST /agent/pve/v1/runs/:runId/restic",
  "POST /agent/pve/v1/runs/:runId/restore-end",
  "GET /agent/pve/v1/snapshots/:snapshotId/disks/:device/blocks",
  "GET /agent/pve/v1/snapshots/:snapshotId/disks/:device/hashes",
  "POST /agent/pve/v1/snapshots/:snapshotId/restic",
  "POST /agent/pve/v1/tasks/:taskId/result",
  "GET /install/pve.sh",
  // Microsoft Graph change notifications for the archive capture (0.4.4): Graph posts
  // without a session, each notification is checked against its subscription's clientState
  // (features/archive-capture/hooks.ts).
  "POST /api/v1/hooks/graph/notifications",
  "POST /api/v1/hooks/graph/lifecycle",
  // The public branding images (0.5.0, features/branding/public.ts): chat services fetch the
  // logo and the accent band themselves; only image bytes, by an unguessable token.
  "GET /api/v1/public/branding/:file",
  "GET /api/v1/public/branding/accent/:file",
]);

/**
 * One rule per route, keyed `METHOD /path` exactly as the router registers it.
 *
 * Reading content (mail, files, archived items, restore downloads) needs a
 * technician: a read-only member sees that backups, restores and checks
 * happened, never what they contain.
 */
export const PROVIDER_ROUTE_RULES: Readonly<Record<string, ProviderRouteRule>> = {
  // --- Identity -------------------------------------------------------------
  "GET /api/v1/me": view(NONE),
  // Which menu entries the active tenant offers (features/navigation): no content.
  "GET /api/v1/navigation": view(),
  "GET /api/v1/settings/passkey-ready": view(NONE),
  // Accepting the operator notice is the operator's decision: owners and
  // administrators only. Technicians and read-only members are held up by the
  // web dialog until one of them has accepted (no tenant involved, so a
  // tenant-scoped administrator may accept as well).
  "POST /api/v1/settings/disclaimer": configure(NONE),

  // --- Tenants and their people -----------------------------------------------
  "GET /api/v1/tenants": view(LIST),
  "POST /api/v1/tenants": configure(PROVIDER),
  // The operator's own organisation. Creating it spans the installation, and marking a
  // tenant may move the mark away from another one: both need every tenant.
  "POST /api/v1/tenants/internal": configure(PROVIDER),
  "POST /api/v1/tenants/:id/internal": configure(PROVIDER),
  "GET /api/v1/tenants/:id": view(byParam("id")),
  "PATCH /api/v1/tenants/:id": configure(byParam("id")),
  "DELETE /api/v1/tenants/:id": own(byParam("id")),
  "PATCH /api/v1/tenants/:id/customer": configure(byParam("id")),
  "PUT /api/v1/tenants/:id/contacts": configure(byParam("id")),
  "PUT /api/v1/tenants/:id/notification-recipients": configure(byParam("id")),
  // A tenant's own branding (0.5.0, Service Provider): the provider's admins set it up.
  "GET /api/v1/tenants/:id/branding": view(byParam("id")),
  "PUT /api/v1/tenants/:id/branding": configure(byParam("id")),
  "PUT /api/v1/tenants/:id/branding/logo": configure(byParam("id")),
  "DELETE /api/v1/tenants/:id/branding/logo": configure(byParam("id")),
  // The customer monthly report (0.5.0, Service Provider).
  "GET /api/v1/tenants/:id/customer-report": view(byParam("id")),
  "PUT /api/v1/tenants/:id/customer-report": configure(byParam("id")),
  "GET /api/v1/tenants/:id/customer-report/preview": view(byParam("id")),
  "GET /api/v1/tenants/:id/customer-report/preview.pdf": view(byParam("id")),
  "POST /api/v1/tenants/:id/customer-report/test": configure(byParam("id")),
  // A tenant's own prices (settings/tenant-pricing.ts): business figures of the provider, read by
  // its admins for the tenants they may enter, changed by the owner (and only while the gate
  // `tenants.additional` is open).
  "GET /api/v1/tenants/:id/pricing": view(byParam("id")),
  "PUT /api/v1/tenants/:id/pricing": own(byParam("id")),
  "GET /api/v1/tenants/:id/members": view(TENANT),
  "POST /api/v1/tenants/:id/members": configure(TENANT),
  "PATCH /api/v1/tenants/:id/members/:userId": configure(TENANT),
  "DELETE /api/v1/tenants/:id/members/:userId": configure(TENANT),
  "DELETE /api/v1/tenants/:id/invitations/:invitationId": configure(TENANT),
  "GET /api/v1/tenants/:tenantId/accounts": view(TENANT),
  "POST /api/v1/tenants/:tenantId/accounts": configure(TENANT),
  "POST /api/v1/tenants/:tenantId/accounts/:userId/reissue": configure(TENANT),
  "GET /api/v1/tenant": view(),

  // --- The provider team (features/provider-team) ---------------------------------
  // Reading for every provider admin with every tenant, changing it for owners.
  "GET /api/v1/provider-team": view(PROVIDER),
  "POST /api/v1/provider-team": own(),
  "PATCH /api/v1/provider-team/:userId": own(),
  "DELETE /api/v1/provider-team/:userId": own(),
  "POST /api/v1/provider-team/:userId/reissue": own(),
  "POST /api/v1/provider-team/:userId/reset-access": own(),

  // --- Installation settings and usage ------------------------------------------
  "GET /api/v1/usage": view(PROVIDER),
  "GET /api/v1/settings": view(PROVIDER),
  "PATCH /api/v1/settings": own(),
  "PUT /api/v1/settings/time-zone": own(),
  // Asked by the owner before a change of mode or public URL that switches passkeys off.
  "GET /api/v1/settings/passkey-impact": own(),
  "POST /api/v1/settings/mail/test": configure(PROVIDER),
  "DELETE /api/v1/settings/mail": own(),
  // Marking the notification mail as not needed only decides whether the Start checklist asks for
  // a test mail; it is still a setting of the installation, so it is the owner's, like the mail itself.
  "PUT /api/v1/settings/mail/not-needed": own(),
  "GET /api/v1/settings/microsoft-app": view(PROVIDER),
  "PUT /api/v1/settings/microsoft-app": own(),
  "POST /api/v1/settings/microsoft-app/test": configure(PROVIDER),
  "DELETE /api/v1/settings/microsoft-app": own(),
  // The installation's default storage: reading is for every provider admin, the test writes a
  // probe object to the store, so it is configuration work. Saving or removing it decides where
  // every tenant without a target of its own keeps its backups: the owner's (plus a recent sign-in).
  "GET /api/v1/settings/default-storage": view(PROVIDER),
  "PUT /api/v1/settings/default-storage": own(),
  "DELETE /api/v1/settings/default-storage": own(),
  "POST /api/v1/settings/default-storage/test": configure(PROVIDER),
  // The thresholds of the ransomware detection (docs/RANSOMWARE.md): reading for every provider
  // admin, changing them decides what every tenant is alerted about, so it is the owner's.
  "GET /api/v1/settings/ransomware": view(PROVIDER),
  "PUT /api/v1/settings/ransomware": own(),
  // Proxmox VE (docs/PVE.md, "Restore check"): whether every new restore point is checked right
  // after its backup. It reaches every tenant's guests and the worker's load: the owner's.
  "GET /api/v1/settings/pve": view(PROVIDER),
  "PUT /api/v1/settings/pve": own(),
  // The provider's prices for the tenant overview's price card (settings/pricing.ts): business
  // figures of the provider, read by its admins, changed by the owner.
  "GET /api/v1/settings/pricing": view(PROVIDER),
  "PUT /api/v1/settings/pricing": own(),
  // The installation's modules (settings/modules.ts): what the web interface shows, with what each
  // module holds across every tenant. Switching one off only hides it (no data, job or route is
  // touched), so it is configuration work: administrators and owners with every tenant.
  "GET /api/v1/settings/modules": view(PROVIDER),
  "PUT /api/v1/settings/modules": configure(PROVIDER),
  // The estimate of the price cards, per tenant: a member limited to some tenants gets those
  // (the handler narrows it, like the tenant list).
  "GET /api/v1/settings/pricing/estimate": view(LIST),
  // The provider's branding (0.5.0, features/branding): everyone on the team sees it and the
  // preview, the owner changes it; a test mail goes to the one who asks.
  "GET /api/v1/settings/branding": view(PROVIDER),
  "PUT /api/v1/settings/branding": own(),
  "PUT /api/v1/settings/branding/logo": own(),
  "DELETE /api/v1/settings/branding/logo": own(),
  "GET /api/v1/settings/branding/preview": view(PROVIDER),
  "POST /api/v1/settings/branding/test": configure(PROVIDER),
  // The provider's notification recipients and its summary reports across tenants (0.5.0):
  // administrators keep the list (only owners mark recipients mandatory, checked by the handler).
  "GET /api/v1/settings/notification-recipients": view(PROVIDER),
  "PUT /api/v1/settings/notification-recipients": configure(PROVIDER),
  "POST /api/v1/settings/notification-recipients/:id/test": configure(PROVIDER),
  "GET /api/v1/settings/summary-reports": view(PROVIDER),
  "PUT /api/v1/settings/summary-reports/:cadence": configure(PROVIDER),
  "POST /api/v1/settings/summary-reports/:cadence/test": configure(PROVIDER),
  // The installation's agent policy (docs/AGENT.md, "Richtlinien"): it reaches every tenant's
  // machines, so changing it needs an administrator with every tenant.
  "GET /api/v1/settings/agent-policy": view(PROVIDER),
  "PUT /api/v1/settings/agent-policy": configure(PROVIDER),

  // --- Updates -------------------------------------------------------------------
  // Reading is for every provider admin; everything that changes something (the source, a
  // check, announcing, cancelling or dismissing an update, which restarts the installation)
  // is for the owner.
  // Restore mode after restoring a database dump (features/restore-mode): every provider admin
  // sees it and may compare again; switching it on or off and importing keys is the owner's.
  "GET /api/v1/restore-mode": view(PROVIDER),
  "GET /api/v1/restore-mode/banner": view(NONE),
  "POST /api/v1/restore-mode/check": configure(PROVIDER),
  "POST /api/v1/restore-mode/start": own(),
  "POST /api/v1/restore-mode/import-keys": own(),
  "POST /api/v1/restore-mode/end": own(),
  // Installation > Cluster (features/cluster): worker nodes get the master key and database
  // logins, so everything about them, reading included, is the owner's.
  "GET /api/v1/cluster": own(),
  "POST /api/v1/cluster/join-tokens": own(),
  "DELETE /api/v1/cluster/join-tokens/:id": own(),
  "DELETE /api/v1/cluster/nodes/:id": own(),
  "GET /api/v1/updates": view(PROVIDER),
  "PATCH /api/v1/updates/settings": own(),
  "POST /api/v1/updates/check": own(),
  "POST /api/v1/updates/maintenance": own(),
  "DELETE /api/v1/updates/maintenance": own(),
  "POST /api/v1/updates/maintenance/dismiss": own(),
  // An update that waits for running jobs (#46): announce it without waiting any longer.
  "POST /api/v1/updates/maintenance/start-now": own(),
  // What runs and waits right now, for the install dialog (#46).
  "GET /api/v1/updates/jobs": view(PROVIDER),
  // Nodes and agents behind the server install its release now (0.4.3): like "update now" on a
  // node's page, but for every tenant's nodes and agents, so an administrator with every tenant.
  "POST /api/v1/updates/fleet/update-now": configure(PROVIDER),
  "POST /api/v1/updates/edition/switch": own(),
  "PUT /api/v1/updates/edition/license-key": own(),
  "DELETE /api/v1/updates/edition/license-key": own(),
  "GET /api/v1/updates/restarts": view(PROVIDER),
  "POST /api/v1/updates/restarts/:service": own(),
  // Installation > Database (docs/DATABASE.md): reading for every provider admin; checking a
  // directory, moving the database, removing an old copy and the pre-update dumps (a dump is
  // the whole database: the most sensitive export there is) for the owner.
  "GET /api/v1/updates/database": view(PROVIDER),
  // The installation's space rule for backups (#99): the owner, like the update settings.
  "GET /api/v1/updates/space-rule": view(PROVIDER),
  "PUT /api/v1/updates/space-rule": own(),
  "POST /api/v1/updates/database/check": own(),
  "POST /api/v1/updates/database/move": own(),
  "DELETE /api/v1/updates/database/old-copies/:id": own(),
  "POST /api/v1/updates/dumps/:file/download": own(),
  "GET /api/v1/updates/dumps/:file": own(),
  "DELETE /api/v1/updates/dumps/:file": own(),
  // The maintenance state is for everyone who is signed in.
  "GET /api/v1/maintenance": view(NONE),

  // --- Network shares (the opt-in mounter, docs/MOUNTS.md) -----------------------
  // Reading is for every provider admin (the storage form offers the paths of the shares);
  // adding, removing and testing a share run containers on the host and restart the api and
  // the worker: the owner's (adding and removing with a recent sign-in, features/mounts).
  "GET /api/v1/mounts": view(PROVIDER),
  "GET /api/v1/mounts/paths": view(PROVIDER),
  "POST /api/v1/mounts": own(),
  "DELETE /api/v1/mounts/:name": own(),
  "POST /api/v1/mounts/test": own(),
  "POST /api/v1/mounts/enable": own(),

  // --- API keys -----------------------------------------------------------------
  "GET /api/v1/api-keys": view(),
  "POST /api/v1/api-keys": configure(),
  "DELETE /api/v1/api-keys/:id": configure(),
  "GET /api/v1/api-keys/provider": view(PROVIDER),
  "POST /api/v1/api-keys/provider": own(),
  "DELETE /api/v1/api-keys/provider/:id": own(),

  // --- Dashboard, statistics ------------------------------------------------------
  "GET /api/v1/dashboard": view(),
  "GET /api/v1/stats": view(),
  "GET /api/v1/stats/export.csv": view(),
  "GET /api/v1/stats/report.pdf": view(),

  // --- Sources and directory ----------------------------------------------------
  "GET /api/v1/sources": view(),
  "POST /api/v1/sources": configure(),
  "GET /api/v1/sources/:id": view(),
  "PATCH /api/v1/sources/:id": configure(),
  "DELETE /api/v1/sources/:id": configure(),
  "GET /api/v1/sources/entra/status": view(),
  "POST /api/v1/sources/imap/test": configure(),
  "POST /api/v1/sources/:id/consent-link": configure(),
  "PUT /api/v1/sources/:id/own-app": configure(),
  "PATCH /api/v1/sources/:id/own-app/expiry": configure(),
  // Attaches the provider's own Microsoft 365 tenant to a customer tenant: owner only.
  "POST /api/v1/sources/:id/connect-own-tenant": own(TENANT),
  "POST /api/v1/sources/:id/verify": operate(),
  "POST /api/v1/sources/:id/test": operate(),
  "GET /api/v1/directory/sources": view(),
  "GET /api/v1/directory/sources/:sourceId/groups": view(),
  "PUT /api/v1/directory/sources/:sourceId/rules": configure(),
  "POST /api/v1/directory/sources/:sourceId/sync": operate(),
  "POST /api/v1/directory/sources/:sourceId/accounts": configure(),
  "POST /api/v1/directory/sources/:sourceId/accounts/import": configure(),
  "POST /api/v1/directory/sources/:sourceId/protection/bulk": configure(),
  "GET /api/v1/directory/people": view(),
  "GET /api/v1/directory/objects": view(),
  "POST /api/v1/directory/objects/:id/protection": configure(),
  // "Yes, intended" for an object no longer backed up: a decision about protection, like
  // excluding it, so the same right.
  "POST /api/v1/directory/objects/:id/inactive/confirm": configure(),
  "POST /api/v1/directory/objects/inactive/confirm": configure(),
  "POST /api/v1/directory/objects/:id/login-question/dismiss": configure(),
  "POST /api/v1/directory/objects/:id/credential": configure(),
  "POST /api/v1/directory/objects/:id/credential/test": operate(),
  "DELETE /api/v1/directory/objects/:id": configure(),
  "POST /api/v1/directory/users/:userId/protection": configure(),

  // --- Warnings (backups that left items behind) and their acknowledgements -------
  // Acknowledging is triage of the daily work, like starting a backup: a technician's.
  "GET /api/v1/warnings": view(),
  "GET /api/v1/warnings/:kind/:id": view(),
  "POST /api/v1/warnings/acknowledge": operate(),
  "DELETE /api/v1/warnings/:kind/:id/acknowledgement": operate(),

  // --- Ransomware detection: judged restore points and false alarms ----------------
  // Calling a finding a false alarm is triage of the daily work, like acknowledging a warning.
  "GET /api/v1/suspicions": view(),
  "GET /api/v1/suspicions/open": view(),
  "POST /api/v1/suspicions/:id/false-alarm": operate(),
  "DELETE /api/v1/suspicions/:id/false-alarm": operate(),
  // Releasing a retention hold lets retention delete restore points of a possibly attacked
  // object: administrators and up (and a recent sign-in, features/suspicion/routes.ts).
  "POST /api/v1/suspicions/hold/release": configure(),
  "POST /api/v1/suspicions/hold/false-alarm": operate(),
  // The backups the size and space guard held (#99): reading for every role, continuing once
  // for technicians and up, the object's limit and the settings for administrators and up.
  "GET /api/v1/run-size/holds": view(),
  "POST /api/v1/run-size/holds/:id/continue": operate(),
  "POST /api/v1/run-size/holds/:id/raise": configure(),
  "GET /api/v1/run-size/settings": view(),
  "PUT /api/v1/run-size/settings": configure(),
  // The space rule of the tenant's own storage targets: administrators and up, like the targets.
  "GET /api/v1/run-size/targets": view(),
  "PUT /api/v1/run-size/targets/:id": configure(),

  // --- Jobs, schedules, verification --------------------------------------------
  "GET /api/v1/jobs": view(),
  "GET /api/v1/jobs/events": view(),
  "GET /api/v1/jobs/:id": view(),
  "GET /api/v1/jobs/:id/events": view(),
  "GET /api/v1/jobs/objects": view(),
  "GET /api/v1/jobs/objects/:id/snapshots": view(),
  "POST /api/v1/jobs/backup": operate(),
  "POST /api/v1/jobs/:id/cancel": operate(),
  "POST /api/v1/jobs/:id/retry": operate(),
  // The runs under their documented name: the same routes as /jobs.
  "GET /api/v1/runs": view(),
  "GET /api/v1/runs/events": view(),
  "GET /api/v1/runs/:id": view(),
  "GET /api/v1/runs/:id/events": view(),
  "GET /api/v1/runs/objects": view(),
  "GET /api/v1/runs/objects/:id/snapshots": view(),
  "POST /api/v1/runs/backup": operate(),
  "POST /api/v1/runs/:id/cancel": operate(),
  "POST /api/v1/runs/:id/retry": operate(),
  // Backup jobs: what is backed up, when, where and for how long. Reading is for every provider
  // admin (hook texts are masked below the administrator role); running one is an operation;
  // changing the definition or its scope is configuration work.
  "GET /api/v1/backup-jobs": view(),
  "GET /api/v1/backup-jobs/defaults": view(),
  "GET /api/v1/backup-jobs/candidates": view(),
  "GET /api/v1/backup-jobs/machine-folders": view(),
  "GET /api/v1/backup-jobs/recommended": view(),
  "POST /api/v1/backup-jobs/recommended": configure(),
  "POST /api/v1/backup-jobs": configure(),
  "GET /api/v1/backup-jobs/:id": view(),
  "PATCH /api/v1/backup-jobs/:id": configure(),
  "DELETE /api/v1/backup-jobs/:id": configure(),
  "POST /api/v1/backup-jobs/:id/folders": configure(),
  "GET /api/v1/backup-jobs/:id/members": view(),
  "PUT /api/v1/backup-jobs/:id/members": configure(),
  "POST /api/v1/backup-jobs/:id/members": configure(),
  "PATCH /api/v1/backup-jobs/:id/members/:targetId": configure(),
  "DELETE /api/v1/backup-jobs/:id/members/:targetId": configure(),
  "POST /api/v1/backup-jobs/:id/run": operate(),
  "POST /api/v1/backup-jobs/:id/cancel": operate(),
  "GET /api/v1/backup-jobs/:id/runs": view(),
  // "All tenants" of Jobs (#63): every tenant's jobs counted, narrowed by the handler to the
  // tenants the member's team role covers; one tenant's jobs read-only, by its id.
  "GET /api/v1/tenant-jobs": view(LIST),
  "GET /api/v1/tenant-jobs/:tenantId": view(byParam("tenantId")),
  // Capacity planning (features/capacity): utilisation, growth and the estimate per tenant,
  // narrowed by the handler to the tenants the member's team role covers; one tenant's
  // repositories by its id.
  "GET /api/v1/capacity": view(LIST),
  "GET /api/v1/capacity/:tenantId": view(byParam("tenantId")),
  // The live map: every visible tenant, or the one in focus.
  "GET /api/v1/capacity/map": view(LIST),
  "GET /api/v1/capacity/map/:tenantId": view(byParam("tenantId")),
  // The command palette's search across tenants (features/search): names and addresses of
  // objects and machines, narrowed by the handler to the tenants the member's team role covers.
  "GET /api/v1/search/palette": view(LIST),
  // Names in the backups of those tenants (features/search/backups.ts), narrowed the same way and
  // audited in every tenant with hits; and of the active tenant, through the tenant context.
  "GET /api/v1/search/backups": view(LIST),
  "GET /api/v1/search/tenant/backups": view(),
  // What runs right now, for the "All tenants" start page: narrowed by the handler to the
  // tenants the member's team role covers, like the tenant list.
  "GET /api/v1/tenant-running": view(LIST),
  // History: the runs of the tenant, mail and agent together, and the live channel that keeps
  // them current. Reading is for every provider admin, like the runs under /jobs.
  "GET /api/v1/history": view(),
  "GET /api/v1/history/:id": view(),
  "GET /api/v1/live": view(),
  "GET /api/v1/schedules": view(),
  "POST /api/v1/schedules": configure(),
  "PATCH /api/v1/schedules/:id": configure(),
  "DELETE /api/v1/schedules/:id": configure(),
  "POST /api/v1/schedules/preview": configure(),
  "POST /api/v1/schedules/recommended": configure(),
  "GET /api/v1/verify/latest": view(),
  "GET /api/v1/verify/reports": view(),
  "GET /api/v1/verify/reports/:id": view(),
  "POST /api/v1/verify": operate(),
  "POST /api/v1/verify/scrub": operate(),
  // Confirming an empty object as empty is triage, like acknowledging a warning.
  "POST /api/v1/verify/empty-confirmations": operate(),
  "DELETE /api/v1/verify/empty-confirmations/:objectId": operate(),

  // --- Backed-up content and restore --------------------------------------------
  "GET /api/v1/snapshots": view(),
  "GET /api/v1/snapshots/objects": view(),
  "GET /api/v1/snapshots/people": view(),
  // Which groups and sites a person belongs to: names and roles, like the people list.
  "GET /api/v1/snapshots/people/memberships": view(),
  "GET /api/v1/snapshots/objects/:id/versions": view(),
  "GET /api/v1/snapshots/search": operate(),
  "GET /api/v1/snapshots/:id/summary": operate(),
  "GET /api/v1/snapshots/:id/tree": operate(),
  // A calendar in a window: reads the stored series like the tree reads a folder.
  "GET /api/v1/snapshots/:id/calendar": operate(),
  // Whether a restore point is immutable: the storage's own answer, nothing of the content.
  "GET /api/v1/snapshots/:id/immutability": view(),
  "GET /api/v1/snapshots/:snapshotId/entries/:entryId/preview": operate(),
  "GET /api/v1/snapshots/:snapshotId/entries/:entryId/attachments/:attachmentId": operate(),
  "GET /api/v1/restore": view(),
  "GET /api/v1/restore/:id": view(),
  "GET /api/v1/restore/targets": operate(),
  "POST /api/v1/restore": operate(),
  "POST /api/v1/restore/archive": operate(),
  "POST /api/v1/restore/:id/cancel": operate(),
  "GET /api/v1/restore/:id/download": operate(),

  // --- Mail file import ------------------------------------------------------------
  // Bringing files in creates a mailbox under the tenant's import source, so it is
  // configuration work; cancelling a running import is an operation.
  "GET /api/v1/imports/config": view(),
  "GET /api/v1/imports/folder": configure(),
  "GET /api/v1/imports/uploads": view(),
  "POST /api/v1/imports/uploads": configure(),
  "GET /api/v1/imports/uploads/:id": view(),
  "PUT /api/v1/imports/uploads/:id/segments/:index": configure(),
  "POST /api/v1/imports/uploads/:id/complete": configure(),
  "DELETE /api/v1/imports/uploads/:id": configure(),
  "POST /api/v1/imports": configure(),
  "GET /api/v1/imports": view(),
  "GET /api/v1/imports/:id": view(),
  "POST /api/v1/imports/:id/cancel": operate(),
  // Mail exports (features/exports): what was exported is content, so requesting and
  // downloading needs a technician; the list and status are as visible as restores.
  "GET /api/v1/exports": view(),
  "GET /api/v1/exports/formats": view(),
  "GET /api/v1/exports/:id": view(),
  "POST /api/v1/exports": operate(),
  "POST /api/v1/exports/:id/cancel": operate(),
  "GET /api/v1/exports/:id/download": operate(),

  // --- Archive -------------------------------------------------------------------
  "GET /api/v1/archive/status": view(),
  "GET /api/v1/archive/chain/verify": view(),
  "GET /api/v1/archive/retention": view(),
  "GET /api/v1/archive/report": view(),
  "GET /api/v1/archive/search": operate(),
  "GET /api/v1/archive/items/:id": operate(),
  "GET /api/v1/archive/items/:id/preview": operate(),
  "GET /api/v1/archive/items/:id/download": operate(),
  // The restore explorer's source "From the archive" (#48): archived mail of one mailbox,
  // content like the search; restoring it into the mailbox is a restore.
  "GET /api/v1/archive/gap": operate(),
  // Archive capture beyond journaling (0.4.4): its state, a resync, the hold confirmation.
  "GET /api/v1/archive/capture": view(),
  "GET /api/v1/archive/capture/mailboxes": view(),
  "GET /api/v1/archive/capture/mailboxes/:objectId/gaps": view(),
  "POST /api/v1/archive/capture/mailboxes/:objectId/resync": configure(),
  "GET /api/v1/archive/capture/holds": view(),
  "PUT /api/v1/archive/capture/holds/:sourceId": configure(),
  "GET /api/v1/retention/policies": view(),
  "POST /api/v1/retention/policies": configure(),
  "POST /api/v1/retention/policies/preview": configure(),
  "PATCH /api/v1/retention/policies/:id": configure(),
  "DELETE /api/v1/retention/policies/:id": configure(),

  // --- Storage ---------------------------------------------------------------------
  "GET /api/v1/storage": view(),
  "GET /api/v1/storage/usage": view(),
  // Where backups land now (shown wherever a backup is started or configured).
  "GET /api/v1/storage/write-once": view(),
  "GET /api/v1/storage/destination": view(),
  // How far the copies of the restic repositories are (per copy target, per object).
  "GET /api/v1/storage/repository-copies": view(),
  "GET /api/v1/storage/repository-copies/objects/:id": view(),
  "GET /api/v1/storage/targets": view(),
  "GET /api/v1/storage/targets/:id": view(),
  "POST /api/v1/storage/targets": configure(),
  "PATCH /api/v1/storage/targets/:id": configure(),
  "DELETE /api/v1/storage/targets/:id": configure(),
  "POST /api/v1/storage/targets/probe": configure(),
  // Pairing a storage node (docs/STORAGE-NODE.md 5): it becomes a target when saved.
  "POST /api/v1/storage/node-pairings": configure(),
  "GET /api/v1/storage/node-pairings/:id": configure(),
  "DELETE /api/v1/storage/node-pairings/:id": configure(),
  "POST /api/v1/storage/targets/:id/test": operate(),
  "POST /api/v1/storage/targets/:id/completeness": operate(),
  // Whether a copy can become the primary, and "Catch up now" (a storage check and the copies).
  "GET /api/v1/storage/targets/:id/promotion": view(),
  // Lists both storages, like the completeness check.
  "POST /api/v1/storage/targets/:id/promotion/check": operate(),
  "POST /api/v1/storage/targets/:id/catch-up": operate(),
  "POST /api/v1/storage/targets/:id/promote": configure(),
  // The repository repair (docs/STORAGE.md): a scan changes nothing, the repair does.
  "GET /api/v1/storage/repositories/repairs": view(),
  "POST /api/v1/storage/repositories/scan": operate(),
  "POST /api/v1/storage/repositories/repair": configure(),
  "POST /api/v1/storage/targets/:id/migration/cancel": configure(),
  "POST /api/v1/storage/targets/:id/migration/retry": configure(),
  // Immutable backups: raising is configure(); lowering is checked in the handler (provider
  // owner with a recent sign-in, docs/STORAGE.md), so the rule admits administrators.
  "PUT /api/v1/storage/targets/:id/immutability": configure(),
  "POST /api/v1/storage/targets/:id/immutability/verify": operate(),
  "POST /api/v1/storage/targets/:id/drills/:drill": operate(),
  "POST /api/v1/storage/targets/:id/drills/:drill/steps/:step": operate(),
  "POST /api/v1/storage/targets/:id/drills/:drill/cancel": operate(),
  "POST /api/v1/storage/installation-default/test": configure(PROVIDER),

  // --- Endpoint backup (servers and clients, docs/AGENT.md) ------------------------
  // Reading backed-up files (browse, download) and asking an agent to restore
  // needs a technician; a read-only member sees that backups happened, not their content.
  // The detail answers every member, but the hook texts only to who may change
  // the configuration (features/endpoints/routes.ts: a hook may hold credentials).
  // --- Proxmox VE ------------------------------------------------------------------
  "GET /api/v1/pve": view(),
  "GET /api/v1/pve/activity": view(),
  "GET /api/v1/pve/guests/:id": view(),
  "POST /api/v1/pve/tokens": configure(),
  "POST /api/v1/pve/nodes/:id/revoke": configure(),
  "POST /api/v1/pve/jobs": configure(),
  "PATCH /api/v1/pve/jobs/:id": configure(),
  "DELETE /api/v1/pve/jobs/:id": configure(),
  "POST /api/v1/pve/jobs/:id/run": operate(),
  "POST /api/v1/pve/jobs/:id/cancel": operate(),
  "PUT /api/v1/pve/guests/:id/job": configure(),
  "POST /api/v1/pve/jobs/:id/guests": configure(),
  // Begins a new backup chain; the restore points before become unavailable (recent sign-in).
  "POST /api/v1/pve/guests/:id/repository/reset": configure(),
  "PUT /api/v1/pve/guests/:id/restow-server": configure(),
  // Excluding a guest from backup (or including it again) decides what is backed up (0.4.7).
  "PUT /api/v1/pve/guests/:id/excluded": configure(),
  "POST /api/v1/pve/guests/:id/verify": operate(),
  "POST /api/v1/pve/verify-unverified": operate(),
  "POST /api/v1/pve/guests/:id/backup": operate(),
  // Stopping backups (0.4.2): whoever may start one may stop it and hold or clear the queue.
  "POST /api/v1/pve/guests/:id/cancel": operate(),
  "POST /api/v1/pve/nodes/:id/queue/pause": operate(),
  "POST /api/v1/pve/nodes/:id/queue/resume": operate(),
  "POST /api/v1/pve/nodes/:id/queue/cancel": operate(),
  "POST /api/v1/pve/queue/cancel": operate(),
  "POST /api/v1/pve/nodes/:id/update": configure(),
  "POST /api/v1/pve/snapshots/:id/verify": operate(),
  "POST /api/v1/pve/snapshots/:id/restore": operate(),
  // A boot test restores to a temporary guest on the node, starts it and destroys it again.
  "POST /api/v1/pve/snapshots/:id/boot-test": operate(),
  // A container's backed-up files (#62): reading them needs a technician, as for machines.
  "GET /api/v1/pve/snapshots/:id/files": operate(),
  "POST /api/v1/pve/snapshots/:id/downloads": operate(),
  "GET /api/v1/pve/snapshots/:id/downloads/:downloadId": operate(),
  // --- File shares (docs/FILESHARES.md 9.1) -----------------------------------------
  // Reading that shares exist and how they stand is for every provider admin; testing a share,
  // listing its live folders, backing up, restoring and reading backed-up content (browse,
  // search, versions, downloads) needs a technician; adding and changing them, retiring and
  // deleting their backups is configuration work. The budget and the private-network approval
  // are set by provider administrators only (the handlers refuse tenant admins); the
  // installation settings span every tenant ("Tenants may use private networks": owner only,
  // checked in the handler).
  // The module "Databases" (docs/DATABASES.md 9): administrators change and test, everyone reads.
  "GET /api/v1/databases": view(),
  "GET /api/v1/databases/suggestions": view(),
  "GET /api/v1/databases/runners": view(),
  "GET /api/v1/databases/connections": view(),
  "POST /api/v1/databases/connections": configure(),
  "POST /api/v1/databases/connections/test": configure(),
  "GET /api/v1/databases/connections/test/:probeId": configure(),
  "GET /api/v1/databases/connections/:id": view(),
  "PATCH /api/v1/databases/connections/:id": configure(),
  "DELETE /api/v1/databases/connections/:id": configure(),
  "POST /api/v1/databases/connections/:id/test": configure(),
  // SQL Server (D5): take a job's machines' reported instances over as connections.
  "POST /api/v1/databases/sqlserver/adopt": configure(),
  "GET /api/v1/databases/connections/:id/health": view(),
  "GET /api/v1/databases/:id": view(),
  "GET /api/v1/databases/:id/health": view(),
  // Backups and restores (D3): administrators start them; the dump itself is content and needs a
  // technician; that backups and runs exist, and the restore guide (no secrets), everyone reads.
  "GET /api/v1/databases/connections/:id/runs": view(),
  "POST /api/v1/databases/:id/backup": configure(),
  "GET /api/v1/databases/:id/backups": view(),
  "POST /api/v1/databases/:id/restore": configure(),
  "GET /api/v1/databases/:id/backups/:backupId/download": operate(),
  // The globals hold the roles' password hashes: configuration work, like the credentials.
  "GET /api/v1/databases/connections/:id/globals": configure(),
  "GET /api/v1/databases/connections/:id/globals/:backupId/download": configure(),
  "GET /api/v1/databases/:id/backups/:backupId/restore-guide": view(),
  "GET /api/v1/file-shares": view(),
  "POST /api/v1/file-shares": configure(),
  "GET /api/v1/file-shares/settings": view(),
  "GET /api/v1/file-shares/restore-targets": operate(),
  "POST /api/v1/file-shares/test": configure(),
  "GET /api/v1/file-shares/installation-settings": view(PROVIDER),
  "PUT /api/v1/file-shares/installation-settings": configure(PROVIDER),
  "GET /api/v1/file-shares/:id": view(),
  "PATCH /api/v1/file-shares/:id": configure(),
  "DELETE /api/v1/file-shares/:id": configure(),
  "POST /api/v1/file-shares/:id/test": operate(),
  "GET /api/v1/file-shares/:id/source": operate(),
  "POST /api/v1/file-shares/:id/backup": operate(),
  "POST /api/v1/file-shares/:id/retire": configure(),
  "POST /api/v1/file-shares/:id/reactivate": configure(),
  "GET /api/v1/file-shares/:id/runs": view(),
  "GET /api/v1/file-shares/:id/runs/:runId": view(),
  "POST /api/v1/file-shares/:id/runs/:runId/cancel": operate(),
  "GET /api/v1/file-shares/:id/snapshots": view(),
  "GET /api/v1/file-shares/:id/browse": operate(),
  "GET /api/v1/file-shares/:id/search": operate(),
  "GET /api/v1/file-shares/:id/versions": operate(),
  "POST /api/v1/file-shares/:id/downloads": operate(),
  "GET /api/v1/file-shares/:id/downloads/:downloadId": operate(),
  "POST /api/v1/file-shares/:id/restores": operate(),
  "POST /api/v1/file-shares/:id/verify": operate(),
  "PUT /api/v1/file-shares/:id/quota": configure(),
  "POST /api/v1/file-shares/:id/repository-password": configure(),
  "PUT /api/v1/file-shares/:id/private-network-approval": configure(),
  "GET /api/v1/endpoints": view(),
  // The tenant's setting for automatic agent updates, and lifting a machine's own pause.
  "GET /api/v1/endpoints/removals": view(),
  "GET /api/v1/endpoints/capabilities": view(),
  "GET /api/v1/endpoints/agent-updates": view(),
  "PUT /api/v1/endpoints/agent-updates": configure(),
  "DELETE /api/v1/endpoints/agent-updates/machines/:id": configure(),
  "GET /api/v1/endpoints/agent-policy": view(),
  "PUT /api/v1/endpoints/agent-policy": configure(),
  "GET /api/v1/endpoints/tokens": view(),
  "POST /api/v1/endpoints/tokens": configure(),
  "DELETE /api/v1/endpoints/tokens/:tokenId": configure(),
  "GET /api/v1/endpoints/:id": view(),
  // The agent policy as it applies to one machine, read-only.
  "GET /api/v1/endpoints/:id/agent-policy": view(),
  "PATCH /api/v1/endpoints/:id": configure(),
  "POST /api/v1/endpoints/:id/revoke": configure(),
  "POST /api/v1/endpoints/:id/uninstall": configure(),
  "POST /api/v1/endpoints/:id/remove": configure(),
  // Only a `delete` removal can be cancelled, and that is the owners' (features/endpoints/routes.ts).
  "POST /api/v1/endpoints/:id/remove/cancel": own(TENANT),
  "POST /api/v1/endpoints/:id/tasks": operate(),
  "POST /api/v1/endpoints/:id/cancel": operate(),
  "POST /api/v1/endpoints/:id/update": configure(),
  "POST /api/v1/endpoints/:id/restore-test": operate(),
  "POST /api/v1/endpoints/:id/repository-password": configure(),
  "GET /api/v1/endpoints/:id/runs": view(),
  "GET /api/v1/endpoints/:id/runs/:runId": view(),
  "GET /api/v1/endpoints/:id/snapshots": view(),
  "GET /api/v1/endpoints/:id/snapshots/:snapshotId/immutability": view(),
  "GET /api/v1/endpoints/:id/browse": operate(),
  "POST /api/v1/endpoints/:id/downloads": operate(),
  "GET /api/v1/endpoints/:id/downloads/:downloadId": operate(),
  // Bare metal (preview): the card with the layout's summary, and the full manifest with the
  // machine's serial numbers only for those who configure machines.
  "GET /api/v1/endpoints/:id/baremetal": view(),
  "GET /api/v1/endpoints/:id/baremetal/layouts/:layoutId": configure(),
  // "Probe now" (docs/BAREMETAL.md 12.3): a check that restores a copy in the lab, like checking
  // a backup; nothing leaves the installation.
  "POST /api/v1/endpoints/:id/baremetal/probe": operate(),
  // Bare metal recovery (docs/BAREMETAL.md 9, 11): a code hands out the machine's repository
  // password to the ISO, a session reads all of its backups, a rebind token gives the machine a
  // new agent secret. All of it, and the ISO's download facts, is configuration work.
  "GET /api/v1/recovery-iso": configure(),
  "GET /api/v1/recovery-iso/file/:file": configure(),
  // What a storage node is set up from, and the copy of its ISO here (docs/STORAGE-NODE.md 9.1).
  "GET /api/v1/storage-node-installer": configure(),
  "POST /api/v1/storage-node-installer/fetch": configure(),
  "GET /api/v1/storage-node-installer/file/:file": configure(),
  "POST /api/v1/endpoints/:id/recovery-codes": configure(),
  "POST /api/v1/endpoints/:id/recovery-codes/:codeId/revoke": configure(),
  "POST /api/v1/endpoints/:id/recovery-codes/:codeId/extend": configure(),
  "GET /api/v1/endpoints/:id/recoveries": configure(),
  "GET /api/v1/endpoints/:id/recoveries/:recoveryId": configure(),
  "POST /api/v1/endpoints/:id/recoveries/:recoveryId/approve": configure(),
  "POST /api/v1/endpoints/:id/recoveries/:recoveryId/cancel": configure(),
  "PUT /api/v1/endpoints/:id/recoveries/:recoveryId/ssh-keys": configure(),
  "POST /api/v1/endpoints/:id/rebind-token": configure(),
  // The native SQL Server backup (W2a, docs/BAREMETAL-WINDOWS.md 5.1): reading the databases
  // and their backups is for every member; checking a backup (a restore under a temporary name
  // with CHECKDB) and the agent's sign-in check need a technician; a restore under a new name,
  // the restore script for another machine and the TDE confirmation are an administrator's, as
  // the tenant side asks for a tenant admin and the design for the role "Administrator".
  "GET /api/v1/endpoints/:id/sql": view(),
  "GET /api/v1/endpoints/:id/sql/databases/:databaseId/backups": view(),
  "POST /api/v1/endpoints/:id/sql/verify": operate(),
  "POST /api/v1/endpoints/:id/sql/inventory": operate(),
  "POST /api/v1/endpoints/:id/sql/restore": configure(),
  "GET /api/v1/endpoints/:id/sql/backups/:backupId/restore-script": configure(),
  "POST /api/v1/endpoints/:id/sql/databases/:databaseId/tde-confirm": configure(),

  // --- Webhooks --------------------------------------------------------------------
  "GET /api/v1/reports/catalog": view(),
  "GET /api/v1/reports/rules": view(),
  "POST /api/v1/reports/rules": configure(),
  "PATCH /api/v1/reports/rules/:id": configure(),
  "DELETE /api/v1/reports/rules/:id": configure(),
  "POST /api/v1/reports/rules/:id/test": operate(),
  "GET /api/v1/reports/deliveries": view(),
  "GET /api/v1/reports/deliveries/export": view(),
  "GET /api/v1/reports/matrix": view(),
  "PUT /api/v1/reports/matrix": configure(),
  "GET /api/v1/notifications": view(),
  "POST /api/v1/notifications/read": view(),
  "GET /api/v1/notifications/history": view(),
  // "All tenants": every tenant's notifications and alert deliveries, narrowed by the handler to
  // the tenants the member's team role covers (and the installation's own entries).
  "GET /api/v1/notifications/provider": view(LIST),
  "POST /api/v1/notifications/provider/read": view(LIST),
  "GET /api/v1/notifications/provider/deliveries": view(LIST),
  "GET /api/v1/notifications/provider/deliveries/export": view(LIST),
  // The installation-level entries alone, for a provider admin with no tenant open. The same
  // entries already reach every provider admin through the bell of any tenant they enter.
  "GET /api/v1/notifications/installation": view(NONE),
  "POST /api/v1/notifications/installation/read": view(NONE),
  "GET /api/v1/webhooks": view(),
  "GET /api/v1/webhooks/events": view(),
  "GET /api/v1/webhooks/:id": view(),
  "POST /api/v1/webhooks": configure(),
  "PATCH /api/v1/webhooks/:id": configure(),
  "DELETE /api/v1/webhooks/:id": configure(),
  "POST /api/v1/webhooks/:id/secret": configure(),
  "POST /api/v1/webhooks/:id/test": operate(),
  "GET /api/v1/webhooks/:id/deliveries": view(),
  "GET /api/v1/webhooks/:id/deliveries/export": view(),
  "GET /api/v1/webhooks/:id/deliveries/:deliveryId": view(),
  "POST /api/v1/webhooks/:id/deliveries/:deliveryId/redeliver": operate(),

  // --- Integration API paths a session can also reach (routes/v1.ts) --------------
  "GET /api/v1/status": view(PROVIDER),
  "GET /api/v1/objects": view(),
  "GET /api/v1/users": view(),
  "POST /api/v1/users/:id/protection": configure(),
};

/**
 * The rule builders of the table above, for extensions that register routes
 * of their own (extensions.ts `ApiExtension.providerRouteRules`).
 */
export const providerRule = {
  view,
  operate,
  configure,
  own,
  scope: { tenant: TENANT, provider: PROVIDER, list: LIST, none: NONE, byParam },
} as const;

/**
 * The rule for `key` (`METHOD /path` as registered): the core's table, else
 * what the extension that registered the route contributed; null for none.
 */
export function providerRouteRule(key: string): ProviderRouteRule | null {
  return PROVIDER_ROUTE_RULES[key] ?? extensionProviderRouteRule(key);
}

export type ProviderRouteDecision =
  | { allowed: true }
  | { allowed: false; reason: "role"; required: ProviderRole }
  | { allowed: false; reason: "scope" };

/**
 * Whether `access` may use `method` `routePath` (the registered pattern, e.g.
 * `/api/v1/tenants/:id`), with `params` the request's path parameters.
 * Owners pass every route, including one without a rule; everyone else
 * needs the route's rule and its tenant scope.
 */
export function decideProviderRoute(
  access: ProviderAccess,
  method: string,
  routePath: string,
  params: Readonly<Record<string, string | undefined>>,
): ProviderRouteDecision {
  if (access.role === "owner" && access.allTenants) {
    return { allowed: true };
  }
  const key = `${method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase()} ${routePath}`;
  if (PUBLIC_ROUTES.has(key)) {
    return { allowed: true };
  }
  const rule = providerRouteRule(key);
  if (!rule) {
    return access.role === "owner"
      ? { allowed: true }
      : { allowed: false, reason: "role", required: "owner" };
  }
  if (!providerRoleSatisfies(access.role, rule.min)) {
    return { allowed: false, reason: "role", required: rule.min };
  }
  if (access.allTenants) {
    return { allowed: true };
  }
  switch (rule.scope.kind) {
    case "provider":
      return { allowed: false, reason: "scope" };
    case "param": {
      const tenantId = params[rule.scope.param];
      return tenantId && providerMayEnterTenant(access, tenantId)
        ? { allowed: true }
        : { allowed: false, reason: "scope" };
    }
    default:
      // tenant: checked where the request enters the tenant; list: the
      // handler narrows the list; none: no tenant involved.
      return { allowed: true };
  }
}
