ALTER TYPE "public"."storage_target_kind" ADD VALUE 'node';--> statement-breakpoint
CREATE TABLE "storage_node_pairings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"client_public_key" text NOT NULL,
	"client_secret_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"node_url" text,
	"node_certificate" text,
	"node_fingerprint" text,
	"node_version" text,
	"node_min_lock_seconds" integer,
	"node_total_bytes" bigint,
	"node_free_bytes" bigint,
	"paired_at" timestamp with time zone,
	"paired_from" "inet",
	"used_at" timestamp with time zone,
	"target_id" uuid,
	"revoked_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "storage_node_pairings" ADD CONSTRAINT "storage_node_pairings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_node_pairings" ADD CONSTRAINT "storage_node_pairings_client_secret_id_secrets_id_fk" FOREIGN KEY ("client_secret_id") REFERENCES "public"."secrets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_node_pairings" ADD CONSTRAINT "storage_node_pairings_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "storage_node_pairings_hash_uq" ON "storage_node_pairings" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "storage_node_pairings_tenant_idx" ON "storage_node_pairings" USING btree ("tenant_id","created_at");