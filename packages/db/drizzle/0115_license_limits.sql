ALTER TABLE "license" ADD COLUMN "tenant_limit" integer;--> statement-breakpoint
ALTER TABLE "license" ADD COLUMN "license_id" text;--> statement-breakpoint
ALTER TABLE "license" ADD COLUMN "revision" integer;