-- Restow — Row Level Security and append-only enforcement (PostgreSQL 16).
--
-- Drizzle Kit generates column/table DDL into ./drizzle but does not manage RLS
-- policies or triggers. This file is applied alongside the generated migrations
-- (the @restow/api migrate step runs the generated SQL and then this file, or a
-- copy of it is committed as a migration). It is idempotent.
--
-- Roles (provisioned right after this file by the migration step, src/roles.ts,
-- from the logins in DATABASE_URL and DATABASE_PROVIDER_URL, and the auth role
-- better-auth runs on, DATABASE_AUTH_URL or derived from those two; every
-- process refuses to start when its pools do not match this description):
--   * the application role (DATABASE_URL): NOSUPERUSER, NOBYPASSRLS, owns no
--     table, so it is SUBJECT to RLS. The API opens a transaction per request
--     and pins the tenant before any query:
--
--         BEGIN;
--         SET LOCAL app.tenant_id = '00000000-0000-0000-0000-000000000000';
--         -- ... queries; RLS restricts every row to this tenant ...
--         COMMIT;
--
--     SET LOCAL scopes the setting to the transaction, so a pooled connection
--     never leaks one tenant's id into the next request. A provider admin acting
--     on a tenant sets that tenant's id explicitly — never cross-tenant in one
--     query.
--   * the owner (DATABASE_MIGRATION_URL), which runs the migrations and nothing
--     else, and the installation role (DATABASE_PROVIDER_URL) with BYPASSRLS for
--     installation-level rows (providers, license, settings), provider-scoped
--     rows where tenant_id IS NULL (provider API keys, provider secrets, the
--     installation audit chain) and the lookups made before a tenant is known.
--     Provider access to tenant data goes through the audited restore/provider
--     path.
--
-- current_setting('app.tenant_id', true) returns NULL when unset (missing_ok),
-- and NULLIF(..., '') guards against an empty string so the ::uuid cast is safe.
-- When no tenant is pinned the predicate is NULL, so a request-scoped session
-- sees no rows until it sets app.tenant_id.

-- ---------------------------------------------------------------------------
-- The tenants table isolates on its own primary key (id), not tenant_id.
-- ---------------------------------------------------------------------------
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_self ON tenants;
CREATE POLICY tenant_isolation_self ON tenants
  USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- ---------------------------------------------------------------------------
-- Per-tenant policy template, applied uniformly to every table that carries a
-- tenant_id column. Tables whose tenant_id is nullable (users, user_roles,
-- audit_log, audit_anchor, secrets, api_keys, notifications, report_events,
-- report_deliveries) intentionally hide
-- their provider-scope (NULL) rows from a tenant-pinned session; those rows are
-- reached only via the BYPASSRLS provider role. Lookups that happen before a
-- tenant is known (API-key authentication, the provider team) run on that
-- role as well; the better-auth tables themselves carry no RLS.
--
-- Keep this list in sync with packages/db/src/schema: schema.test.ts fails when
-- a table with a tenant_id column is missing here, or when any other table is
-- not classified in TABLE_ACCESS (src/roles.ts).
--
-- Tables without a policy carry no tenant data, and the application role has
-- no grant on them (src/roles.ts TABLE_ACCESS): the installation-level ones
-- (providers, license, settings, service_heartbeats) belong to the installation
-- role, the better-auth tables (rate_limit, the auth rate-limit counters,
-- included) to the auth role, which better-auth runs on; the application role
-- reads only a user's id, name and e-mail address.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  target_table text;
  tenant_tables text[] := ARRAY[
    'tenant_keys',
    'tenant_contacts',
    'tenant_notification_recipients',
    'secrets',
    'users',
    'user_roles',
    'sources',
    'protected_objects',
    'snapshots',
    'packs',
    'pack_read_failures',
    'chunks',
    -- The per-snapshot mirror of 0.3.4 and earlier, until the worker has folded it into
    -- manifest_versions (src/manifest-versions.ts).
    'manifest_objects',
    'manifest_versions',
    'jobs',
    'job_progress',
    -- A job's keyed record beside its cursor (0.5.0, a restore's per-item progress).
    'job_cursor_entries',
    'item_failures',
    'restore_jobs',
    'verify_reports',
    'schedules',
    'storage_targets',
    'immutability_deferred_deletions',
    'storage_migrations',
    'storage_repository_repairs',
    -- restic repositories on copy targets (0.5.0, docs/STORAGE.md).
    'repository_copies',
    -- Persistent ids of restore points a promotion carried over to a copy (0.5.0).
    'restic_snapshot_origins',
    'audit_log',
    'audit_anchor',
    'archive_items',
    'archive_item_mailboxes',
    'archive_item_captures',
    'archive_anchor',
    -- Chain links of items deleted after their retention (0.5.0).
    'archive_chain_tombstones',
    -- Sealed records the deletion run still has to remove from storage (0.5.0).
    'archive_record_deletions',
    -- Archive capture from the mailbox (0.4.4, docs/ARCHIVE.md "Erfassungswege").
    'archive_capture_streams',
    'archive_capture_pending',
    -- What the capture could not take in (0.5.0).
    'archive_capture_gaps',
    'graph_subscriptions',
    'archive_forward_addresses',
    'retention_policies',
    'legal_holds',
    'api_keys',
    'webhooks',
    'webhook_deliveries',
    'notifications',
    'report_rules',
    'report_deliveries',
    -- Every event that reached the rules, for the provider's recipients (0.5.0).
    'report_events',
    -- A tenant's own branding (0.5.0, Service Provider).
    'tenant_branding',
    'import_uploads',
    'import_upload_segments',
    'mail_imports',
    'mail_exports',
    'endpoints',
    'endpoint_enrollment_tokens',
    'endpoint_runs',
    'endpoint_tasks',
    'endpoint_samples',
    'endpoint_reports',
    'endpoint_downloads',
    'endpoint_repository_locks',
    'endpoint_snapshot_flags',
    -- The layout manifests of whole machine backups (0.5.0, docs/BAREMETAL.md 14.2).
    'endpoint_layouts',
    -- Recovery codes and sessions of bare metal restores, and their logs (0.5.0, docs/BAREMETAL.md
    -- 9, 14.2). The exchange looks a code up by its hash on the installation role (before a tenant
    -- is pinned, like the agent's sign-in); everything after runs on the tenant role.
    'endpoint_recoveries',
    'endpoint_recovery_log',
    'endpoint_sql_databases',
    'endpoint_sql_backups',
    'backup_jobs',
    'backup_job_members',
    'run_samples',
    'pve_enrollment_tokens',
    'pve_clusters',
    'pve_nodes',
    'pve_jobs',
    'pve_guests',
    'pve_tasks',
    'pve_runs',
    'pve_run_blocks',
    'pve_snapshots',
    'pve_downloads',
    'warning_acknowledgements',
    -- Objects an admin confirmed as empty (0.4.9).
    'empty_confirmations',
    'file_shares',
    'file_share_runs',
    'file_share_run_items',
    'file_share_snapshots',
    'file_share_samples',
    'file_share_reports',
    'file_share_repository_locks',
    'file_share_downloads',
    'file_share_catalog',
    'restore_point_suspicions',
    -- Runs the size and space guard held, and its settings per tenant and object (0.5.0, #99).
    'run_size_holds',
    'run_size_settings',
    'run_size_runs',
    -- The daily size samples of the capacity page (0.5.0, apps/worker storage-samples.ts).
    'storage_samples',
    -- Who belongs to a Microsoft 365 group or a SharePoint site (0.5.0, #89).
    'directory_memberships',
    -- The module "Databases" (0.6.0, docs/DATABASES.md 9): connections, their databases and the
    -- connection tests. An agent's test is looked up by its id on the tenant role pinned to the
    -- agent's tenant, like its runs.
    'database_connections',
    'databases',
    'database_probes',
    -- Health checks of the connections (0.6.0 D2, docs/DATABASES.md 8): written by the API for an
    -- agent's samples and by the worker for the server's, on the tenant role.
    'database_health_samples',
    -- Backup and restore runs and the backups in each connection's repository (0.6.0 D3,
    -- docs/DATABASES.md 4.3, 5.5): written by the API for an agent and by the worker for the
    -- server, on the tenant role.
    'database_runs',
    'database_backups',
    -- Restore mode after restoring a database dump (0.5.0, src/restore-mode.ts): the database's
    -- progress per tenant, its comparison with each storage target, refused deletions, wrapped
    -- keys in storage that differ. Written on the installation pool.
    'storage_progress',
    'storage_progress_checks',
    'restore_mode_refusals',
    'key_mirror_findings',
    -- Read and written only by the installation role (packages/db roles.ts);
    -- the policy is a second line should the tenant role ever be granted it.
    'provider_member_tenants',
    -- The monthly billing close (0.6.0, ee/api billing-close): installation role only, like
    -- provider_member_tenants; the policy is the second line.
    'billing_samples',
    'billing_period_tenants',
    'billing_corrections',
    -- Pairing a storage node (0.7.0, docs/STORAGE-NODE.md 5): the node redeems its code on the
    -- installation role (a lookup by hash, like pve_enrollment_tokens); writes on the tenant role.
    'storage_node_pairings',
    -- What a storage node said about itself (0.7.0 N3): written by the worker on the tenant role.
    'storage_node_samples',
    -- The emergency drills of a storage node (0.7.0 N6): written by the worker and the api on the
    -- tenant role.
    'storage_drills'
  ];
BEGIN
  FOREACH target_table IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', target_table);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', target_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', target_table);
    EXECUTE format(
      $policy$
        CREATE POLICY tenant_isolation ON %I
          USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
          WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
      $policy$,
      target_table
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Append-only / immutable enforcement.
-- The audit log is append-only: a trigger raises on any UPDATE or DELETE so no
-- one — not even an admin — can rewrite history. The same guard protects the
-- immutable archive items and both hash-chain anchor tables (see docs/ARCHIVE.md,
-- archive immutability). Expired archive items are removed only by the retention run,
-- which must run as the BYPASSRLS provider role.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION restow_forbid_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only: % is not allowed',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();

DROP TRIGGER IF EXISTS audit_anchor_append_only ON audit_anchor;
CREATE TRIGGER audit_anchor_append_only
  BEFORE UPDATE OR DELETE ON audit_anchor
  FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();

DROP TRIGGER IF EXISTS archive_items_append_only ON archive_items;
CREATE TRIGGER archive_items_append_only
  BEFORE UPDATE ON archive_items
  FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();

-- An item's mailbox assignments are only ever added; they leave with their item or mailbox.
-- Guarded: the migration tests apply this file to databases of older versions without the table.
DO $$
BEGIN
  IF to_regclass('public.archive_item_mailboxes') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS archive_item_mailboxes_append_only ON archive_item_mailboxes;
    CREATE TRIGGER archive_item_mailboxes_append_only
      BEFORE UPDATE ON archive_item_mailboxes
      FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();
  END IF;
END $$;

-- Further captures of an archived mail are evidence next to the chain: only ever added.
DO $$
BEGIN
  IF to_regclass('public.archive_item_captures') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS archive_item_captures_append_only ON archive_item_captures;
    CREATE TRIGGER archive_item_captures_append_only
      BEFORE UPDATE ON archive_item_captures
      FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();
  END IF;
END $$;

-- The chain links of deleted items stay for good (0.5.0, docs/ARCHIVE.md "Löschkonzept").
DO $$
BEGIN
  IF to_regclass('public.archive_chain_tombstones') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS archive_chain_tombstones_append_only ON archive_chain_tombstones;
    CREATE TRIGGER archive_chain_tombstones_append_only
      BEFORE UPDATE OR DELETE ON archive_chain_tombstones
      FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();
  END IF;
END $$;

DROP TRIGGER IF EXISTS archive_anchor_append_only ON archive_anchor;
CREATE TRIGGER archive_anchor_append_only
  BEFORE UPDATE OR DELETE ON archive_anchor
  FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();

-- A closed month of the billing close (0.6.0) and its corrections never change: a correction is
-- a row of its own (docs/ARCHITECTURE.md, "Monatsabschluss der Abrechnung"). Guarded like the
-- ones above.
DO $$
BEGIN
  IF to_regclass('public.billing_periods') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS billing_periods_append_only ON billing_periods;
    CREATE TRIGGER billing_periods_append_only
      BEFORE UPDATE OR DELETE ON billing_periods
      FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.billing_period_tenants') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS billing_period_tenants_append_only ON billing_period_tenants;
    CREATE TRIGGER billing_period_tenants_append_only
      BEFORE UPDATE OR DELETE ON billing_period_tenants
      FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.billing_corrections') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS billing_corrections_append_only ON billing_corrections;
    CREATE TRIGGER billing_corrections_append_only
      BEFORE UPDATE OR DELETE ON billing_corrections
      FOR EACH ROW EXECUTE FUNCTION restow_forbid_mutation();
  END IF;
END $$;
