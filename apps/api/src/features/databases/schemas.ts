import {
  DB_AUTH_METHODS,
  DB_EXECUTOR_KINDS,
  DB_HEALTH_MAX_INTERVAL_MINUTES,
  DB_HEALTH_MIN_INTERVAL_MINUTES,
  DB_MAX_INTERVAL_MINUTES,
  DB_MIN_INTERVAL_MINUTES,
  DB_MODES,
  dbSqlitePatternSchema,
} from "@restow/core";
import { z } from "zod";
import { isValidTimeZone } from "../tenants/schemas.js";

/**
 * Request bodies of /api/v1/databases (docs/DATABASES.md 9). A password is accepted, never
 * returned; it is at most 1024 characters and never trimmed (a leading space is part of it).
 */

const uuid = z.string().uuid();
const user = z.string().trim().min(1).max(128);
const password = z.string().max(1024);
const databaseName = z.string().trim().min(1).max(128);

export const executorSchema = z
  .object({
    kind: z.enum(DB_EXECUTOR_KINDS),
    endpointId: uuid.nullish(),
  })
  .strict()
  .refine((value) => (value.kind === "agent" ? Boolean(value.endpointId) : !value.endpointId), {
    message: "An agent executor names its machine; the server names none.",
    path: ["endpointId"],
  });

export const testConnectionSchema = z
  .object({
    address: z.string().max(1024),
    user: user.nullish(),
    password: password.nullish(),
    authMethod: z.enum(DB_AUTH_METHODS).default("password"),
    executor: executorSchema,
    allowUnencrypted: z.boolean().default(false),
    /** SQLite (D5, S4): the address is a folder; its files whose names match one of these. */
    pathPatterns: z.array(dbSqlitePatternSchema).min(1).max(10).nullish(),
  })
  .strict();
export type TestConnectionInput = z.infer<typeof testConnectionSchema>;

export const selectionSchema = z
  .object({
    mode: z.enum(["all", "selected"]),
    names: z.array(databaseName).max(1000).default([]),
    exclude: z.array(databaseName).max(1000).default([]),
  })
  .strict();

export const scheduleSchema = z
  .object({
    intervalMinutes: z.number().int().min(DB_MIN_INTERVAL_MINUTES).max(DB_MAX_INTERVAL_MINUTES),
    timeZone: z.string().trim().max(64).refine(isValidTimeZone, "Unknown time zone.").nullish(),
  })
  .strict();

export const createConnectionSchema = z
  .object({
    /** The test whose facts the connection takes (engine, address, executor, identity, certificate). */
    probeId: uuid,
    name: z.string().trim().min(1).max(120).nullish(),
    user: user.nullish(),
    password: password.nullish(),
    allowUnencrypted: z.boolean().default(false),
    mode: z.enum(DB_MODES).default("backup"),
    schedule: scheduleSchema.nullish(),
    selection: selectionSchema.nullish(),
  })
  .strict();
export type CreateConnectionInput = z.infer<typeof createConnectionSchema>;

export const updateConnectionSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    /** New credentials replace the stored ones (both or the password alone). */
    user: user.optional(),
    password: password.optional(),
    executor: executorSchema.optional(),
    /**
     * SQL Server's native backup with its own schedule (D5): sign in as the agent (`integrated`)
     * or with an SQL login (`password`, with `user` and `password`).
     */
    authMethod: z.enum(["integrated", "password"]).optional(),
    allowUnencrypted: z.boolean().optional(),
    mode: z.enum(DB_MODES).optional(),
    schedule: scheduleSchema.optional(),
    selection: selectionSchema.optional(),
    /** How often the executor checks the connection's health (8): 1 to 60 minutes. */
    healthIntervalMinutes: z
      .number()
      .int()
      .min(DB_HEALTH_MIN_INTERVAL_MINUTES)
      .max(DB_HEALTH_MAX_INTERVAL_MINUTES)
      .optional(),
    enabled: z.boolean().optional(),
    /**
     * SQL Server's native backup (D5): the staging folder (one per machine: it applies to all its
     * SQL Server connections; null: the agent's own) and the weekly check (CHECKDB).
     */
    sqlOptions: z
      .object({
        stagingDir: z
          .string()
          .trim()
          .max(240)
          // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
          .regex(/^[A-Za-z]:\\[^\u0000-\u001f]*$/, "a local folder such as E:\\SqlStaging")
          .nullable()
          .optional(),
        verify: z
          .object({
            enabled: z.boolean(),
            weekday: z.number().int().min(1).max(7),
            time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
            maxGiB: z.number().int().min(1).max(100_000),
            physicalOnly: z.boolean(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * Accept what a test of this connection found: its new TLS certificate or its new instance
     * (3.2, 3.3). Audited; the history of the old instance stays separate.
     */
    confirm: z
      .object({
        probeId: uuid,
        tls: z.boolean().default(false),
        instance: z.boolean().default(false),
      })
      .strict()
      .optional(),
  })
  .strict();
export type UpdateConnectionInput = z.infer<typeof updateConnectionSchema>;

export const idParamSchema = z.object({ id: uuid });
export const probeParamSchema = z.object({ probeId: uuid });
export const healthTaskParamSchema = z.object({ taskId: uuid });
