-- Search by name across backups (docs/GLOBAL-SEARCH.md, S2): a trigram index on the names of the
-- mirrored manifest entries of Microsoft 365 and IMAP objects, where the pg_trgm extension can be
-- created (migration 0035 creates it for the file share catalog already). Without the extension
-- the search reads the rows of the viewer's tenants instead: slower, but correct.
-- Building the index reads every row of manifest_versions once; on a large installation this
-- migration takes a while, and writes to the table wait meanwhile (docs/UPDATING.md).
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN insufficient_privilege OR undefined_file OR feature_not_supported THEN
    RAISE NOTICE 'pg_trgm is not available; the search across backups reads without an index';
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS "manifest_versions_name_trgm_idx" ON "manifest_versions" USING gin (lower("name") gin_trgm_ops)';
  END IF;
END $$;
