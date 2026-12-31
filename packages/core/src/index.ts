/**
 * @restow/core — the open storage format and the engines built on it.
 *
 * Content-defined chunking, per-tenant crypto, the encrypted pack store, snapshot
 * manifests, storage backends and the Microsoft Graph client form the integrity
 * core of Restow; the format they define is documented in docs/ARCHITECTURE.md and
 * must be readable by the standalone restore in packages/cli.
 *
 * On top of it sit the engine framework (job contract, chunk writer/reader,
 * snapshot assembly), the Entra and directory layers, the backup and restore
 * engines per source kind, the recovery-readiness proof (verify, scrub), the
 * schedule model (cron, cadence, presets, recommended set) and the usage
 * figures. Each area keeps its public surface in its own index.ts.
 */

// Archive: journal parsing, write-once item store, hash chain, retention math
export * as archive from "./archive/index.js";
// Audit log hash chain (the math; each app owns its own storage)
export * from "./audit-chain.js";
// Backup engines
export * from "./backup/exchange/index.js";
export * from "./backup/groups/index.js";
export * from "./backup/imap/index.js";
export * from "./backup/onedrive/index.js";
export * from "./backup/sharepoint/index.js";
// Backup jobs: schedules, the configuration written to machines, the migration, job retention
export * from "./backup-jobs/index.js";
// Calendar series: the occurrences of a backed-up series, for the restore explorer
export * from "./calendar/index.js";
export * from "./chunker.js";
export * from "./chunkId.js";
// Storage format
export * from "./crypto.js";
// Databases: address, engine detection, rights matrix, identity, network protection (docs/DATABASES.md)
export * from "./databases/index.js";
export * from "./directory/index.js";
// Endpoint backup: the agent contract, the restic REST endpoint, restic on the server
export * from "./endpoints/index.js";
// Engine framework
export * from "./engine/index.js";
export * from "./entra/index.js";
// Failure explanations: classified causes, redaction, what to do
export * from "./failures/index.js";
export * from "./file-shares/index.js";
// Microsoft Graph, Entra and the directory
export * from "./graph/index.js";
export * from "./keyprovider.js";
// Mail file import and export: readers, staging store, import engine, export writers
export * as mailfiles from "./mailfiles/index.js";
export * from "./manifest.js";
// Outbound connections to tenant-configured hosts
export * from "./net/index.js";
export * from "./pack.js";
// Proxmox VE guests: block maps of VM disks, restore point manifests (docs/PROXMOX.md)
export * from "./pve/index.js";
// Ransomware detection on backups: signals, signatures, baselines (docs/RANSOMWARE.md)
export * from "./ransomware/index.js";
// Release files, the release signature and the recovery ISO (docs/BAREMETAL.md 8.5)
export * from "./release/index.js";
export * from "./reports/index.js";
// Restore engines
export * from "./restore/index.js";
// Backup snapshot retention (tiered keep rule, presets, run planning)
export * from "./retention/index.js";
// The size and space guard of backup runs (#99, docs/STORAGE.md "Unusually large runs")
export * from "./run-size/index.js";
// Schedules
export * from "./schedule/index.js";
// Sealing of the encrypted secret store (installation key, row binding)
export * from "./secret-seal.js";
// Storage targets
export * from "./storage/backend.js";
export * from "./storage/copy.js";
export * from "./storage/deletion-guard.js";
export * from "./storage/factory.js";
export * from "./storage/guided-drill.js";
export * from "./storage/immutability.js";
export * from "./storage/installation-default.js";
export * from "./storage/local.js";
export * from "./storage/node.js";
export * from "./storage/node-access-code.js";
export * from "./storage/node-drill.js";
export * from "./storage/node-status.js";
export * from "./storage/progress-marker.js";
export * from "./storage/restore-mode-guard.js";
export * from "./storage/s3.js";
export * from "./storage/s3-retry.js";
export * from "./storage/transfer.js";
export * from "./storage/write-once.js";
// Usage figures: the rule for counting protected mailboxes
export * from "./usage/mailboxes.js";
// Recovery readiness
export * from "./verify/index.js";
