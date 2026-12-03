-- 0.6.0, databases D5 (docs/DATABASES.md 16 "D5" S4): an SQLite connection names one file or a
-- folder with the patterns of its files. A nullable column without a default and a check that
-- every existing row meets (null): nothing is rewritten.
--> statement-breakpoint
ALTER TABLE "database_connections" ADD COLUMN "path_patterns" text[];--> statement-breakpoint
ALTER TABLE "database_connections" ADD CONSTRAINT "database_connections_path_patterns_ck" CHECK ("database_connections"."path_patterns" IS NULL OR ("database_connections"."engine" = 'sqlite' AND cardinality("database_connections"."path_patterns") BETWEEN 1 AND 10));
