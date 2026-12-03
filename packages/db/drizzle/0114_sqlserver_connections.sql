-- 0.6.0, databases D5 (docs/DATABASES.md 16 "D5 SQL Server"): SQL Server's native backup moves into
-- the module. A connection per machine and instance (`instance`, `sql_options`, the sign-in
-- `integrated`), and a backup of the module's own schedule names its database run. Nullable columns
-- without a default and checks every existing row meets: nothing is rewritten. The jobs' `sql`
-- settings turn into connections in the API (with the machine's SQL inventory), not here.
--> statement-breakpoint
ALTER TABLE "database_connections" DROP CONSTRAINT "database_connections_auth_ck";--> statement-breakpoint
ALTER TABLE "database_connections" ADD COLUMN "instance" text;--> statement-breakpoint
ALTER TABLE "database_connections" ADD COLUMN "sql_options" jsonb;--> statement-breakpoint
ALTER TABLE "endpoint_sql_backups" ADD COLUMN "database_run_id" uuid;--> statement-breakpoint
ALTER TABLE "endpoint_sql_backups" ADD CONSTRAINT "endpoint_sql_backups_database_run_id_database_runs_id_fk" FOREIGN KEY ("database_run_id") REFERENCES "public"."database_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "database_connections_instance_uq" ON "database_connections" USING btree ("executor_endpoint_id",lower("instance")) WHERE "database_connections"."instance" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "database_connections" ADD CONSTRAINT "database_connections_instance_ck" CHECK ("database_connections"."instance" IS NULL OR ("database_connections"."engine" = 'sqlserver' AND "database_connections"."executor_kind" = 'agent'));--> statement-breakpoint
ALTER TABLE "database_connections" ADD CONSTRAINT "database_connections_sql_options_ck" CHECK ("database_connections"."sql_options" IS NULL OR "database_connections"."instance" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "database_connections" ADD CONSTRAINT "database_connections_auth_ck" CHECK ("database_connections"."auth_method" IN ('password', 'socket') OR ("database_connections"."auth_method" = 'integrated' AND "database_connections"."instance" IS NOT NULL));
