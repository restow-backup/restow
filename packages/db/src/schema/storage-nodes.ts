import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth.js";
import { secrets } from "./secrets.js";
import { storageTargets } from "./storage.js";
import { tenants } from "./tenants.js";

/**
 * Pairing a storage node with a tenant (docs/STORAGE-NODE.md, section 5). An admin starts it and
 * gets a code (the instance's address and a one-time token, valid for an hour). At the node,
 * `restow-store pair` redeems the code in two calls on the public route (apps/api
 * storage/node-pairing-routes.ts):
 *
 *   1. the node fetches this instance's public key (`clientPublicKey`); the private key was
 *      sealed into the tenant's secret store when the pairing started and never leaves it;
 *   2. the node signs a client certificate for that key with its own key, keeps its fingerprint as
 *      the one client it accepts, and sends it with its address and its own certificate. Restow
 *      connects to the node with both before it says yes (`pairedAt`).
 *
 * A paired node becomes a storage target when the admin saves it (`usedAt`, `targetId`); the
 * client secret moves to the target. The token is stored as a keyed hash only. A tenant table
 * (sql/rls.sql); the redemption looks the token up on the installation role, like
 * `pve_enrollment_tokens`, and writes on the tenant role.
 */
export const storageNodePairings = pgTable(
  "storage_node_pairings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    /** This instance's public key for the node (SPKI, PEM). */
    clientPublicKey: text("client_public_key").notNull(),
    /** Sealed `node_client` secret: the private key, and the certificate once paired. */
    clientSecretId: uuid("client_secret_id").references(() => secrets.id, {
      onDelete: "set null",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** What the node said about itself when it paired. */
    nodeUrl: text("node_url"),
    nodeCertificate: text("node_certificate"),
    nodeFingerprint: text("node_fingerprint"),
    nodeVersion: text("node_version"),
    nodeMinLockSeconds: integer("node_min_lock_seconds"),
    nodeTotalBytes: bigint("node_total_bytes", { mode: "number" }),
    nodeFreeBytes: bigint("node_free_bytes", { mode: "number" }),
    pairedAt: timestamp("paired_at", { withTimezone: true }),
    pairedFrom: inet("paired_from"),
    usedAt: timestamp("used_at", { withTimezone: true }),
    targetId: uuid("target_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("storage_node_pairings_hash_uq").on(t.tokenHash),
    index("storage_node_pairings_tenant_idx").on(t.tenantId, t.createdAt),
  ],
);

export type StorageNodePairing = typeof storageNodePairings.$inferSelect;

/**
 * What a storage node said about itself, every ten minutes while it is a target
 * (apps/worker storage-nodes.ts, docs/STORAGE-NODE.md section 11): the signed status as verified,
 * or why it could not be fetched. Kept 30 days, the history of the repository's node view and of
 * the forecast "full in N days". `findings` are the codes of what the sample found
 * (packages/core node-status.ts); a code not in the previous sample of the target is announced
 * (`storage.node_alert`). The status is stored without the node's bytes per area, which name
 * other tenants on a shared node. A tenant table (sql/rls.sql).
 */
export const storageNodeSamples = pgTable(
  "storage_node_samples",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    targetId: uuid("target_id")
      .notNull()
      .references(() => storageTargets.id, { onDelete: "cascade" }),
    sampledAt: timestamp("sampled_at", { withTimezone: true }).notNull(),
    ok: boolean("ok").notNull(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    status: jsonb("status").$type<Record<string, unknown>>(),
    usedBytes: bigint("used_bytes", { mode: "number" }),
    totalBytes: bigint("total_bytes", { mode: "number" }),
    findings: text("findings").array().notNull().default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("storage_node_samples_target_idx").on(t.targetId, t.sampledAt)],
);

export type StorageNodeSample = typeof storageNodeSamples.$inferSelect;
export type NewStorageNodeSample = typeof storageNodeSamples.$inferInsert;

/** Days a node sample is kept. */
export const STORAGE_NODE_SAMPLE_RETENTION_DAYS = 30;

/**
 * The emergency drills of a storage node (docs/STORAGE-NODE.md, section 13; apps/worker
 * storage-drills.ts). One row per run of a drill on a target: `queued` when an admin asked for it
 * ("Drill now"), then `passed`, `failed` (the node gave in) or `error` (the drill could not run),
 * with what the node answered at each step and how long it took. The worker runs each drill on
 * its schedule (the delete attempt weekly) and announces a failed run as `storage.node_alert`
 * (`drill_failed`). Kept two years, the record that the locks were tried. A tenant table
 * (sql/rls.sql).
 */
export const storageDrills = pgTable(
  "storage_drills",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    targetId: uuid("target_id")
      .notNull()
      .references(() => storageTargets.id, { onDelete: "cascade" }),
    /** `delete_attempt` (packages/core node-drill.ts), `server_lost` or `copy_instead`. */
    kind: text("kind").notNull(),
    /** `schedule` or `manual`. */
    trigger: text("trigger").notNull(),
    /** `queued`, `passed`, `failed`, `error` or `skipped` (nothing to read on the target). */
    status: text("status").notNull(),
    requestedBy: text("requested_by"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    /** What a reading drill reconstructed and hash-checked, in bytes (its rate with durationMs). */
    bytes: bigint("bytes", { mode: "number" }),
    /** [{ step, result, answer }] as the drill recorded them. */
    steps: jsonb("steps").$type<{ step: string; result: string; answer: string }[]>(),
    objectKey: text("object_key"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("storage_drills_target_idx").on(t.targetId, t.kind, t.createdAt)],
);

export type StorageDrill = typeof storageDrills.$inferSelect;
export type NewStorageDrill = typeof storageDrills.$inferInsert;

/** How long a drill's record is kept. */
export const STORAGE_DRILL_RETENTION_DAYS = 730;
