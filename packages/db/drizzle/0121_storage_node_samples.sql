CREATE TABLE "storage_node_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	"ok" boolean NOT NULL,
	"error_code" text,
	"error_message" text,
	"status" jsonb,
	"used_bytes" bigint,
	"total_bytes" bigint,
	"findings" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "storage_node_samples" ADD CONSTRAINT "storage_node_samples_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_node_samples" ADD CONSTRAINT "storage_node_samples_target_id_storage_targets_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."storage_targets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "storage_node_samples_target_idx" ON "storage_node_samples" USING btree ("target_id","sampled_at");