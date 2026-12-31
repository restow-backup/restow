# Changelog

All notable changes to Restow are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Restow uses SemVer
from 1.0.0; before that, this file starts fresh at 0.1.0, the first public
release. Earlier internal iterations (0.300.0 to 0.304.0) built the features
this release describes but were never published and cannot be upgraded to this
release (see Breaking Changes); their history stays in the maintainer's
private repository.

## [Unreleased]

### Added

- Command palette (Ctrl+K, on macOS Cmd+K): a provider admin now finds protected objects and
  machines in every tenant the provider team role covers, not only in the active tenant. Each hit
  names its tenant; choosing it switches to that tenant and opens the object on its protection
  page or the machine's page. A member limited to some tenants finds only in those. Only names,
  addresses and host names are searched (`GET /api/v1/search/palette`, docs/ARCHITECTURE.md).
- Search by name across backups in the command palette: from three characters on it finds mails
  (by subject), attachments, files, folders, events and contacts in the backups of Microsoft 365
  and IMAP objects, and files of file shares, as the newest version of each path that a restore
  point still holds, also when the source deleted it. Choosing a hit opens the restore explorer
  at that restore point with the entry selected (a file share's hit opens its restore points).
  Provider admins search every tenant their provider team role covers; everyone else the active
  tenant, an end user their own mailbox and OneDrive only. Every search with hits is recorded in
  the audit log of each tenant it found something in (`snapshot.searched`, view
  `global_search`). Only names and paths are searched, never contents
  (`GET /api/v1/search/backups`, `GET /api/v1/search/tenant/backups`, docs/GLOBAL-SEARCH.md S2).

- Storage node (docs/STORAGE-NODE.md, milestones N1 and N2; docs/STORAGE.md "Storage nodes"): a
  third kind of repository next to a directory and a bucket. The node's service `restow-store`
  keeps backup data on its own disks and enforces its rules itself. An object under lock is
  neither overwritten nor deleted, backup data is locked for at least the minimum lock (30 days
  unless set otherwise) even when the server sends no date, and a lock date only grows. So the
  data holds even against someone with full access to the Restow server. The node is reached over
  HTTPS only, with certificates both sides keep, so no public certificate or domain is needed.
  - Pairing: Repositories > Add > Storage node shows a one-time code as a command for the node
    (`restow-store pair`, or `RESTOW_STORE_PAIR_CODE` for a container). The node checks Restow's
    key against the code and signs Restow's client certificate. Restow connects to the node
    before it says yes, then the node is saved with a name and a role. Restow's private key
    never leaves Restow.
  - A node counts as storage with Object Lock in COMPLIANCE mode, also for the archive.
  - Restore without the server: `restow-store emergency-access` makes a read-only access, kept
    with the master key, and `restow-restore --storage node:<file>` reads backups directly from
    the node.
  - Its own image, `ghcr.io/restow-backup/restow-store` (amd64 and arm64, signed like the
    others), with `deploy/storage-node/docker-compose.yml`. A node in a container or run as a
    program is separate storage: its locks hold against Restow, not against its own host, and
    Restow shows it like GOVERNANCE. Only the planned appliance counts as COMPLIANCE.
  - Its own clock: the node follows the system clock forward by at most an hour a day. A larger
    jump waits for `restow-store clock confirm`, and every lock holds until then.
  - Watched by Restow: every ten minutes the node's status, signed with its key and checked
    against the paired certificate. The repository card shows how the node runs, space, locks,
    its clock, the last write and its mail, with a link to its status page. A new finding is
    announced once as `storage.node_alert`:
    - space at 80 and 90 percent, or full in less than 14 days;
    - a clock jump waiting for confirmation, or a time more than 10 minutes off;
    - refused certificates;
    - a status that does not verify;
    - no answer twice in a row.
  - Its own mail, also when Restow has gone silent. It mails when:
    - its space runs short;
    - Restow has not contacted it for a day, or has written no backup data for three days;
    - a clock jump waits for confirmation;
    - certificates are refused.

    Each event is mailed once and reminded daily; `restow-store mail test` sends a test mail.
  - Its own read-only status page: HTTPS, its own read password, a lockout after failed tries,
    optionally limited to networks, with `/status.json` and `/metrics`.
  - The parts of the appliance before its ISO build (N4, docs/STORAGE-NODE.md 7 and 8):
    - the data pool on btrfs (RAID1, RAID10 from four disks), with a monthly scrub, SMART tests,
      hourly snapshots and the replacement of a disk; its findings reach Restow and the node's
      mail. The care runs as `restow-store maintain` with root in a unit of its own; the
      service reads its status and keeps running without root;
    - `restow-node-console`, the console on the first terminal: a menu with no shell, its own
      password with a growing wait after wrong tries, every change to disks shown as its plan
      and confirmed, and a reset that waits seven days and can be cancelled;
    - the hardening files in `integrations/storage-node` (systemd sandbox of the service, masked
      logins and rescue shells, kernel settings, AppArmor profiles, firewall), checked in the CI;
    - its disk image (`integrations/storage-node/build.sh`): a read-only root under dm-verity in
      one kernel image, started by shim and systemd-boot, with a second slot for updates. The
      CI builds it and starts it in QEMU: the pool made at the console, a restart, a restart
      with a disk missing. A pool with a missing disk is mounted degraded after waiting up to
      90 seconds for it, so the node keeps running and reports the disk;
    - its installer ISO: it starts under Secure Boot on usual machines (shim, GRUB and kernel
      as Debian signs them), shows the fingerprint of the Secure Boot key and wants its start
      typed, writes the appliance onto the system disk and checks it, and prepares the key's
      enrolment with a one-time password typed at the next start. The CI installs from it
      under Secure Boot and starts the installed node;
    - the console's status shows whether the service runs, and when not, its last log lines;
    - releases sign its kernel image for Secure Boot with a key of its own (RSA, as shim
      requires), kept next to the release key: `sign-agent.sh --keygen-secureboot` makes it,
      `sign-agent.sh --uki` signs a release's UKI only when it equals the one rebuilt by
      `rebuild-iso.sh`, and the release builds the installer ISO with the detached signature
      twice, installs it under Secure Boot and lists it in `agent-SHA256SUMS`. A release has a
      storage node once `integrations/storage-node/secureboot.crt` is committed.
  - "How to set up a node" in the pairing dialog: the appliance's installer ISO of this release
    (Business and up, gate `storageNode.appliance`) with the SHA-256 from the release's signed
    checksums, which the server checks against its release key, the links to the GitHub release
    and the commands to check it; and the container's compose file pinned to the release's image
    and its digest, as a download. Both say to compare the release key's fingerprint outside the
    instance (`GET /api/v1/storage-node-installer`). The release notes publish the storage node
    image's digest as a `restow-store:` line, which the update feed now reads.
  - The appliance's ISO can be kept on the instance as well: "Keep a copy here" queues one pass
    of the worker (`endpoint-node-installer`, never on a schedule), which downloads the ISO like
    the recovery ISO (resumable, 1 GiB reserve) into `RESTOW_NODE_ISO_STORE_DIR` (default
    `/data/node-iso`) and keeps it only with the SHA-256 of the release's signed checksums; the
    page shows the progress and offers the checked copy. Without internet, the ISO goes into the
    store's `import/` folder.
  - Updates A/B of the appliance: the node fetches the newest release itself (never from
    Restow), checks the release's signed checksums with the release key compiled into it, writes
    the new system into its other slot and reads it back, and adds its kernel image to the boot
    menu with three tries. It restarts into it in a restart window (03:30 by default; another
    time or off at the console), marks it good after a clean start, and otherwise falls back to
    the version that ran before after three tries and does not try that version again. The
    console's "Updates" menu shows the state, looks and restarts now, and takes a mirror of the
    release page for nodes without internet. A start that fails in the initrd now restarts
    (`rd.emergency=reboot`) instead of waiting.
    Releases list the parts of an update next to the installer ISO under `node/` in
    `agent-SHA256SUMS`, only when both builds made the same five files; `sign-agent.sh` takes
    `--node-sha256` (one hash over these lines, printed by `rebuild-iso.sh`) instead of
    `--node-iso-sha256`. The node reports its update state in its signed status: the repository
    card shows a waiting version, a failed look and a fallback, and a fallback raises an alert.
  - The node writes its identity and its list of paired servers so that a power cut right
    after cannot lose them. The appliance's console also flushes the new owner of the files it
    hands to the service: a power cut within half a minute after pairing or an emergency access
    left `clients.json` to root, and the service did not start again.
  - The first emergency drill (docs/STORAGE-NODE.md 13): the **delete attempt**. Once a week,
    and on "Drill now" at the repository card, Restow writes a drill object with a lock of two
    days under `restow-drills/` on every storage node and tries with its own access to delete
    it, overwrite it and shorten its lock; the node must refuse all three and the object must
    stay as it was. These requests go past Restow's own deletion guards, which would otherwise
    stop them before the node is asked, but only for keys under `restow-drills/`. The card shows
    the last run, what the node answered and how long it took. Runs are kept two years
    (`storage_drills`, migration `0122`); drill objects whose lock ended are removed at the next
    run.
  - Two reading emergency drills for every storage target of a tenant (docs/STORAGE.md,
    "Emergency drills"): once a month, and on "Drill now", **server lost** reads a restore point
    from the primary alone and **copy instead of the primary** from each copy, the way
    restow-restore does without the server: the keys unwrapped from the target with the master
    key, the restore point found by listing, up to 50 objects (256 MB) reconstructed and
    hash-checked, nothing from the database. They index only the packs the restore point names,
    from the packs' indexes alone (`ChunkStore.buildFromIndexes`, two range reads per pack), and
    run in their own queue (`endpoint-storage-drill`, hourly). The card shows how much was read
    and how long it took.
  - The drill **whole object**, once a quarter and on "Drill now" on the primary: the largest
    protected object of each tenant up to `RESTOW_DRILL_MAX_BYTES` (20 GB) restored in full from
    its latest restore point into `RESTOW_DRILL_DIR` on the worker, every file hash-checked, the
    copy deleted; the card shows the size and the time it took. It checks the free space first.
    For now the chunk store (mailboxes, OneDrive, SharePoint, IMAP, file shares); whole machines
    are restored by the boot probe.
  - Three **guided drills** on storage nodes, each due every six months (docs/STORAGE.md,
    "Guided drills"; a hint with its button on the repository card until it passed): **new
    instance** (the node read with the emergency access alone from a drill environment),
    **disk failure** (the appliance: a disk pulled and replaced) and **silence** (a node that is
    a copy is not contacted for its threshold of silence plus an hour; the node must mail it).
    The card lists the steps, checks what it sees in the node's status by itself and records what
    the admin confirms; a run not finished in 14 days ends as an error. During a silence the copy
    is left out of every write, read, check and sample (`storage_targets.paused_until`,
    migration `0123`), and retention and garbage collection of the tenant wait.
  - `restow-restore list`: the tenants on a storage with their number of restore points, and with
    `--tenant` (and `--key`) a tenant's restore points with date and source: the keys for
    `--manifest`, without the database.
  - The storage node reports the last read with the emergency access
    (`interface.lastReaderContact`), its threshold of silence and when it last mailed each kind
    of event (`mail.silenceHours`, `mail.lastSentByEvent`). The appliance scrubs a degraded pool
    as soon as it is whole again, instead of at the next monthly scrub.
  - The appliance's service checks at every start, in its own sandbox, that it cannot write
    outside its data area (a file in every mount point and in the system's directories; its
    state, programs, kernel switches and disks opened for writing). If it can, the node reports
    the finding `confinement_broken` (an error, also by its own mail), `/v1/state` says
    `confined: false` and Restow shows its locks as GOVERNANCE instead of immutable. The boot
    checks in QEMU require that nothing is writable and scan every TCP and UDP port over IPv4 and
    IPv6 from a network of their own: only 8443 answers, and 8444 once the status page is on
    (NODE-018).
  - Every drill announces a failure every time as the new event `storage.drill_alert`
    ("Emergency drill of a storage target failed", `details.code` `drill_failed` and
    `details.drill`), as an error; a drill that could not be made (`drill_error`, a warning) once
    per episode.
  - The emergency access as a code to write down: 14 groups of four characters
    (`restow-store emergency-code`, item 6 of the appliance's console), with the key to read
    with and a check of the node's certificate. `restow-restore --storage node:https://<node>:8443`
    asks for it (or reads `RESTOW_NODE_ACCESS_CODE`), checks that the node is the one the code
    belongs to and reads with it. The node knows such a reader by its public key only. Before,
    the appliance's console showed the access file (about 2 KB of certificates and a key) on the
    screen, which could not be copied by hand. The console now also writes the access file onto
    a USB stick with FAT on request (the hardening no longer blocks the USB storage drivers, which
    the node now loads at boot; nothing is mounted by itself, the console mounts the stick without
    running anything from it and unmounts it right after), and withdraws
    every emergency access with `REVOKE`.

### Changed

- README: the status names the production use of Microsoft 365 backup (single-item restores
  from mailboxes and OneDrive) and what has not been exercised in production yet.
- docs/SIZING.md and docs/ARCHITECTURE.md no longer call failover to a second server "in
  development": there is none yet, only a design draft; after losing the main host the way back
  is the restore of the database backup onto a new host.
- docs/STORAGE-NODE-GUIDE.md covers the appliance: what the machine needs, installing under
  Secure Boot, the console menu, disks and updates. The appliance is no longer called planned.
- The claims register (docs/CLAIMS.md) has a section for storage nodes (NODE): 20 claims, 19 of
  them with their tests (the locks, the clock, pairing, emergency access, the signed status, the
  node's mail, the status page, the console and installer without a shell, Secure Boot, signed
  updates and the fallback, the checked ISO, a degraded pool, the emergency access at the
  appliance's console, the weekly delete attempt). That the appliance answers only on
  its two ports and that the service cannot write outside its data is stated without a test yet.

### Fixed

- Jobs that waited for good: a job whose queue entry was removed before any worker took it (the
  queue's retention ran out, or the queue was purged) said "waiting" forever. The worker's check for
  left-behind jobs now ends such a job as failed with the explanation "The job was never started"
  (`job.dropped`), announces it like any failed job and says where to look. The next scheduled run
  backs up again. Migration `0118` adds a partial index for that check.
- Audit log test: the check that a tenant administrator's export holds no prices looked for
  "7.77" anywhere and failed when a timestamp held those digits (`…47.779Z`); it now looks for
  the prices as numbers of their own.

### Security

- Dependencies: domutils 4.1.2 (GHSA-42h4-gpjh-8xhf, GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762,
  GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp, GHSA-67qx-9g9r-35qr) and es-toolkit 1.53.1 or later
  (GHSA-mc5p-3gj7-h877), via pnpm overrides. domutils 3 has no fix; the mail parser's HTML
  conversion now loads domutils 4 as well, which works on Node.js 22.

### Upgrade Notes

- Four migrations: `0118` adds a small partial index on `jobs`; `0120` adds the storage kind
  `node` and the table of storage node pairings; `0121` the table of storage node samples; `0119`
  creates the `pg_trgm`
  extension where it can (it does already for file shares since `0035`) and a trigram index on the
  names in `manifest_versions` for the search across backups. Building that index reads the table
  once: on an installation with many millions of backed-up items the update takes some minutes
  longer, and backups wait meanwhile as during every update with migrations. Without `pg_trgm` the
  search works without the index, more slowly.

## [0.6.4] - 2026-12-18

Beta release.

### Summary

Restow 0.6.4 brings the changes of 0.6.3, which was never published: its release checks
failed on the build machines' SQL Server tests, not on Restow. Updating from 0.6.2 gets the
capacity map changes listed under 0.6.3. Nothing needs attention beyond updating.

### Breaking Changes

None. The integration API contract stays at 1.11.0.

### Added

None beyond 0.6.3.

### Changed

None beyond 0.6.3.

### Fixed

- Release checks: the SQL Server Express job on Windows named 2022 installed SQL Server 2025,
  since Microsoft's download link for 2022 now forwards to 2025. It now downloads the 2022 and
  2019 installers by their own address and checks the version before and after the setup. On
  build machines whose C: drive has sectors larger than SQL Server supports (the 0.6.3 release
  run failed on one), the test instances go to D: (docs/BAREMETAL-WINDOWS.md 5.1.1).
- Release checks: the SQL Server test started its probe service and waited for it to run; a
  short probe could finish first, which counted as a failed start (the 2019 job of the 0.6.3
  release run). The test now starts the service and waits for it to stop. A test of the agent's
  "only on AC power" setting waits for the agent's decision instead of a fixed 400 ms.

### Security

Nothing new.

### Upgrade Notes

From 0.6.2: new images; the agents of machines, the Proxmox VE nodes and the recovery ISO
change only in their version. The `docker-compose.yml` of 0.5.2 stays, and there is no database
migration. Read the 0.6.3 section for what changes in the web interface.

### Known Issues

- The known issues of 0.6.0 still apply.

### Verification

To be filled by the release pipeline.

## [0.6.3] - 2026-12-18

Beta release. Not published: its release checks failed (see 0.6.4), and 0.6.4 brings its
changes.

### Summary

Restow 0.6.3 lets the capacity map use the window's height, shows the server's real CPU use
instead of a load that stayed near 100 %, and its tenant picker shows how each tenant stands:
errors, attention, running or quiet, errors first. Nothing needs attention beyond updating.

### Breaking Changes

None. The integration API contract stays at 1.11.0.

### Added

- The capacity map's tenant picker shows how each tenant stands, with the map's marks: in error
  (a backup's latest run in the last 48 hours failed, a target reports an error, or a copy
  failed), needing attention (a target full within 90 days, copies behind), running or quiet.
  It lists the tenants with errors first and counts the tenants per state beside "All tenants"
  (docs/STORAGE.md, "Capacity map").

### Changed

- The capacity map uses the window's height: on a screen at least 768 pixels wide it reaches
  down to the bottom of the window and fits the whole map into it, instead of stopping at the
  map's own height. A narrower screen keeps the map's own height, so a swipe still scrolls the
  page (docs/STORAGE.md, "Capacity map").

### Fixed

- The capacity map showed the server's CPU at or near 100 % most of the time. It divided the
  load average by the CPUs, and Linux counts the processes waiting for a disk or the network in
  the load; a backup host waits on them most of the time. Workers now report how busy the CPUs
  were between two heartbeats, and the map shows that (docs/STORAGE.md, "Capacity map").

The release checks no longer fail on two causes outside Restow: the test
stacks publish their ports below Linux's ephemeral range (an outgoing connection held one of
them during the 0.6.2 release run), and a third-party package source of the build machines
answering 403 no longer stops the installation of the tools the checks need (docs/CI.md).

### Security

Nothing new.

### Upgrade Notes

New images; the agents of machines, the Proxmox VE nodes and the recovery ISO change only in
their version. The `docker-compose.yml` of 0.5.2 stays, and there is no database migration.

### Known Issues

- The known issues of 0.6.0 still apply.

### Verification

To be filled by the release pipeline.

## [0.6.2] - 2026-12-17

Beta release.

### Summary

Restow 0.6.2 opens capacity planning on a live map of sources, the server, storage and copy
targets, with the data flowing now and the bottlenecks to look at; the table stays as a second
tab. Installing an update checks for releases again first, so a hotfix published since the last
check is offered too. Nothing needs attention beyond updating.

### Breaking Changes

None. The integration API contract stays at 1.11.0; the map's data comes from a new route of
the web interface, not from the integration API.

### Added

- Capacity planning opens on a live map of the data flows: sources, the Restow server, storage
  targets and copy targets, with the backups, restores and checks going on now as moving lines
  whose width follows their rate, the copies' state, the server's load and waiting jobs, a
  detail panel per node and a list of bottlenecks (full soon, copies failed or behind, jobs
  waiting, server load, targets in error). Refreshed every 3 seconds; one tenant can be put in
  focus, and over hundreds of tenants the map folds sources by kind and the smaller targets. The
  table is the second tab. Workers now report their host's load and memory with their
  heartbeat (docs/STORAGE.md, "Capacity map").
- `scripts/perf/collect.sh`: a read-only performance report of an installation (job and run
  durations and waits per queue, the largest tables and those read in full, cache hits, the
  containers' CPU and memory, and the slowest queries when `pg_stat_statements` is on), as
  Markdown, run on the host next to `docker-compose.yml` (docs/SIZING.md).

### Changed

- Installing an update checks for releases again before it asks which version: a release
  published since the last check (up to six hours old) is offered too and chosen as the newest,
  with a line naming it; the older newer releases can still be chosen. If that check fails, the
  list of the last check stays and the dialog says so (docs/UPDATING.md, "What an update
  does").

### Fixed

Nothing.

### Security

- minimatch, which the ZIP downloads and exports reach through `archiver` (`readdir-glob`), is
  at 11.0.13 instead of 11.0.9 (GHSA-3924-r96c-gp9w, low; fixed in 11.0.10). Restow passes it
  no patterns from users; affected: every release up to 0.6.1. Nothing to do beyond updating.

### Upgrade Notes

New images; the agents of machines, the Proxmox VE nodes and the recovery ISO change only in
their version. The `docker-compose.yml` of 0.5.2 stays, and there is no database migration.
Until every worker runs 0.6.2, the map shows the server's load only for the workers that report
it; the rest of the map does not depend on it.

### Known Issues

- The known issues of 0.6.0 still apply.

### Verification

To be filled by the release pipeline.

## [0.6.1] - 2026-12-16

Beta release.

### Summary

Restow 0.6.1 repairs the Microsoft 365 directory sync, which failed on every run since 0.6.0
with "permission denied for table license". Mailboxes, OneDrives and sites already protected
were backed up throughout; new users and changes in the directory were not taken over. Update
the server; the next sync catches up on its own.

### Breaking Changes

None. The integration API contract stays at 1.11.0.

### Added

Nothing.

### Changed

Nothing.

### Fixed

- Microsoft 365: the directory sync failed on every run since 0.6.0 with "permission denied for
  table license". Before taking over new mailboxes it asks how many more the licence covers,
  and it read the licence and the list of tenants on the tenant database role, which has no
  access to either. The worker now reads them on the installation role and counts each tenant's
  mailboxes on the tenant role as before. The test of the licence's mailbox limit now runs on
  these roles instead of the database owner, so it fails the way the installations did.

### Security

Nothing new. The tenant role keeps no access to the licence; the worker uses the installation
role it already holds for installation-level reads.

### Upgrade Notes

New images; the agents of machines, the Proxmox VE nodes and the recovery ISO change only in
their version. The `docker-compose.yml` of 0.5.2 stays, and there is no database migration.
After the update the next directory sync of each Microsoft 365 source (hourly, or "Sync now")
takes over the users and changes it missed since 0.6.0, within the licence's limit.

### Known Issues

- The known issues of 0.6.0 still apply.

### Verification

To be filled by the release pipeline.

## [0.6.0] - 2026-12-03

Beta release.

### Summary

Restow 0.6.0 adds the module "Databases": backups, restores and health checks of PostgreSQL,
MySQL, MariaDB and SQLite, and SQL Server's native backup moves into it. Service providers get a
monthly billing close and webhooks of their own, and keys from 0.6.0 on may carry licence limits.
Backups and storage checks now ride out short outages of an S3 provider (`503`); the migrations
0107 to 0117 run at the first start, and SQL Server jobs become connections of the module by
themselves.

### Breaking Changes

None for an installation. The integration API contract moves from 1.10.0 to 1.11.0; every change
is additive. `RESTOW_EDITION` no longer sets an edition and release images ignore
`RESTOW_LICENSE_PUBLIC_KEY` (see Changed); neither was meant for a production installation.

### Added

- Licence limits (docs/LICENSING.md "Limits", ee/licensing/KEY-FORMAT.md): keys from 0.6.0 on
  may carry `mailbox_limit` (Business: 250), `tenant_limit` (Service Provider: 25), and for
  upgrades `license_id` and `revision`. Keys issued before, and pre-sale keys, have no limits.
  - Mailboxes count when their account can sign in: shared mailboxes, resource mailboxes and
    blocked accounts do not; IMAP accounts always do. Customer tenants count, the own
    organisation does not.
  - At a limit only adding is refused (409 `urn:restow:problem:license-limit` with the limit,
    what is in use and where to ask for a quote): a further customer tenant, an included
    mailbox, an imported IMAP list (as a whole). New mailboxes the Microsoft 365 sync finds wait
    as excluded, the source names how many, and the next sync with room protects them.
    Nothing protected, running or restorable ever stops.
  - An upgrade is a key of the same licence with a higher revision; a lower revision of a
    licence installed before is refused (`superseded_revision`).
  - The licence page shows each limit with what counts towards it now. Migration 0115 adds
    the columns of the `license` table.
  - A key with these members still installs on 0.4.5 to 0.5.x, which do not apply them.

- Installation › Recovery ISO: the signed recovery ISO for bare metal restores of Linux
  machines, with its version, download, SHA-256, verify commands and the release key's
  fingerprint, independent of a machine, to prepare a stick before it is needed. It showed
  only in the restore wizard of a Linux machine with a whole machine backup before. The
  section belongs to the module "Servers & clients"; the download needs the same rights as
  before (configure).

- The module "Databases" (docs/DATABASES.md, stage D1 of 0.6.0): connections to PostgreSQL,
  MySQL, MariaDB, SQL Server and SQLite by address and user, without backing up the whole server.
  Backups, health checks and restore checks of the module follow in the next stages; nothing is
  backed up yet.
  - A new module `databases` in Installation › Modules and the setup wizard, off unless chosen.
    Migration 0107 switches it off in installations that update, unless a backup job (or one of
    its members) has the native SQL Server backup on, which moves into the module later.
  - "Add database" takes a URL (`postgresql://`, `mysql://`, `mariadb://`, `sqlserver://`),
    `host:port`, a bare host or the path of an SQLite file; a user and a password in the URL move
    into their fields and are never stored as typed. "Test connection" recognises the engine from
    the first exchange of its protocol (the MySQL and MariaDB greeting, the PostgreSQL SSLRequest,
    the TDS PRELOGIN of SQL Server, ports 5432, 3306 and 1433 without a port), uses TLS whenever
    the server offers it and shows the certificate's SHA-256 fingerprint, signs in (SCRAM-SHA-256,
    MD5, mysql_native_password, caching_sha2_password) and shows the version, the databases and
    what the user allows: backup, check and restore on the same instance, point-in-time, with the
    SQL that creates a backup user `restow_backup` with exactly the missing rights. A connection
    is saved only from a finished test and takes engine, address, identity, certificate and
    databases from it.
  - Executor: the Restow server itself (PostgreSQL, MySQL, MariaDB) or an agent of the tenant
    (every agent from 0.6.0 announces `db_runner_v1`); SQLite, SQL Server and the sign-in over the
    local socket (PostgreSQL `peer` as postgres, MariaDB and MySQL as root) need an agent. An
    agent's test is the task `db_probe`; it fetches the credentials once
    (`GET /agent/v1/databases/probes/:id`) and posts facts only
    (`POST /agent/v1/databases/probes/:id/result`), which the server judges.
  - Credentials are sealed with the tenant key in the secret store (`database_credentials`) and
    never appear in an answer, the audit log or a stored error text (the user name is removed from
    stored facts too). The Restow server as executor connects only to public addresses; a private
    address or a container name needs a provider admin's approval per connection (audited) or
    `RESTOW_DB_ALLOW_PRIVATE_NETWORKS=true`; link-local and reserved addresses are always refused,
    a public address is never used without TLS, and Restow's own database is refused
    (`db_target_is_restow`, by its address before the sign-in and by its system identifier
    after it, which is the backstop; where it listens is read from the database URLs, with
    `PGHOST`, `PGPORT` and `PGHOSTADDR` for what a URL leaves out, and from keyword/value strings;
    while Restow cannot tell where its own database is, the server tests no connection). An approval holds the address the approved test signed in on;
    the server's connections reach no other private address under the name. Tests are limited to
    30 per tenant in ten minutes, counted from the stored tests, and to two at a time per tenant
    on the server.
  - A test is bounded as a whole: one deadline for every step, at most 1 MiB per message and
    8 MiB in all, long values cut while they are read, a fixed number of messages and rows, SCRAM with at most 100000 rounds (off the event loop on
    the server), and every socket closed when the test ends. A stored connection's confirmed
    certificate travels with the test: the executor stops right after the TLS handshake, before
    anything of the sign-in is sent, when the server shows another one or no TLS.
    A line of MySQL's `SHOW GRANTS` is read up to 64 KiB (a long column list), 1 MiB in all; a
    list cut even so rates no right as missing but as not checkable (`grants_truncated`). An
    agent's test result and health samples may be up to 4 MiB per request (413 beyond); the agent
    cuts what it sends to fit. The agent opens an SQLite
    file with the `openat2` number of its architecture (MIPS has its own).
  - Saving a connection keeps exactly the credentials its test used, within 30 minutes of the
    test; the scheduler deletes credentials of tests that may no longer use them. Moving a
    connection to another executor needs the password again (audited).
  - Identity: the cluster's `system_identifier` (PostgreSQL), `@@server_uuid` (MySQL), server id
    and data directory (MariaDB), path, device and inode (SQLite). A database dropped and created
    again under its name is another database; another instance or another certificate under the
    address turns the connection red until an administrator confirms it (audited).
  - The Linux agent reports the database instances of its machine (pg_lsclusters, systemd units,
    Docker containers, sockets) at most every 6 hours; the Databases page offers them as "found,
    not protected" and opens the dialog prefilled. The inventory never creates a connection.
  - Session API `/api/v1/databases` (databases, connections, `connections/test`, suggestions,
    runners); administrators change, restore operators read. Audit actions
    `database_connection.*`.
- Health checks of database connections (docs/DATABASES.md 8, stage D2 of 0.6.0), for every
  engine the module detects:
  - Every enabled connection is checked every 5 minutes (1 to 60 per connection) by its executor
    with the backup user, read-only, within 10 seconds: sign-in and `SELECT 1` (the response time),
    the instance's start time (a restart becomes an event), connections in use against
    `max_connections`, the version, the certificate and, at most once an hour, the size of each
    database. SQLite checks the file, SQL Server answers its PRELOGIN (sign-in follows with D5).
  - Every check passes the confirmed TLS certificate: another one ends the check after the
    handshake, before any credential is sent (`db_tls_changed`), and turns the connection red; the
    page sends the administrator to a test to confirm it. One deadline closes every socket of a
    check. The Restow server checks its own connections in the worker (one pass a minute, the
    network protection of the module on every connection); an agent gets a bundled `db_health`
    task at most every 4 minutes, fetches the checks with their credentials once
    (`GET /agent/v1/databases/health/:taskId`) and posts each sample
    (`POST /agent/v1/databases/health/:taskId/samples`). No checks while restore mode is on.
  - An agent cannot flood the history: per task and connection the server takes at most the
    checks the window allows at the interval, none closer than half the interval to another, one
    per point in time. The server's checks are shared fairly: tenants take turns in each pass, no
    check starts after 40 seconds of a pass, checks to public targets count toward an outbound
    budget per tenant (`RESTOW_DB_HEALTH_PUBLIC_CHECKS_PER_TENANT_HOUR`, default 600 an hour), and
    a tenant has at most `RESTOW_DB_SERVER_CONNECTIONS_PER_TENANT` (default 20) connections on the
    Restow server (422 `database-server-connection-limit` beyond it).
  - History in `database_health_samples` (migration 0110): raw samples 14 days, then hourly means
    and extremes 400 days, folded in bounded batches. The events of a connection are read from
    its newest samples (ranges over 14 days by the hour).
  - Alerts `database.unreachable` (three failed checks in a row, once per episode) and
    `database.reachable` (the first good check after), group "Jobs", de and en. One change of
    state per connection and evaluation, and a flapping connection raises at most one pair in 30
    minutes (an episode that still lasts after that is alerted then). The evaluation runs first in
    each pass of the worker, independent of slow checks.
  - The Databases list shows reachability (reachable, slow, not reachable, unknown) with a band of
    the last 24 hours; the connection page shows availability over 24 hours, 7 and 30 days,
    response time, connections in use and the events (not reachable from/until, restart, version
    change, another certificate); the database page shows its size and growth per day. Session API
    `GET /api/v1/databases/connections/:id/health` and `GET /api/v1/databases/:id/health`; a
    connection's `healthIntervalMinutes` is changed with `PATCH`.
- Backups and restores of PostgreSQL databases (docs/DATABASES.md, stage D3 of 0.6.0):
  - Every enabled connection is backed up on its schedule (at least every 15 minutes), by the
    Restow server (queue `db`, `DB_CONCURRENCY`) or by the agent chosen as its executor: one restic
    snapshot per database (`pg_dump --format=custom --compress=0` through
    `restic backup --stdin-from-command`, so a dump that fails never becomes a backup) and the
    instance's roles and tablespaces once (`pg_dumpall --globals-only`), with SHA-256, size and
    the objects counted, in the connection's own repository `db/<connection>`.
  - `pg_dump` and `pg_restore` reach the server only through a relay of the executor: Restow's
    hardened client connects (address rules, never Restow's own database, TLS and the confirmed
    certificate before any sign-in) and hands the program a Unix socket of its own (one client,
    0700, removed afterwards); the password goes to it in a `PGPASSFILE` in memory, never on a
    command line or in its environment.
  - Restore always into a new database, on the same or another connection of the tenant
    (`POST /api/v1/databases/:id/restore`, audited): refused without `CREATEDB` or when the name
    is taken; when it fails, only the database the run created is dropped. Download of the dump
    and a restore guide without secrets; "Back up now" on the database page.
  - Retention per database decided by the server from the runs' reports (30 daily, 12 weekly,
    12 monthly). The application images carry `postgresql-client-18` from the PGDG archive (key
    pinned in the repository). Migration 0111 (`database_runs`, `database_backups`).
- Backups and restores of MySQL and MariaDB schemas (docs/DATABASES.md, stage D4 of 0.6.0), by the
  Restow server or an agent (not under Windows), like PostgreSQL:
  - One restic snapshot per selected schema (`mysqldump` or `mariadb-dump` with
    `--single-transaction --quick`, routines, events and triggers, `<engine>/<schema>.sql`) and the
    instance's users and grants once (`<engine>/users.sql`, for administrators only, never
    restored automatically). Tables of a non-transactional engine (MyISAM, Aria, MEMORY) are
    reported as a notice; the objects are counted from the statement headers only.
  - The programs reach the server only through a relay that signs them in: once the program has
    connected to a Unix socket of its own, Restow's hardened client opens the connection (address
    rules, TLS and the confirmed certificate), the program gets the server's own greeting, and
    TLS starts with the program's login; without TLS (an agent's "connect unencrypted") the relay
    refuses the full sign-in of `caching_sha2_password` (`db_tls_missing`, use TLS) and any method
    that would send the password in clear. No LOAD DATA LOCAL: the relay and the client's option
    file switch local files off. User and password go to the program in an option file (0600, in
    memory), never on a command line or in its environment.
  - Restore always into a new schema with the source's character set and collation, stopping at
    the first error; the DEFINER clauses of the dump programs' view, routine, trigger and event
    headers are removed on the way (never in data), every event is created disabled (and switched
    off once more at the end), a header the filter cannot check stops the restore
    (`db_restore_unchecked`), and when the run fails only a schema carrying its marker table is
    dropped. The run reports how many objects run with the restoring user's rights (routines and
    views with SQL SECURITY DEFINER, triggers, events); a restore user of its own is recommended.
    A restoring user who lacks a right (also a trigger or routine while the binary log is on)
    gets `db_permission_missing`. The restore guide runs the client in binary mode and without
    its commands that reach the file system.
  - The rights matrix asks for `SHOW_ROUTINE` on MySQL 8.0.20 and later and, for check and
    restore, for `CREATE VIEW`, `SHOW VIEW`, `TRIGGER` and `EVENT`.
  - The application images carry MySQL 8.4's `mysqldump`, `mysql` and `mysqlbinlog` in
    `/opt/mysql` (Oracle's archive, pinned by SHA-256 and checked against Oracle's key) and the
    MariaDB 11.8 client from MariaDB's archive (key pinned in the repository), about 120 MB per
    image; on arm64 the MySQL programs are stripped of their symbols. Every release carries the
    source code of exactly these client versions (GPL-2.0) as `restow-db-clients_<v>_sources.tar`
    and `.txt`. Migration 0112 (`database_backups.engine_options`).
- Backups and restores of SQLite databases (docs/DATABASES.md 5.4, stage D5 of 0.6.0), by the
  agent on the database's machine, on Linux, macOS and Windows.
  - A connection names one SQLite file or a folder; for a folder, the agent backs up the files in
    it whose names match its patterns (default `*.db`, `*.sqlite`, `*.sqlite3`, not recursive, at
    most 50; more gives the note `db_sqlite_too_many_files`), recognised by the header
    `SQLite format 3`, not by the extension. New files join at the next run. "Add database" takes
    the patterns when the address is a path.
  - A run copies each file with SQLite's online backup API in one read transaction: the copy holds
    what the application wrote until then, also what is only in the WAL. The source is opened read
    only and never through a link, and must be the same file before and after the copy
    (`db_instance_changed` otherwise). The copy lies in a private folder of the agent's temporary
    folder (the space is checked first, `db_no_space`) only until restic took it; files over
    20 GiB are skipped with `db_too_large_for_sqlite_copy`. Objects are counted from
    `sqlite_schema` (tables, indexes, triggers, views).
  - A restore writes a new file, never over an existing one and never through a link: beside the
    old file (default `<name>.restored-<UTC time><extension>`), in the connection's folder, or
    under an absolute path of the machine (no network path, no `..`). It compares the SHA-256
    with the backup, checks the file with `PRAGMA quick_check` and gives it the old file's owner
    and mode (else the folder's owner, mode 0600). Download and restore guide as for the other
    engines; the download is the database file itself.
  - The agent compiles in the SQLite library `modernc.org/sqlite` (pure Go, BSD-3-Clause, SQLite
    itself public domain) and nine modules it needs (MIT, BSD-3-Clause). Their license texts are
    vendored in `licenses/agent-deps/` and listed in `THIRD_PARTY_NOTICES.md` and
    `THIRD_PARTY_NOTICES.txt`; `scripts/ci/check-go-deps.mjs` allows exactly these modules. The
    agent binary grows by about 6 MB.

- SQL Server's native backup moves into the module "Databases" (docs/DATABASES.md 16 "D5 SQL
  Server", first step). A backup job's SQL Server settings become one connection per machine and
  instance, with the schedule "with the job" and the sign-in as the agent
  (`NT SERVICE\RestowAgent`, as before); the machine's configuration, which agents 0.5.x read
  too, is made from these connections. The backups stay in the machine's repository, with their
  checks, restores and retention as in 0.5.x. Deleting such a connection in the module stops the
  native backup of that instance. The module lists the databases of the machine's SQL inventory
  (known by their `family_guid`, without tempdb) with their newest backup and the backups of the
  machine's repository; restore, check and the restore script stay on the machine's page, where
  the database page leads.
  - The settings of such a connection (which databases, the staging folder of the machine, the
    weekly check, on or off) are changed on its page in the module; the address, the agent, the
    sign-in and the schedule stay as they are. The staging folder is one per machine and applies
    to all of its instances.
  - The backup job's dialog shows, instead of the SQL Server switch, the job machines' SQL Server
    connections and "Take over reported instances" (`POST /databases/sqlserver/adopt`), which
    makes a connection for every instance a machine of the job reported and that has none yet.
    A job with SQL settings of 0.5.x still shows them while a machine reported no instance.
  - A machine's page has the tab "Databases" (while the module is on, or when the machine
    reports SQL Server) with every connection its agent runs; the native restore and check of
    SQL Server stay there below the list. The URL stays `?tab=sql`.
  - Own schedule: a connection can leave the machine's backup job once (never back) for an
    interval of its own, when the machine's agent is 0.6.0 or newer (capability
    `db_sqlserver_v1`). The worker plans it like the other engines; the agent runs it in its job
    queue, under the machine's run lock, as one sql run of the machine into the machine's
    repository, and the run of the module names that run (`endpointRunId`) and takes its
    backups over (`endpoint_sql_backups.database_run_id`). Checks, restores, chain and
    retention are the same as with the job. "Back up now" on the database page runs it.
  - SQL login: with an own schedule the connection signs in as the agent or with an SQL login
    (`authMethod` `integrated` or `password`). The credentials stay in the secret store and go
    only into the one fetch of a run; the agent hands them to the script on stdin, which signs
    in over shared memory with an `SqlCredential` (the password as a read-only `SecureString`,
    never in the connection string). "With the job" it always signs in as the agent: the
    credentials never go into the machine's configuration.
  - Health checks: a connection that signs in as the agent takes the machine's SQL inventory as
    its check (one sample per connection and inventory: good when the agent read the instance,
    `db_login_failed` when the agent has no login there). A connection with an SQL login is
    checked by the agent from 0.6.0 over shared memory with that login (sign-in, version, what
    the login may do), at most every 15 minutes since each check starts PowerShell. Without a
    connection test, a native connection shows "OK" once its last check was good.

- Monthly billing close (Service Provider; integration API contract 1.11.0, additive): every
  tenant's billed quantities (protected mailboxes, stored data, servers, clients, VMs,
  containers, file shares) are sampled once a day, counted exactly like `GET /provider/billing`,
  together with the prices in force that day, and each month is closed automatically on the 1st
  at 00:00 in the installation's time zone (Installation › Server, else `RESTOW_TIME_ZONE`, `TZ`,
  Europe/Berlin). A closed month bills the peak, the highest daily quantity of the month per
  tenant and line, at the prices of the month's end (the last sampled day), so a close that runs
  days late after a price change on the 1st still bills the old prices. A closed month never
  changes: the database refuses any update or deletion of it. Corrections are separate entries
  next to the close. A server that was off on the 1st closes the missed months on its next start;
  days on which it was off have no sample and are shown as such (`sampledDays`). New endpoints:
  `GET /api/v1/provider/billing/periods` (the closed months and when the open one closes),
  `GET /api/v1/provider/billing/periods/{YYYY-MM}` (the closed month in the shape of
  `GET /provider/billing` plus the peak date of each line, the close time and the corrections;
  `404 urn:restow:problem:billing-period-open` for the current month) and
  `POST /api/v1/provider/billing/periods/{YYYY-MM}/corrections` with the new provider-only scope
  `billing:write` ("Billing corrections" in the web UI). Audited: `billing.period.closed`
  (installation chain), `billing.correction.created` and `api.provider.billing.period.read`
  (each tenant's chain), `billing.period.exported`.
- Installation › Billing (Service Provider): the open month with the day it closes, every closed
  month with its tenants, each line's peak, peak date, unit price and its source, the days sampled
  against the days of the month and the corrections; the owner of the provider team adds a
  correction with amount and reason; every month exports as CSV (one row per tenant and line, one
  per correction; columns in docs/ARCHITECTURE.md, "Monatsabschluss der Abrechnung").
- The provider's own webhooks (Service Provider): `/api/v1/provider/webhooks` for a provider key
  with `webhooks:manage` (list, create, change, delete, renew the secret, send a test, the latest
  deliveries) and the same under Installation › Provider API. Their first event is
  `billing.period_closed` with `{period, closedAt, currency, tenants, total, url}` and no tenant
  figures, queued in the transaction of the close. Deliveries are the signed `restow` envelope
  (`scope: "provider"`), sent, retried and health-checked by the worker like a tenant webhook's;
  a provider webhook that keeps failing alerts the provider (bell and provider recipients). Every
  change is audited in the installation chain (`provider_webhook.*`).

- Restore explorer, clearer about what is where:
  - A box next to the page title names the chosen restore point and what it holds per area (mails,
    appointments, contacts, files: count, size, folders, and what the source had deleted but the
    restore point still keeps), next to what Microsoft 365 reported during that run (items in
    visible and hidden mail folders, a drive's quota with its recycle bin, an online archive the
    backup does not reach), with a note on why the sizes differ from the admin center
    (`GET /snapshots/:id/summary`).
  - The account list names each account's size ("Mailbox 1.44 GB · OneDrive 2.15 GB"), and the
    person's column each area's count and size (Mail, Calendar, Contacts, OneDrive), from the
    newest restore point (the browsed one for the account shown). The worker keeps these
    figures on the restore point when the backup commits; restore points made before show none.
  - The account and folder columns keep a minimum width (no more names broken letter by
    letter at a laptop width), and the mail list shows the From and To columns only where the
    subject keeps room.
  - "Point in time" opens the restore point in effect at a chosen date and time
    (`GET /snapshots?before=`).
  - A date range (from, to, behind "Date range" next to the search field) narrows the list,
    with or without search text: mail by receipt, appointments by start, files by change. "Search every restore point of this range" also
    finds items deleted in the meantime; such a hit opens in its own restore point.

- Ransomware detection judges deletions of mailboxes, group mailboxes and IMAP accounts
  (docs/RANSOMWARE.md, "Deletions of a mailbox or IMAP account"). These backups send no
  activity report, so the deletion signal compares each area's items (mail, calendar, contacts)
  with the previous restore point: an area that lost at least 1,000 items and 25 % of them makes
  the restore point suspicious (alert, retention hold, last clean restore point), with the
  areas named. Mail moved to another folder does not count. A previous restore point made
  before 0.6.0 is counted from the index; one already pruned leaves the signal not available.

- The README lists which parts run on amd64 and arm64 ("Platforms" under "Requirements"):
  server, agents and the Proxmox VE plugin, and that bare-metal restore needs amd64.

### Changed

- Licences sold from 1.0 on include five years of updates (`updates_until` five years after
  the key was delivered) instead of twelve months; the yearly update package is not offered for now
  (docs/LICENSING.md). Nothing changes for keys already issued.
- `RESTOW_LICENSE_PUBLIC_KEY` applies only to a build without an embedded verification key (a
  development build). The release images verify licence keys with the vendor's keys alone and
  ignore the variable; the api says so in its log at start. The release smoke runs its stack on
  a test image of the image under test without the vendor key (docs/CI.md).
- `RESTOW_EDITION` has no effect any more, in demo mode too: without a licence key every
  installation runs as Community. The public demo runs on a Service Provider key of its own,
  which its seed installs (deploy/demo/README.md, "Edition").

- "Retention paused" on a machine, file share, guest or mailbox now says why: the restore points
  that hold it (newest first, up to three, the rest counted), each with its findings (which signal
  fired, with its numbers and examples) and "Show the reasons" for its details.
- The integration API contract moves from 1.10.0 to 1.11.0; every change is additive (new
  endpoints and the scope `billing:write`).
- `webhook_deliveries` holds the provider's deliveries too: `tenant_id` and `webhook_id` may be
  null when `provider_webhook_id` is set (exactly one owner per row, checked by the database).

### Fixed

- The restore explorer's search kept the first 200 hits by folder and subject and only then
  sorted them by date, so with more hits older mail never showed and the last date looked like
  a limit of the backup. Hits are now ordered newest first before a page is cut, the total is
  shown, and further pages load as the list is scrolled; folder listings load on scrolling too.
- A bare-metal or Linux recovery could stop at its first step with "holders_busy" when a
  partition was held for a moment after it had been released (an automount coming back, udev
  still at work). The agent now tries the release again for about five seconds before it
  reports the disk as busy.
- A restore with a single command (oneshot) could end right after the switch with "network is
  unreachable": the recovery environment reported to the instance while the network the
  command measured was still coming up (the address is set before the default route, seen
  with a /32 and an on-link gateway). That first report now waits up to a minute for the
  route; an answer of the instance is not tried again.
- A storage provider that answered with `503 ServiceUnavailable` or asked to slow down for more
  than a second made backups, agent backups (restic: "unable to open config file … 500") and
  pack reads of the storage check fail, because a request was given up after three attempts
  within a second. Requests to S3 storage are now tried up to eight times over about a minute
  and a half; each request that needed this is logged with the provider's request ids for its
  support (docs/STORAGE.md, "When the provider is unavailable").

### Security

None.

### Upgrade Notes

- New images, a new agent for machines and for Proxmox VE nodes (`restow-pve`) and a new recovery
  ISO; the `docker-compose.yml` of 0.5.2 stays. The nodes and the agents update with the server
  (docs/UPDATING.md, "Nodes and agents").
- Database migrations 0107 (databases module), 0108 (billing close), 0109 (provider webhooks,
  the prices of each daily sample), 0110 (database health history), 0111 (database runs), 0112
  (database backup options), 0113 (SQLite folders), 0114 (SQL Server connections), 0115 (licence
  limits) and 0116 and 0117 (what the source reported and what the restore point holds per area,
  kept on each restore point: `snapshots.source_signal`, `snapshots.content_summary`, one
  nullable column each), applied in this order after 0106 from 0.5.4. 0109 checks every row of `webhook_deliveries` once when it adds the owner constraint;
  the table only keeps 30 days of deliveries.
- SQL Server: at its first start the api turns every backup job's SQL Server settings into
  connections of the module, for each machine that has reported its instances; a machine that has
  not keeps the job's settings until its next SQL inventory (at most six hours) does the same.
  Nothing changes for the agents: they read the same settings, now made from the connections. The
  module "Databases" stays on where a job had the native backup on (migration 0107).
- The worker needs `RESTOW_MASTER_KEY` (it already does) to sign the provider webhooks'
  deliveries.
- Public demo (deploy/demo): `deploy/demo/.env` needs `RESTOW_DEMO_LICENSE_KEY`, a Service
  Provider key issued for a fixed installation id; `reset.sh` refuses to start without it and
  leaves the running demo alone. The first reset with the key is a full one (a new template).
  `RESTOW_EDITION` can be removed from `.env`.
- Rollback: the migrations are not reversible; going back to 0.5.6 needs the database dump taken
  before the update (docs/UPDATING.md).

### Known Issues

- SQL Server in the module "Databases" is tested with recorded answers of the agent's script, not
  against a real SQL Server; PostgreSQL, MySQL and MariaDB run for real in CI.
- The licence limits count Microsoft 365 mailboxes by the directory sync's "sign-in blocked"
  mark; that is not checked against a real tenant.
- The retries against an unavailable S3 provider are tested against simulated `503` answers, not
  against a real provider outage.
- The known issues of 0.5.5 still apply.

### Verification

To be filled by the release pipeline.

## [0.5.6] - 2026-11-27

### Summary

Restow 0.5.6 removes the temporary guests of Proxmox VE boot tests and restore checks again:
until now every one stayed behind with its volumes, a complete copy of the container each
time, because the node could not see that they were in the pool `restow-restore`. The file
restore page also fits the window now, with "Download as ZIP" and "Restore to the machine"
always in view.

### Breaking Changes

None. The integration API contract stays at 1.10.0.

### Added

Nothing.

### Changed

- File restore: from the extra-large breakpoint on the page fits the window; the list of
  machines, the restore points and the files scroll inside their cards, and "Download as ZIP"
  and "Restore to the machine" stay in view under the files.

### Fixed

- Proxmox VE: the temporary guests of boot tests and restore checks (`restow-boottest-<vmid>`,
  `restow-restorecheck-<vmid>`) are removed again. The node checked their pool in the cluster's
  resource list, which names a pool only to a caller with `Pool.Audit`, a privilege the node's
  API token does not hold; every temporary guest looked as if it were outside `restow-restore`
  and stayed, with its volumes (a complete copy of the container each time). The node now also
  reads the pool's members from `/etc/pve/user.cfg` as root. Leftovers of earlier tests go
  when the service starts and before the next boot test.

### Security

Nothing new. The node still removes a guest only with proof that it is its own temporary guest
(on this node, in `restow-restore`, with the tag and name, or its marker); reading the pool from
`/etc/pve/user.cfg` only adds the membership the resource list hides from the token.

### Upgrade Notes

New images, a new agent for Proxmox VE nodes (`restow-pve`) and a new recovery ISO; the
`docker-compose.yml` of 0.5.2 stays, and there is no database migration. The Proxmox VE nodes
update with the server (docs/UPDATING.md, "Nodes and agents"); a node that was not reachable
then is updated by hand with `/opt/restow-pve/bin/restow-pve update`. The leftovers of earlier
boot tests and restore checks go when the updated service starts. The agents of machines need
no update.

### Known Issues

- The known issues of 0.5.5 still apply.

### Verification

To be filled by the release pipeline.

## [0.5.5] - 2026-11-26

### Summary

Restow 0.5.5 lets backups on write-once storage (a NAS share with WORM, such as a Synology
WriteOnce share, or a bucket whose retention locks every object) run longer than 22.5 minutes.
Until now every such run ended with "Fatal: unable to save snapshot: context canceled" (exit code
130), on Windows, macOS and Linux machines, Proxmox VE containers and file shares alike, because
restic could not renew its lock.

### Breaking Changes

None. The integration API contract stays at 1.10.0.

### Added

Nothing.

### Changed

- A lock file the storage refuses to delete stays and keeps its record; the server's clean-up of
  locks before maintenance leaves it in place instead of failing (docs/STORAGE.md, "Write-once
  storage").

### Fixed

- Backups on write-once storage (a NAS share with WORM, for example a Synology WriteOnce share,
  or a bucket whose retention locks every object) no longer end after 22.5 minutes with
  "Fatal: unable to save snapshot: context canceled" (exit code 130). restic renews its lock
  every 5 minutes by removing the old lock file; the storage refused that, Restow passed the
  refusal on as 403, and restic stopped the run when its lock could not be renewed. A refused
  removal of a lock file is now answered as done (the file stays and goes stale), for machines,
  Proxmox VE containers, file shares and the server's own restic runs alike; the server's pass
  before maintenance leaves such locks in place instead of failing. Shorter backups were not
  affected.

### Security

Nothing new. Data and snapshot files on write-once storage stay undeletable; only the removal of
a lock file is answered as done, and an agent still cannot touch another agent's or the server's
lock.

### Upgrade Notes

New images; the `docker-compose.yml` of 0.5.2 stays, and there is no database migration. The fix
is on the server: the agents of existing machines need no update. An installation on 0.5.4 or
0.5.3-rc.1 updates as well (channel `beta` or `stable`). Lock files that earlier runs left on
write-once storage stay where they are and are stale; they block nothing.

### Known Issues

- The fix has been checked against a directory that refuses deletes like a WORM share; a run of
  more than 22.5 minutes against a real WORM share of a NAS is still to be done.
- The known issues of 0.5.4 still apply.

### Verification

To be filled by the release pipeline.

## [0.5.4] - 2026-11-24

### Summary

Restow 0.5.4 tells a backup that only changed far more than usual apart from one that shows signs
of ransomware. Only the amount of change is now a warning, "Unusually many changes (no signs of
encryption)", that holds no retention; a OneDrive or SharePoint backup no longer counts the files
it finally read after an earlier run failed on them as new files, and earlier findings of the
amount alone are reclassified once after the update. It also carries everything of 0.5.3-rc.1:
bare metal recovery onto a fresh machine without the recovery ISO, a preview off unless
`RESTOW_BAREMETAL_PREVIEW` and `RESTOW_BAREMETAL_ONESHOT` are both `true` (there is no 0.5.3), and
the dependency updates of Dependabot #119 to #122.

### Breaking Changes

None. The integration API contract stays at 1.10.0.

### Added

- The warning `backup.unusual_change` ("Unusually many changes (no signs of encryption)") and,
  with every judgement of a backup, what it changed: new files, files with new content, files
  caught up on, removed and renamed files, and how many sampled files looked encrypted (in the
  alert, its mail and the reasons dialog; docs/RANSOMWARE.md, "Unusual amounts of change").
- From 0.5.3-rc.1 (unchanged in this release):
  - Bare metal onto a fresh machine without ISO (docs/BAREMETAL-ONESHOT.md), a preview behind
    `RESTOW_BAREMETAL_PREVIEW` and `RESTOW_BAREMETAL_ONESHOT` (both off by default); in the
    bare metal wizard of a machine, "Onto a fresh machine (link)". Built in these stages:
    - O1: the recovery ISO starts without its medium, the way the command on a fresh machine will
      start it with kexec: the ISO's kernel, its initrd with the live file system and the session
      data appended as one uncompressed archive, and `live-media=/restow/medium`. A new script in
      the ISO's initramfs (`init-bottom/restow-oneshot`) hands the session data to the live system
      (`/run/restow-oneshot`, 0700/0600) and leaves nothing of it in the initramfs. `recover` reads
      it only with `restow.oneshot=1` on the kernel command line, from a root-owned file with these
      modes, refuses anything that does not fit (a code, options in an SSH key, an `http://`
      instance outside QEMU, unknown fields) and redacts the session secret and the passphrase in
      its log; its output also goes to every console of the fresh machine. The agent reads the
      kernel, the initrd and the live file system out of the ISO itself (ISO 9660 with Rock Ridge,
      checked against the image's own checksum list) and builds the initrd (`restow-agent
      oneshot-payload`, hidden, for the CI). The CI job of the ISO starts it that way in QEMU and
      checks what arrives (`scripts/recovery-e2e/oneshot-boot.mjs`).
    - O2: the server side, behind `RESTOW_BAREMETAL_ONESHOT=true` (off by default). Migration 0105
      adds the recovery kind `oneshot` and its state (`endpoint_recoveries.oneshot`), nothing is
      rewritten. `POST /api/v1/endpoints/:id/recovery-codes` with `kind: "oneshot"` issues an
      `OS-…` code with its command, redeemable for 30 minutes, whose session then lasts 4 to 48 hours
      (default 12) from the issue and always needs the release. The command exchanges it at
      `POST /agent/v1/recovery/oneshot` (a oneshot code is unknown at the ISO's exchange and a code of
      the ISO unknown here; the proof has its own prefix) with what it measured on the machine, which
      is kept apart from what the admin decides. The release needs the admin's answers (network,
      shrinking, Secure Boot findings as warnings, remote access) and a machine that has shown it
      can switch (a test load with kexec, or the rescue system's direct mode) and carries no enrolled
      agent. The session fetches the verified recovery ISO and its signed checksums through
      `GET …/sessions/current/iso` (the image three times, never after the switch). Credentials and
      the repository read only after the recovery environment reported back
      (`POST …/sessions/current/oneshot/booted`); other hardware there ends the session, and a
      released session that does not report back within 30 minutes fails (monitor).
    - O3: the command itself. `GET /install/oneshot.sh` (only with `RESTOW_BAREMETAL_ONESHOT`)
      downloads `restow-agent`, checks it like `linux.sh` (the signature check is a copy a test
      keeps equal) and starts the hidden `restow-agent oneshot` with the code on stdin, never in
      the process list. The command only reads until the release: memory (2 GiB at least),
      `kexec_load_disabled`, lockdown, Secure Boot, Xen PV, the network (addresses, default routes
      with on-link gateways, name servers; a VLAN, bond, bridge, several default routes or policy
      routing stop it), the disks, cloud-init's instance data, root's SSH keys (lines with options
      are left out) and the signs of a machine in use; an enrolled Restow agent stops it (the
      instance would not release such a machine either). Then it redeems the code, fetches the recovery ISO through the
      session, accepts it only with the release signature over its checksums (or exactly the list
      pinned with `RESTOW_SHA256SUMS_SHA256`), the announced hash, the same release as the command
      and live-build's own list, and loads the ISO's kernel with `kexec_file_load` on trial (and
      unloads it); the result goes to Restow. The console confirms every disk (the end of its
      identity, then the erase word) and asks for the passphrase of new LUKS volumes (or reads
      both from `--answers`); neither leaves the machine except in the session data for `recover`.
      After the release it builds the initrd in a `memfd`, loads it with the session data and
      switches with `systemctl kexec`. A rejected, expired or cancelled session, a refused test
      load or a missing confirmation ends it with nothing changed. It never asks for the
      credentials. `scripts/recovery-e2e/oneshot-cases.mjs` defines the end-to-end cases O-E1 to
      O-E6 for the driver that follows.
    - Hardening of O1 to O3: the command carries the code in the environment of `sh`
      (`RESTOW_ONESHOT_CODE`, for a root shell) instead of its arguments, and the script refuses a
      code in its arguments; a oneshot code is only issued for an instance address of scheme, host
      and port. Until `systemctl kexec`, the point of no return, a cancel (Ctrl+C, hangup, SIGTERM)
      unloads what was loaded and leaves the machine unchanged; the raw kexec reboot is used only
      when systemctl is missing or failed otherwise. The kernel and the initrd are hashed while they
      are copied into memory and compared before `kexec_file_load`. An enrolled Proxmox VE helper
      stops the command like an enrolled agent. A oneshot code cannot be extended before its
      exchange, and its session never ends before the code's own end. The release carries the
      match code the machine shows (refused and audited when it differs); every ISO download of a
      session is audited; with `RESTOW_BAREMETAL_ONESHOT` or `RESTOW_BAREMETAL_PREVIEW` off the
      exchange knows no oneshot code and the session's routes and the release refuse.
    - O4: `recover` in the oneshot mode. The session data answers instead of a person: it brings
      up the network the command measured (one networkd file per interface, matched by MAC,
      on-link gateways), trusts the instance by the full key hash the command saw, reports back
      (`booted`) before it fetches anything else and takes the release's decisions (shrinking,
      Secure Boot findings as warnings). Every disk the plan erases must be one the console of the
      fresh machine confirmed. Remote access is turned on only when the release allows it and the
      keys are exactly the ones the release showed, keys only. After a success the machine restarts
      after 60 seconds; a failure before the first write restarts it into its own system, a failure
      after it keeps it in the recovery environment. The direct mode for a provider's rescue system
      (`--direct`: the script also checks restic) restores from the rescue system itself, after
      checking that every program is there and no disk of the machine is in use.
    - O5: taking over the network. With the release's choice "take over the network of this
      machine", recover finds the network stack of the restored system (netplan, NetworkManager,
      systemd-networkd or ifupdown; more than one without a clear one is a finding, no guessing),
      puts its old configuration and every binding to the old MACs aside under
      `/etc/restow/network-before-restore` (with paths and modes, nothing deleted) and writes the
      measured network in the stack's own format, on-link gateways included; resolv.conf where it
      is a plain file. cloud-init of the restored system is limited to the network
      (`99-restow-restored.cfg`); it brings the network up itself when it knows the new provider's
      datasource. The written files are checked and the result stands in the verification. A UEFI
      system with GRUB on a hybrid GPT disk (ESP and BIOS boot partition) now restores onto a BIOS
      machine when the backup has GRUB's BIOS modules (warning `firmware_mode_switched`).
    - Hardening of O4 and O5: the direct mode finds a disk in use by device numbers (a root
      mounted as /dev/root included, and refuses when /, the agent or restic lives on a disk of the
      machine); recover records the start of the writing beside the session data, so a recover
      restarted after a crash never restarts the machine into half-written disks; the network
      takeover is all or nothing (checked, written, read back and verified before anything old is
      put aside, rolled back on any error) and keeps the files of each restore in a folder of its
      own; oneshot.sh accepts `--direct` only in that exact form.
    - O9, first part: the end-to-end cases O-E1 and O-E2 run in CI next to E1 and E2
      (`scripts/recovery-e2e`, `--cases O-E1,O-E2`). A fresh machine starts from a pinned Debian 12
      cloud image with cloud-init, runs the command as the UI shows it, the session is released
      over the API with its match code, and the restored disks must boot there: O-E1 restores E2's
      source (Ubuntu 24.04, LUKS2 and LVM) onto a UEFI machine with a /32 and an on-link gateway,
      O-E2 E1's source (Debian 12, md RAID1) onto a BIOS machine with two disks and DHCP; both
      check that the old network was put aside, O-E1 that the fresh machine's address is in the
      active configuration. The test instance now hands the API the ISO under test too (a oneshot
      session fetches it there) and runs with `RESTOW_BAREMETAL_ONESHOT=true`.
    - O8a: the minimal interface. In the bare metal wizard, beside the recovery ISO, "Onto a fresh
      machine (link)" appears only when the capabilities say both switches are on
      (`baremetalOneshot`). Its dialog issues the command once with a copy button, the redeem
      countdown, the root shell hint (`sudo -i`), the tip to move the public address at the same
      provider and the variant for a rescue system (`--direct`). The release shows what the machine
      reported (addresses, gateways, disks with their identity, RAM, the switch-over test, signs of
      use, warnings, SSH key fingerprints) beside the address the server saw, and asks for the
      network choice, old public addresses (for backups that used DHCP; new optional field
      `oldAddresses` of the release), shrinking, Secure Boot findings as warnings, remote access
      (off) and the six-digit match number, required. The session's steps count as started only
      from the recovery environment's report; after a success a checklist of what remains outside
      the machine. The restart after the success can only be stopped at the machine's console.

### Changed

- Ransomware detection (docs/RANSOMWARE.md): a restore point whose only findings are the amount of
  change (files or bytes far above the object's own) is now **unusual**, not suspicious: one
  warning per episode, an amber badge, no retention hold, and it can be marked as normal (the false
  alarm of it, audited). Suspicious, with `backup.suspicious` and the retention hold, stays for
  findings that speak of what ransomware does to content: files that look encrypted, known
  ransomware names or notes, renamed extensions, mass deletions, new data that does not compress
  or deduplicate.
- Dependencies: better-auth and @better-auth/passkey 1.7.26, @hono/node-server 2.1.9,
  @tanstack/react-query 5.108.1, i18next-icu 2.7.1 (which clears its cache from its own
  constructor; Restow's subclass copes with that), lucide-react 1.76.0, react-resizable-panels
  4.24.1, recharts 3.11.0, @aws-sdk/client-s3 3.1173.0, Biome 2.6.8, Vitest 5.1.1, unpdf 2.2.1,
  actions/setup-go 7.1.0. react-i18next 18 (#123) needs i18next 27 and follows with 0.6.0.
- Tests: when the setup of SQL Server Express fails on a Windows runner (0x851A001A on some
  hosted runners), the SQL Server test writes the runner's disk sector sizes and the ends of the
  setup summary and the instance's error log to its log.
- Tests: the end-to-end source machines of Ubuntu install `linux-image-virtual` with
  `linux-modules-extra` for the newest kernel instead of `linux-image-generic`, and debootstrap
  gives up a download that brings nothing for 60 seconds and tries again: the 475 MB of
  `linux-firmware` from a slow mirror held E2 and P2 until their time limit.

### Fixed

- A OneDrive or SharePoint backup that finally read files an earlier run had failed on counted them
  as new files, so a backlog of a few hundred files looked like ransomware and paused retention.
  Files a run catches up on (on its retry list, or last changed at the source before the previous
  restore point was taken) count apart now (`caughtUp` in the activity report), and a drive run's
  amount of change counts files with new content instead of every object it wrote.
- The restore timeline's "Jump to date" now gives the focus to the entry it found every time:
  the entry took the focus in a frame of its own while the closing calendar handed it back to its
  button in a timer, and whichever ran last won (under load, the button).

### Security

- minimatch 11.0.9 for readdir-glob (GHSA-g3hv-75wg-m249, moderate). Restow never called the
  affected glob matching (archiver's glob functions are unused), so no installation was exposed.

### Upgrade Notes

New images, a new agent and a new recovery ISO; the `docker-compose.yml` of 0.5.2 stays. Two
database migrations, from 0.5.2 on:

- `0105_recovery_oneshot` (from 0.5.3-rc.1): the recovery kind `oneshot` and a nullable column
  `endpoint_recoveries.oneshot` without a default; no table is rewritten. New optional variable
  `RESTOW_BAREMETAL_ONESHOT` (api, empty = off).
- `0106_suspicion_unusual`: the verdict `unusual` and the nullable column
  `restore_point_suspicions.reclassified_at`; notification rules and recipients that list
  `backup.suspicious` get `backup.unusual_change` added.
- After the update the worker turns every suspicious judgement whose findings are the amount of
  change alone, and that nobody marked as a false alarm, into unusual, once, audited as
  `suspicion.reclassified`; its retention hold ends with it. Judgements with a sign in the
  content stay suspicious and keep their hold.
- An installation on 0.5.3-rc.1 updates as well (channel `beta` or `stable`).
- The agents of existing machines need no update for this release; the command on a fresh
  machine downloads the agent of this release from the instance.

### Known Issues

- Files caught up on are told apart for OneDrive and SharePoint only. For mailboxes, IMAP
  accounts, machines and file shares a backlog that comes through still counts as change; with
  this release that is a warning, not a retention hold.
- Bare metal onto a fresh machine without ISO (preview, off by default) has run end to end only in
  QEMU (O-E1 and O-E2); the cases O-E3 to O-E6 are not run yet, and the tests on real providers and
  hardware (docs/BAREMETAL-ONESHOT.md 19.4) are not done yet.
- The known issues of 0.5.0 still apply.

### Verification

To be filled by the release pipeline.

## [0.5.3-rc.1] - 2026-11-20

Pre-release for testing on real machines. Not for production; the stable release is 0.5.2.

### Summary

Restow 0.5.3-rc.1 brings bare metal recovery onto a fresh machine without the recovery ISO: a
command run in a root shell of a new server (for example a rented one that cannot start an ISO)
switches it into the recovery environment, after a release in the web interface, and restores
the whole machine there. It is a preview, off unless `RESTOW_BAREMETAL_PREVIEW` and the new
`RESTOW_BAREMETAL_ONESHOT` are both `true`; this pre-release is for the tests on real hardware
(UEFI and BIOS) before 0.5.3. One database migration adds a column; nothing else changes for an
installation that leaves the switch off.

### Breaking Changes

None. The integration API contract stays at 1.10.0.

### Added

- Bare metal onto a fresh machine without ISO (docs/BAREMETAL-ONESHOT.md), a preview behind
  `RESTOW_BAREMETAL_PREVIEW` and `RESTOW_BAREMETAL_ONESHOT` (both off by default); in the
  bare metal wizard of a machine, "Onto a fresh machine (link)". Built in these stages:
  - O1: the recovery ISO starts without its medium, the way the command on a fresh machine will
    start it with kexec: the ISO's kernel, its initrd with the live file system and the session
    data appended as one uncompressed archive, and `live-media=/restow/medium`. A new script in
    the ISO's initramfs (`init-bottom/restow-oneshot`) hands the session data to the live system
    (`/run/restow-oneshot`, 0700/0600) and leaves nothing of it in the initramfs. `recover` reads
    it only with `restow.oneshot=1` on the kernel command line, from a root-owned file with these
    modes, refuses anything that does not fit (a code, options in an SSH key, an `http://`
    instance outside QEMU, unknown fields) and redacts the session secret and the passphrase in
    its log; its output also goes to every console of the fresh machine. The agent reads the
    kernel, the initrd and the live file system out of the ISO itself (ISO 9660 with Rock Ridge,
    checked against the image's own checksum list) and builds the initrd (`restow-agent
    oneshot-payload`, hidden, for the CI). The CI job of the ISO starts it that way in QEMU and
    checks what arrives (`scripts/recovery-e2e/oneshot-boot.mjs`).
  - O2: the server side, behind `RESTOW_BAREMETAL_ONESHOT=true` (off by default). Migration 0105
    adds the recovery kind `oneshot` and its state (`endpoint_recoveries.oneshot`), nothing is
    rewritten. `POST /api/v1/endpoints/:id/recovery-codes` with `kind: "oneshot"` issues an
    `OS-…` code with its command, redeemable for 30 minutes, whose session then lasts 4 to 48 hours
    (default 12) from the issue and always needs the release. The command exchanges it at
    `POST /agent/v1/recovery/oneshot` (a oneshot code is unknown at the ISO's exchange and a code of
    the ISO unknown here; the proof has its own prefix) with what it measured on the machine, which
    is kept apart from what the admin decides. The release needs the admin's answers (network,
    shrinking, Secure Boot findings as warnings, remote access) and a machine that has shown it
    can switch (a test load with kexec, or the rescue system's direct mode) and carries no enrolled
    agent. The session fetches the verified recovery ISO and its signed checksums through
    `GET …/sessions/current/iso` (the image three times, never after the switch). Credentials and
    the repository read only after the recovery environment reported back
    (`POST …/sessions/current/oneshot/booted`); other hardware there ends the session, and a
    released session that does not report back within 30 minutes fails (monitor).
  - O3: the command itself. `GET /install/oneshot.sh` (only with `RESTOW_BAREMETAL_ONESHOT`)
    downloads `restow-agent`, checks it like `linux.sh` (the signature check is a copy a test
    keeps equal) and starts the hidden `restow-agent oneshot` with the code on stdin, never in
    the process list. The command only reads until the release: memory (2 GiB at least),
    `kexec_load_disabled`, lockdown, Secure Boot, Xen PV, the network (addresses, default routes
    with on-link gateways, name servers; a VLAN, bond, bridge, several default routes or policy
    routing stop it), the disks, cloud-init's instance data, root's SSH keys (lines with options
    are left out) and the signs of a machine in use; an enrolled Restow agent stops it (the
    instance would not release such a machine either). Then it redeems the code, fetches the recovery ISO through the
    session, accepts it only with the release signature over its checksums (or exactly the list
    pinned with `RESTOW_SHA256SUMS_SHA256`), the announced hash, the same release as the command
    and live-build's own list, and loads the ISO's kernel with `kexec_file_load` on trial (and
    unloads it); the result goes to Restow. The console confirms every disk (the end of its
    identity, then the erase word) and asks for the passphrase of new LUKS volumes (or reads
    both from `--answers`); neither leaves the machine except in the session data for `recover`.
    After the release it builds the initrd in a `memfd`, loads it with the session data and
    switches with `systemctl kexec`. A rejected, expired or cancelled session, a refused test
    load or a missing confirmation ends it with nothing changed. It never asks for the
    credentials. `scripts/recovery-e2e/oneshot-cases.mjs` defines the end-to-end cases O-E1 to
    O-E6 for the driver that follows.
  - Hardening of O1 to O3: the command carries the code in the environment of `sh`
    (`RESTOW_ONESHOT_CODE`, for a root shell) instead of its arguments, and the script refuses a
    code in its arguments; a oneshot code is only issued for an instance address of scheme, host
    and port. Until `systemctl kexec`, the point of no return, a cancel (Ctrl+C, hangup, SIGTERM)
    unloads what was loaded and leaves the machine unchanged; the raw kexec reboot is used only
    when systemctl is missing or failed otherwise. The kernel and the initrd are hashed while they
    are copied into memory and compared before `kexec_file_load`. An enrolled Proxmox VE helper
    stops the command like an enrolled agent. A oneshot code cannot be extended before its
    exchange, and its session never ends before the code's own end. The release carries the
    match code the machine shows (refused and audited when it differs); every ISO download of a
    session is audited; with `RESTOW_BAREMETAL_ONESHOT` or `RESTOW_BAREMETAL_PREVIEW` off the
    exchange knows no oneshot code and the session's routes and the release refuse.
  - O4: `recover` in the oneshot mode. The session data answers instead of a person: it brings
    up the network the command measured (one networkd file per interface, matched by MAC,
    on-link gateways), trusts the instance by the full key hash the command saw, reports back
    (`booted`) before it fetches anything else and takes the release's decisions (shrinking,
    Secure Boot findings as warnings). Every disk the plan erases must be one the console of the
    fresh machine confirmed. Remote access is turned on only when the release allows it and the
    keys are exactly the ones the release showed, keys only. After a success the machine restarts
    after 60 seconds; a failure before the first write restarts it into its own system, a failure
    after it keeps it in the recovery environment. The direct mode for a provider's rescue system
    (`--direct`: the script also checks restic) restores from the rescue system itself, after
    checking that every program is there and no disk of the machine is in use.
  - O5: taking over the network. With the release's choice "take over the network of this
    machine", recover finds the network stack of the restored system (netplan, NetworkManager,
    systemd-networkd or ifupdown; more than one without a clear one is a finding, no guessing),
    puts its old configuration and every binding to the old MACs aside under
    `/etc/restow/network-before-restore` (with paths and modes, nothing deleted) and writes the
    measured network in the stack's own format, on-link gateways included; resolv.conf where it
    is a plain file. cloud-init of the restored system is limited to the network
    (`99-restow-restored.cfg`); it brings the network up itself when it knows the new provider's
    datasource. The written files are checked and the result stands in the verification. A UEFI
    system with GRUB on a hybrid GPT disk (ESP and BIOS boot partition) now restores onto a BIOS
    machine when the backup has GRUB's BIOS modules (warning `firmware_mode_switched`).
  - Hardening of O4 and O5: the direct mode finds a disk in use by device numbers (a root
    mounted as /dev/root included, and refuses when /, the agent or restic lives on a disk of the
    machine); recover records the start of the writing beside the session data, so a recover
    restarted after a crash never restarts the machine into half-written disks; the network
    takeover is all or nothing (checked, written, read back and verified before anything old is
    put aside, rolled back on any error) and keeps the files of each restore in a folder of its
    own; oneshot.sh accepts `--direct` only in that exact form.
  - O9, first part: the end-to-end cases O-E1 and O-E2 run in CI next to E1 and E2
    (`scripts/recovery-e2e`, `--cases O-E1,O-E2`). A fresh machine starts from a pinned Debian 12
    cloud image with cloud-init, runs the command as the UI shows it, the session is released
    over the API with its match code, and the restored disks must boot there: O-E1 restores E2's
    source (Ubuntu 24.04, LUKS2 and LVM) onto a UEFI machine with a /32 and an on-link gateway,
    O-E2 E1's source (Debian 12, md RAID1) onto a BIOS machine with two disks and DHCP; both
    check that the old network was put aside, O-E1 that the fresh machine's address is in the
    active configuration. The test instance now hands the API the ISO under test too (a oneshot
    session fetches it there) and runs with `RESTOW_BAREMETAL_ONESHOT=true`.
  - O8a: the minimal interface. In the bare metal wizard, beside the recovery ISO, "Onto a fresh
    machine (link)" appears only when the capabilities say both switches are on
    (`baremetalOneshot`). Its dialog issues the command once with a copy button, the redeem
    countdown, the root shell hint (`sudo -i`), the tip to move the public address at the same
    provider and the variant for a rescue system (`--direct`). The release shows what the machine
    reported (addresses, gateways, disks with their identity, RAM, the switch-over test, signs of
    use, warnings, SSH key fingerprints) beside the address the server saw, and asks for the
    network choice, old public addresses (for backups that used DHCP; new optional field
    `oldAddresses` of the release), shrinking, Secure Boot findings as warnings, remote access
    (off) and the six-digit match number, required. The session's steps count as started only
    from the recovery environment's report; after a success a checklist of what remains outside
    the machine. The restart after the success can only be stopped at the machine's console.

### Changed

- Tests: the end-to-end source machines of Ubuntu install `linux-image-virtual` with
  `linux-modules-extra` for the newest kernel instead of `linux-image-generic`, and debootstrap
  gives up a download that brings nothing for 60 seconds and tries again: the 475 MB of
  `linux-firmware` from a slow mirror held E2 and P2 until their time limit.

### Fixed

- The restore timeline's "Jump to date" now gives the focus to the entry it found every time:
  the entry took the focus in a frame of its own while the closing calendar handed it back to its
  button in a timer, and whichever ran last won (under load, the button).

### Security

None.

### Upgrade Notes

New images, a new agent and a new recovery ISO. One database migration (0105) adds the recovery
kind `oneshot` and a nullable column `endpoint_recoveries.oneshot` without a default, so no
table is rewritten. New optional variable `RESTOW_BAREMETAL_ONESHOT` (api, empty = off);
the `docker-compose.yml` of 0.5.2 stays.

- This is a pre-release: the updater offers it only on the update channel `beta` (`stable` leaves
  it out), and its images carry only the tag `0.5.3-rc.1`, not `beta`.
- The command on a fresh machine downloads the agent of this release from the instance; the
  agents of existing machines need no update for anything else in this release.

### Known Issues

- The command on a fresh machine has run end to end only in QEMU (O-E1: Ubuntu 24.04 with LUKS2
  and LVM onto a UEFI machine with a /32 and an on-link gateway; O-E2: Debian 12 with md RAID1
  onto a BIOS machine with two disks and DHCP). Real providers and real hardware are what this
  pre-release is for (docs/BAREMETAL-ONESHOT.md 19.4).
- The cases O-E3 to O-E6 are defined but not run yet.
- The known issues of 0.5.0 still apply.

### Verification

Before the tag, on wip/053-oneshot (CI run 44808973282, workflow_dispatch, all recovery jobs):
the recovery ISO built twice and bit for bit equal; the end-to-end cases E1, E2, P1, P2, O-E1
and O-E2 in QEMU/KVM passed. O-E1 and O-E2 run the command as the web interface shows it on a
Debian 12 cloud image, release the session over the API with its match code, and boot the
restored disks on the fresh machine; their first runs found that `oneshot.sh` handed curl the
target file as a second URL, so every download failed, fixed in this release. The installer
test (790) on release/0.5.3.

## [0.5.2] - 2026-11-20

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.5.2 bundles alert mails: a weekly restore check that rated dozens of SharePoint sites red
sent one mail per site, now the alerts that come in close together arrive in one mail per
recipient, at most one every 30 minutes; signs of an attack still go out at once. It also records
which options a OneDrive or SharePoint delta link was asked with, so a later change of them reads
the drive in full once instead of failing with 410 as 0.5.0 did, and tests the state a previous
release stored. Dependencies are updated. No database migration, no new setting.

### Breaking Changes

None. The integration API contract stays at 1.10.0.

### Added

None.

### Changed

- Alert mails are bundled per recipient: an alert mail that goes out at once (the recipient's mode
  is "immediately", or the event is critical such as `verify.red`) waits five minutes, and the
  next one to the same address at least 30 minutes after the last; then everything waiting for
  that address goes out in one mail ("Restore check failed: 6 objects", with the list). A weekly
  restore check that rated dozens of SharePoint sites red used to send one mail per site.
  Signs of an attack (`backup.suspicious`, `endpoint.suspicious_snapshot`), the bare metal
  recovery events, the freed disk reserve and failed deliveries still go out at once and take the
  waiting alerts along. Webhooks, the bell and test sends are not held (docs/NOTIFICATIONS.md,
  "Bundled alert mails").

- Tests: the Graph fake refuses a drive delta link asked with other `Prefer` options than the
  ones it was issued with, the way Graph does (410 `resyncRequired`, the `Location` refused
  too); an `[upgrade]` test backs up a OneDrive the way 0.4.x did and then the way this release
  does; `packages/core/src/graph/delta-options.test.ts` holds the options of every delta stream
  with their version, so a change of them fails until it comes with a new version and an
  upgrade test (docs/TESTING.md, "Regeln"). The OneDrive failure of 0.5.0 fails each of the
  three.

- Dependencies (Dependabot #108, #109, #110): better-auth and its passkey plugin 1.7.25, hono
  4.13.19 and @hono/node-server 2.1.8, nodemailer 10.6.0, mailparser 3.14.5, smtp-server 3.21.6,
  sanitize-html 2.18.2, @aws-sdk/client-s3 3.1170.0, @tanstack/react-query 5.107.1,
  react-hook-form 7.92.0, react-resizable-panels 4.24.0, lucide-react 1.73.0, commander 15.1.0;
  for the build vite 8.3.8, tailwindcss 4.3.5, @vitejs/plugin-react 6.3.0, biome 2.6.7; in CI
  docker/login-action 4.8.0. The journal test of a report whose parse runs over its time limit
  now sets a limit of 50 ms: mailparser 3.14.5 decodes its 24 MB in a few hundred
  milliseconds.
- Tests: the run drawer's test of the live channel no longer depends on the machine's speed (its
  detail poll runs on a test clock).

### Fixed

- OneDrive and SharePoint libraries: a snapshot now records the version of the options its
  delta link was asked with (`deltaVersion`, `DRIVE_DELTA_VERSION` = 2, the
  `Prefer: deltashowsharingchanges` of 0.5.0). When a later release changes those options, the
  next run reads the drive in full once instead of meeting a 410 first; snapshots of 0.5.0 and
  0.5.1 count as version 2 and go on incrementally. Users, groups and mail folders: a delta whose
  resync URL is refused as well now starts once more from the initial URL, as the drive delta
  does since 0.5.1.

### Security

None.

### Upgrade Notes

New images; no database migration, no new or changed environment variable, and the
`docker-compose.yml` of 0.5.1 stays. Pull the images of 0.5.2 and restart as for any update.

- Alert mails that go out at once now arrive up to five minutes later than before, and at most one
  every 30 minutes per recipient (docs/NOTIFICATIONS.md, "Bundled alert mails"). Webhooks and the
  bell are unchanged. Hourly and daily digests are unchanged.
- OneDrive and SharePoint libraries go on incrementally: the snapshots of 0.5.0 and 0.5.1 count as
  the current delta options.
- The agents, restow-pve and the recovery ISO change in nothing but their version: an update of
  the agents is offered as usual and is not needed for these changes. The public demo's
  `deploy/demo` is unchanged.

### Known Issues

- The known issues of 0.5.0 still apply.

### Verification

Before the tag, on release/0.5.2: the full test suite of the API against PostgreSQL 16 on the
alert bundling branch (4658), among them six new tests of bundled alert mails and two of the
bundle's mail text; the tests of the reports, updates and provider notifications of the API on
this branch (444); the Graph, OneDrive and report tests of `@restow/core` (293); the journal receiver tests of `ee/api` with mailparser 3.14.5, five runs in a row;
the install script's test (790); the release check (`scripts/ci/check-release.mjs --tag
v0.5.2`); the web tests (5103), among them the run drawer's test of the live channel, which
failed on busy machines when the drawer's 4 s poll fell into it and now keeps that interval on a
clock of its own (with a 4.5 s wait it fails as in CI without the change, and passes with it).

## [0.5.1] - 2026-11-20

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.5.1 is a hotfix of 0.5.0: after the update to 0.5.0 every backup of a OneDrive or a
SharePoint library failed with "410 (resyncRequired)", and this release fixes it. It also stops a
`chown -R` over a data folder from raising "Suspicious backup", lets the file restore columns use
the full height of a tall window, and keeps the release text within GitHub's limit. No database
migration, no new setting.

### Breaking Changes

None. The integration API contract stays at 1.10.0.

### Added

None.

### Changed

None.

### Fixed

- OneDrive and SharePoint libraries: every backup after the update to 0.5.0 failed with "Graph
  GET …/root/delta?… failed with 410 (resyncRequired)". 0.5.0 asks every delta page for sharing
  changes (`Prefer: deltashowsharingchanges`); Graph refuses a delta link stored without that
  header, and the resync URL it names in the 410's `Location` as well. The walk gave up after
  that second 410 and kept the old link, so each run failed the same way. It now starts once more
  from the plain delta URL, which carries no token Graph could refuse: the first run after the
  update reads the drive in full, the next ones continue with a link that asks for sharing
  changes. Until then, "Back up now › Full backup" on an affected OneDrive or library gets past
  it (a run still retrying from a checkpoint is cancelled first).
- Ransomware signals: the amount of change of a machine, a file share or a Proxmox VE container
  counted every file restic's summary called changed, also files whose owner, mode or ctime alone
  changed. A deploy that ran `chown -R` over 2,500 unchanged documents raised "Suspicious backup"
  with 2,867 new or changed files where the activity report of the same run had 11. The file
  count now takes the new files and the files with new content of the activity report
  (`restic diff`), and restic's summary only where a run has no report; a count is compared with
  the object's earlier counts of the same kind (docs/RANSOMWARE.md, "Signals per kind of
  object"). Earlier runs are counted the same way when they serve as the baseline, so no
  migration is needed. Bytes added and the other signals are unchanged.
- Release: the publish job of 0.5.0 stopped at GitHub's limit for a release text (125,000
  characters; the notes had 264,000) after everything else was done, and the release was
  published by hand with shortened notes. `scripts/ci/release-notes.mjs --max-chars` now points
  to CHANGELOG.md at the tag for the longest sections, never Summary, Breaking Changes, Security,
  Upgrade Notes, Known Issues or Verification, until the notes fit with room for the workflow's
  own part (images, digests, the `released:` line the updater reads); the workflow checks the
  final length before it signs the checksums.
- File restore and the restore points of a machine, a container or a file share: the list of
  machines stopped at 40rem and the list of restore points at 34rem, so on a tall window (1440p)
  both scrolled with half the window empty below them. From `xl` (machines) and `lg` (restore
  points) on they now reach down to the window's bottom edge like the folder list beside them,
  at least 24rem and 20rem; on narrower windows, where the columns stack, they stay as short as
  before.

### Security

None.

### Upgrade Notes

New images; no database migration, no new or changed environment variable, and the
`docker-compose.yml` of 0.5.0 stays. Pull the images of 0.5.1 and restart as for any update.

- The first backup of each OneDrive and SharePoint library after the update reads the drive in
  full, once (the stored delta link of 0.4.x cannot be used with 0.5.0's request for sharing
  changes). It takes longer than an incremental run; deduplication keeps the storage it adds
  small. The runs after it are incremental again.
- A "Suspicious backup" that 0.5.0 raised for a change of owner or mode alone stays as it is:
  check it as the alert says and mark it as a false alarm, which releases the retention hold.
- The agents, restow-pve and the recovery ISO change in nothing but their version: an update of
  the agents is offered as usual and is not needed for these fixes. The public demo's
  `deploy/demo` is unchanged.

### Known Issues

- The known issues of 0.5.0 still apply.

### Verification

Before the tag, on release/0.5.1: the OneDrive and Graph tests of `@restow/core` (228), among
them two new ones that replay a stored link and its resync URL both refused with 410 and fail
with the fix taken out; the ransomware tests of `@restow/core` (46) and the suspicion tests of
the worker against PostgreSQL 16 (22); the web tests of machines, restores and the kit (834)
and the web build; the CI script tests (198) and the install script's test (790); the release
check (`scripts/ci/check-release.mjs --tag v0.5.1`). The CI ran green on each of the four
branches merged here.

## [0.5.0] - 2026-11-18

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.5.0 restores whole Linux machines onto new hardware from a recovery ISO and proves it
first: a boot probe starts each backed up machine on other hardware in a lab and only then calls
it green. Alongside come restic repositories on copy targets that can become the primary, a
billing API for PSA tools, branded mails and reports, Proxmox VE selection by node, SQL Server
backups of Windows machines (preview) and many fixes. The update runs thirty-two database
migrations, and owners of the provider team receive critical events by e-mail from now on: read
Breaking Changes and Upgrade Notes before you update.

### Breaking Changes

- Phones are no longer a supported surface: on a smartphone every page shows a block page
  instead of the app (see Changed). Use a computer or a tablet.
- "Delete every backup" of a revoked machine is now delayed by seven days and may be requested
  only by an owner of the provider team, with a reason (see Changed). Scripts that called the
  removal with mode `delete` as a tenant administrator now get a refusal; the backups are no
  longer deleted at once.
- The agent no longer backs up its own state file, and LUKS key files are hidden from restore
  operators (see Changed): a restore of `/etc/restow-agent/state.json` from an older snapshot is
  refused with `endpoint-restore-path-locked`.
- Every owner of the provider team receives the critical events and the installation's own events
  by e-mail without opting in; an installation without a mail transport shows a lasting delivery
  failure alert until one is configured or the notification mail is marked as not needed.
- Whole machine backups of Linux machines are offered at once (the job switch "Whole machine");
  `RESTOW_BAREMETAL_PREVIEW=false` for the api hides them again.
- The integration API contract moves from 1.9.0 to 1.10.0; every change is additive (new
  endpoints, scopes and fields), and a tenant key can no longer carry the new provider-only scope
  `billing:read` (`api-key-scope-provider-only`).

### Added

- Billing figures for PSA and billing tools: `GET /api/v1/provider/billing` (integration API
  contract 1.10.0, additive; Service Provider) with the new scope `billing:read`, which only a
  provider key can carry (a tenant key with it is refused, `api-key-scope-provider-only`). Per
  tenant (not those being deleted): its customer number, status, one line per priced quantity
  (protected mailboxes, stored data, servers, clients, VMs, containers, file shares) with
  quantity, unit, unit price, the price's source (the tenant's own or the installation's) and
  amount, and its total, in the installation's currency; `complete: false` when a tenant's
  figures could not be read. It is the estimate of the web UI's price cards, so both always
  agree, live as of `generatedAt`; `?tenant=` or `?customerNumber=` (without case) narrows it to
  one tenant. Every read is recorded in the audit log of each tenant it contains
  (`api.provider.billing.read`). In the web UI the scope "Billing" is offered for provider keys
  only. A fixed monthly close with a webhook follows with 0.6.0.
- Emergency disk reserve and "Disk full" recovery without a shell (#98). When the disk under the
  database filled up to the last byte, PostgreSQL could not start and getting it back needed a
  shell or a rescue console. The api now keeps a file of real (random, never sparse) blocks on
  the volume `restow-data`, `restow-disk-reserve`, 2 GiB by default (`RESTOW_DISK_RESERVE_MB`,
  `0` = off). Below 1 GiB free on its disk (`RESTOW_DISK_RESERVE_FLOOR_MB`) the api frees it by
  itself, checked every 30 seconds and, without the database, every time the api container
  starts (before the migrations), so PostgreSQL has room to start again. Once the disk has room
  for the low-space threshold plus the reserve, it is written again. New installation events
  `installation.disk_reserve_released` (critical) and `installation.disk_reserve_restored`; a
  release while the database was down is announced once it is back. The low disk space warning
  names the reserve and the command that frees it; Installation › Database shows its state.
  New `restow disk-reserve status|release|create [--initial]|guard` (needs no database);
  `install.sh` writes the reserve right after the first start of a new server (0.5.0 and newer;
  on an existing one only under the api's own room rule). Only a file that begins with the
  reserve's mark is ever replaced or deleted (never a link or another file at the path), one
  writer at a time, and the check at the container's start gives up after 30 seconds. Without the opt-in updater
  the database's disk is now watched too, read on `restow-data` next to the named volume
  `pgdata` (not for a database moved to a host directory). The bell names the system disk in its
  low-space line. One disk, one warning: where the database, the local repository and the system
  disk lie on the same device (the standard installation), a low disk raises one warning that
  names every place on it (`details.disks`) and the reserve once, instead of up to three;
  Installation › Database shows them as one disk. Known limits: the reserve protects only its own disk (not a database moved
  elsewhere), a snapshot of a copy-on-write file system keeps its blocks, and a disk that fills
  within 30 seconds can still reach 0 bytes until the next check. docs/DATABASE.md, "Disk full"
  (safe cleanup, what never to delete, freeing the reserve by hand).
- Size and space guard of backup runs (#99). By default Restow only warns about an unusually
  large run and holds a run only for space: a run that passes its size limit goes on and raises
  the notice `backup.unusually_large_notice` once per run (a warning, not critical, no hold; on
  Warnings with "Hold such runs" for its object), unless the size check of the tenant or the
  object is set to `hold` (new setting `mode`, `warn` by default; `run_size_runs.noticed_at` and
  `notice`, migration 0098). One run that adds far more than usual (an 879 GB
  recycle bin) no longer goes unnoticed, and no run fills the storage: every run is measured while it writes, restic runs of
  machines, file shares and Proxmox VE containers at the server's restic endpoint before every
  upload, mailbox, OneDrive, SharePoint and IMAP runs before every pack. A run is flagged when it
  passes 10 times the median of its object's last 10 runs (at least 10 GiB, or the object's own
  limit; first backups are not checked unless a limit for them is set), or when it would leave a
  target that reports its space less free than it keeps (the index and snapshot that finish a run
  excepted): 5 % of its size, at least 20 GiB, at most 500 GiB, never more than a quarter of a
  small target, adjustable for the installation (Installation › Database, owner), a tenant
  (Warnings, "Size check", on its own targets; on the shared default target the installation's
  rule applies) and a storage target (its card; `/api/v1/run-size/targets`), audited
  `backup.space_rule_changed` (`settings.run_space_rule`, `storage_targets.space_rule`,
  migration 0097). A run that begins a new repository is a first run, and the history starts with it.
  A machine backed up as a whole is compared with its whole machine runs only, so its first whole
  machine backup after the switch is a first run as well.
  What the guard knows of a run (bytes stored, "continue once" used) survives an api restart and
  a retry (`run_size_runs`, migration 0096); a database error is a 503 restic retries, never a
  refusal. A hold for space ends by itself once the target has room, or when its space rule is
  switched off; "continue once" lifts the size rule only and is refused for a hold for space. A
  hold of a removed object ends, and a settings change ends the holds it no longer makes. A held run (for space, or for its
  size in `hold` mode) ends without a restore point
  (restic: 403 `run-size-held`; mail: failure `storage.run_held`), the new critical event
  `backup.unusually_large` goes out once, and every further run of the object waits. Under
  Warnings, "Held backups", an administrator lets it continue once, raises the object's limit or
  switches the check off for it; the tenant's settings (warn or hold, factor, minimum, first
  backups, the space rule) are there too. New tables `run_size_holds` and `run_size_settings` (migration 0095,
  tenant isolated), `/api/v1/run-size` (holds, continue, raise, settings), audit events
  `backup.size_hold_continued`, `backup.size_limit_raised`, `backup.size_guard_changed`. Proxmox VE
  VM block backups are measured too: before every pack the server stores from a run's blocks, in
  new chunk bytes after deduplication, against the guest's earlier VM runs; a VM run without a
  base restore point (the first backup, bases removed, every disk resized) begins a new chain and
  is never flagged, and a full read after a lost dirty bitmap counts only what changed. A held VM
  run gets 403 `run-size-held` at its next frame and ends `storage.run_held`. Not yet: the largest
  new folders of a held run, and per-job settings for a job of several objects (the setting is
  per object). docs/STORAGE.md, "Unusually large runs".
- Repository copies: the restic repositories of machines (`endpoints/<id>/`), Proxmox VE
  containers (`pve-guests/<id>/`) and file shares (`file-shares/<id>/`) are now kept on every
  copy target of the tenant, not only on the primary. Until now a copy received only the chunk
  store (mail, Microsoft 365, the archive, VM disks), so servers, containers and file shares had
  no second copy inside Restow. The worker creates a repository at the same prefix on each copy
  target (`restic init --copy-chunker-params`, the same repository password) and fills it with
  `restic copy`: after each backup run (several runs between two passes are one copy) and at
  least once a day, so a copy target that was down or was added later catches up. Only restore
  points the server recorded are copied. Retention on the copy follows the primary's (a
  machine's grouped retention, the pruned restore points of containers and file shares, holds on
  suspicion) under the new deletion pass `repository_copy_retention`: restore mode stops
  deletions on a copy while copying goes on, a write-once copy target keeps everything, and the
  prune is the one for a full target. After every copy `restic check` reads the copy's structure,
  once a week a sample of its data. New table `repository_copies` (migration 0093, tenant
  isolated); `GET /api/v1/storage/repository-copies` (per copy target: "x of y repositories
  current") and `GET /api/v1/storage/repository-copies/objects/:id` (per machine, container or
  file share: "Copy on <target>: current / n behind / failed (reason)"), both shown in the web
  interface. New catalog event `storage.copy_behind` (warning) when a copy is not current for
  more than two days. When the primary lost a repository, the snapshot list, browsing, file
  downloads and full restores read it from the copy: a machine's restore through its agent
  (for the run of such a restore task the restic endpoint serves the machine from the copy
  and takes its lock there; every other upload is refused, a backup never lands in a copy), a container's restore, restore check and boot
  test on the Proxmox VE node, and a file share's restore back into the share. The server hands
  restic the id under which the copy holds the restore point (`restic copy` keeps the recorded
  one as `original`), so nodes, runners and agents need no update; a restore point the copy
  does not hold is refused with `storage-restore-point-not-on-copy`. The run says which target
  it read (`stats.readFrom`, shown in the run's details and on the guest's page), and the audit
  log too (`readFrom` on `endpoint.restore.requested`/`.finished`, new actions
  `pve.restore.read_from_copy` and `file_share.restore_read_from_copy`). The server's own
  repository checks stay on the primary and are red or incomplete, never green, while it does
  not hold the repository. A `move` and the repository repair leave repository copies on copy
  targets out
  (docs/STORAGE.md, "restic repositories on copies", "Restoring from a copy" and "Known
  limitations"). The first pass
  after the update copies every repository once, 25 repositories per pass, and needs their size
  on each copy target. Purging a file share now also deletes its repository copies.
- "Make primary" for a tenant with containers, machines or file shares (docs/STORAGE.md,
  "Promoting a copy"). A copy target can become the primary once it holds everything the
  primary holds: every pack, manifest, key and archive record, and the repository copy of
  every restic repository (its last copy succeeded, passed its check and started after the
  object's newest restore point). Before, a tenant with any restic repository could not
  promote at all and had to "move". The dialog asks the server first
  (`GET /api/v1/storage/targets/:id/promotion`) and lists every reason it would refuse, each with
  what to do: an active machine, a running backup, storage jobs, a repository repair, a running
  copy pass, every repository whose copy is not complete with its state, missing files. "Catch
  up now" (`POST /api/v1/storage/targets/:id/catch-up`, audit `storage.target.catch_up_started`)
  queues a storage check that mirrors the copies and asks the worker for the copy of every
  repository behind (picked up within 30 seconds); the dialog shows the progress, and "Make
  primary" is enabled once the server says the copy is ready. The promotion lists the
  repository copies, checks that every restore point the server keeps is there, rewrites the
  recorded snapshot ids to the copy's in the switching transaction, and retires the old primary
  read-only (`previous`), as a `move` does. New problem types `storage-switch-blocked-by-jobs`,
  `storage-copy-pass-running` and `storage-repository-copies-incomplete`. Active machines still
  block every change of the primary (`storage-active-endpoints`), now shown before the click.
  The promotion keeps restic's persistent id of every restore point it carries over (new table
  `restic_snapshot_origins`, migration 0099, tenant isolated), so another copy target still
  finds them once the promoted primary is lost, and can be promoted in turn. A machine's
  promotion requires every snapshot a record still names and the primary holds (held ones, SQL
  backups); the copy pass copies everything while a hold, a revoked machine or a write-once
  primary keeps more than the retention rules, and a machine's retention and removal jobs no
  longer run beside a promotion, nor do a file share's retention and purge or the retention of
  containers (they hold the tenant's repository-copy lock shared; queued jobs wait up to half an
  hour). A machine's snapshot no run dated that a record still names is copied too. When the
  primary cannot list a machine's repository, the promotion checks it against the records and
  the copy's state and names it (`primaryUnreadable`); each listing is limited to five minutes.
  The listing comparison moved to
  `POST /api/v1/storage/targets/:id/promotion/check` (right to operate).
- Modules of the installation: the setup wizard of a new installation asks "What do you want to
  protect?" with a box per module (Microsoft 365, IMAP mailboxes, Mail archive, Servers & clients,
  Proxmox VE; all ticked to begin with, at least one), and Installation › Server & operation ›
  Modules switches them on and off later (`GET`/`PUT /api/v1/settings/modules`, owners and
  administrators, audited as `settings.modules.updated`). A module that is off is only hidden: its
  menu entries and command palette commands, its cards on the overview, its sections of the tenant
  and the installation page, and its entries where something new is created (the tabs of
  Connections, the job type under "New job"). Nothing is deleted, no job stops and no API route
  refuses anything. The Modules page says what a hidden module still holds across all tenants,
  with counts, and its pages stay reachable by their address, with a discreet line that the module
  is hidden in the navigation. An installation that updates keeps every module on (migration 0094
  stores only the modules switched off); a restore from a dump and a worker node are not asked.
  `GET /api/v1/me` carries the enabled modules as `modules`.

- Machines: a scheduled deletion of a revoked machine's backups can be cancelled until the worker
  starts (Cancel deletion on the machine's page and in File restore, `POST
  /api/v1/endpoints/:id/remove/cancel`, provider owners, audited as `endpoint.removal.cancelled`).
  Two new catalog events: `endpoint.backups_deletion_scheduled` (critical, so it always reaches
  the bell and the provider's mandatory recipients at once) when the deletion is requested, and
  `endpoint.backups_deleted` (info) when the worker has deleted them, with the number of files and
  snapshots and the last measured size, also recorded in `endpoint.removal.completed`.
- Optional prices per protected unit and month next to the mailbox and storage prices
  (Installation › Prices, and per tenant with Service Provider like the other tenant prices): per
  server, per client (the agent machines by their profile), per Proxmox VE VM, per container and
  per file share. A unit counts while it is protected: a machine that is active, not removed and
  in a backup job; a guest in an active PVE job (not retired, excluded, a template or a restored
  copy outside a job); a file share that is not retired and is in an active share job. An empty
  price bills nothing. `GET /api/v1/settings/pricing/estimate` adds the counts, the prices and an
  amount per line (existing fields unchanged); the price cards list a line per priced type and the
  capacity table names the units under each tenant's amount. The audit log redacts the new prices
  for tenant readers like the existing ones.

- The setup wizard and `install.sh` ask first, after the language, what to set up: a new
  installation, a restore of an installation from a database dump, or a worker for an existing
  installation on another host (with the note that real replication, a second server that takes
  over, is in development).

- Restore an installation from a database dump (docs/DATABASE.md, "Restore an installation from
  a dump"), in the setup wizard (upload the dump in parts or pick one the updater kept) and with
  `install.sh --restore <dump> [--env-from <old .env>]`. The dump goes into a database of its own
  while worker and scheduler stay stopped; `restow restore prepare` migrates it, switches restore
  mode on in it before anything else (source `setup`), checks that `RESTOW_MASTER_KEY` opens
  every tenant key and the installation's secrets (a wrong key is refused and nothing changes;
  install.sh exit code 11) and compares the storage targets of the restored configuration; after
  the report and a confirmation `restow restore activate` makes it the live database, and only
  then worker and scheduler start. The setup token is still required; the first admin and the
  other steps of a new installation are skipped, the dump brings its users. Installation ›
  Restore mode lists what to check before ending it, and an administrator who is not the owner
  sees the switch closed with the reason. Without the updater the wizard shows the restore by
  hand on that server (`install.sh --restore` is for a fresh host); when an activation does not
  finish, its last step shows the updater's reason and the commands to finish or undo it, and a
  plain `install.sh` run over an interrupted `install.sh --restore` starts nothing (`--restore`
  again undoes it and starts over).

- Installation › Cluster and worker nodes on other hosts (docs/SIZING.md, "Several hosts: worker
  nodes"): the nodes with their processes and releases, what a node needs per storage target,
  how the database is reachable, and one-time join tokens (shown once, single use, short-lived,
  revocable, audited) for `install.sh --join` on the new host, which runs only a worker (and a
  standby scheduler with `--standby-scheduler`) from the new signed release asset
  `docker-compose.worker.yml`. A node gets database logins of its own (removed with the node),
  the master key and the storage settings, never the owner's credentials: its installation login
  switches to a node role without the sign-in tables, the provider team, the join tokens or
  CREATE on the database, and join tokens are stored as a hash keyed with a secret no node gets.
  `install.sh --allow-worker <address>` on the main host publishes PostgreSQL with TLS for that
  host only (by default it is not published); `install.sh --update-worker` updates a node. The
  worker and the standby scheduler of a node check every 30 seconds and do no work, and take or
  keep no scheduler leadership, while the database is newer than their image or an update to
  another release is under way on the main host.

- Restore mode after restoring a database dump (docs/STORAGE.md, "Restore mode and progress
  markers"): while it is on, Restow deletes nothing (no retention, no clean-up, no purge, no
  restic forget or prune), holds every job created before the restore instead of resuming it,
  and keeps running new backups and checks. A banner on every page tells provider
  administrators; Installation › Restore mode compares every tenant's storage targets with the
  database, lists refused deletions, held jobs, key versions found in storage and wrapped keys
  that differ, imports those key versions and lets a provider owner end it with a recent
  sign-in, a description of what was checked and a choice what happens to data only storage
  knows (kept for good by default). The command line has `restow restore-mode status`, `on`,
  `check`, `import-keys` and `off`, to be run before the worker starts after a rollback. The
  alerts `installation.restore_mode` and `installation.key_mirror_conflict` can be put into
  notification rules by provider administrators.

- Notification recipients of the provider (docs/NOTIFICATIONS.md): Installation › Notifications
  lists who receives alerts about every tenant and about the installation itself, each with a
  column of events, the summary reports it wants and a delivery mode per severity. The owners of
  the provider team are recipients of their own and cannot be removed; an owner can mark further
  recipients as mandatory, and only an owner can change a mandatory recipient's address or remove
  it (the API refuses an administrator's list that leaves one out or redirects it, 403
  `owner-required`). Owners and mandatory recipients are the floor: they always receive the
  critical events and failed deliveries, whatever their column says, so such an alert can never
  end with nobody. The provider's deliveries carry no tenant, and Row Level Security keeps them
  (and the provider's addresses) from every tenant session (`GET`/`PUT
  /api/v1/settings/notification-recipients`, `POST …/:id/test`).
- Critical events: `backup.suspicious`, `endpoint.suspicious_snapshot`, `scrub.corrupt`,
  `verify.red` and `installation.disk_low` are marked critical in the catalog: always sent at
  once, always to the floor, always in the bell.
- Alerts about failed deliveries (`notification.delivery_failed`): a mail the server refused for
  good, a mail that failed after every retry, the mail transport being down, or a webhook that
  keeps failing (at once on a final answer, else after three failed attempts over at least 15
  minutes) raises one alert per episode. It always reaches the bell and the floor and is never
  sent through the channel that failed; the mail transport being down reaches the tenants'
  webhooks that listen for it and names no tenant's rule nor carries the server's answer, and a
  sender the SMTP server refuses (5xx at MAIL FROM, or at RCPT TO or DATA with an answer that
  names the sender, new reason `smtp_sender_rejected`) counts as the transport being down, not
  as every recipient failing; an alert about a failed delivery never raises another
  one. Recipients show a failure badge, webhooks their health (`health` in the webhook API, the
  matrix and `deliveryProblems` on the rules), and every episode ends with the next delivery that
  gets through. Asynchronous bounces are not detected (the notification mail has no inbox).
- Digests: every e-mail recipient chooses per severity whether alerts come at once, in an hourly
  digest (at the next full hour) or in a daily digest (07:00 in the tenant's time zone, else the
  installation's as chosen in the setup wizard or under Installation › Server, whichever process
  raised the alert). Critical
  events and failed deliveries always come at once; webhooks and the bell never collect. The
  delivery log shows held rows with the time their digest goes out.
- Summary reports daily, weekly and monthly (Business): a schedule rule takes a calendar cadence
  (the previous day, Monday to Sunday or calendar month in its time zone) and can attach the PDF
  statistics report. Tenant notification recipients can choose the daily and the monthly report
  next to the weekly one. The provider gets its own daily, weekly or monthly summary across every
  active tenant, with the PDF (`/api/v1/settings/summary-reports`).
- Customer monthly report (Service Provider): an HTML mail and a PDF for a tenant's contacts that
  receive it (contacts gain "Receives the monthly report"), on the day and hour the provider
  chooses, in plain language and without prices: what is protected, backup success, proven
  restorability, restores, storage used, the most frequent causes of failed backups and the
  suspicious findings (`/api/v1/tenants/:id/customer-report`, with a preview and a test send).
- Branding (Business for the provider, Service Provider for a tenant's own): logo (PNG or JPEG,
  at most 512 KiB, metadata removed, every SVG refused; a PNG's header must be valid and its
  image data must inflate to exactly the size the header announces, so a decompression bomb is
  refused without being inflated, and every row must name a filter type the specification
  defines, so a damaged logo cannot crash the PDF reports later), accent colour (contrast-checked against white and dark text),
  sender name, From (SMTP: only the configured sender or an allowed sender address, checked on
  save and again for every mail, so a From the mail settings no longer allow falls back to the
  configured sender; Microsoft 365 and Google Workspace keep their mailbox), Reply-To and a
  footer with the imprint. Mails carry the logo as an inline attachment (nothing is loaded from outside, no
  tracking); the PDF reports carry logo, accent and name. Discord posts with the brand as sender
  and avatar, Teams cards get the logo and an accent band, Slack the name (newer Slack apps ignore
  it). The logo and the band are served from `/api/v1/public/branding/…` on the public https
  address, by an unguessable token and nothing else (`/api/v1/settings/branding`,
  `/api/v1/tenants/:id/branding`). Community keeps the product name only; stored branding is
  ignored while its edition is not in effect.
- Allowed sender addresses for the SMTP transport (`mail.allowedSenders`, exact addresses or
  `@domain`, at most 20).
- The web interface of these: Installation › Notifications (the provider's recipients with
  Owner and Mandatory badges, a matrix whose floor cells are locked, a delivery mode per
  severity, the summary report rows with their PDF switch, a test send and a failure badge per
  recipient) and Installation › Branding (logo upload checked for type and size before it goes
  out, contrast readout that keeps the save closed below 4.5:1, From checked against the allowed
  senders and locked for Microsoft 365 and Google Workspace, a preview of alert, digest and
  summary in a frame without any permission, a test mail). The tenant page gains Branding
  (provider administrators only: use the provider's branding, or the tenant's own) and, under
  Notifications, the delivery modes, the daily, weekly and monthly reports and failure badges per
  recipient plus the customer monthly report card; contacts gain "Receives the monthly report".
  The notification matrix shows locked bell cells, digest chips and a warning sign on failing
  channels; webhooks show a failing badge and a health banner; the report dialog offers the
  calendar cadence and "Attach PDF statistics"; the delivery log says which digest a row waits
  for and, across tenants, whose audience it is. A locked feature names the edition that adds it.
- Windows machine facts (W1, docs/BAREMETAL-WINDOWS.md): a Windows agent reports its version
  with build and update revision (the operating system line of the machine now reads e.g.
  "Windows Server 2022 Standard 21H2 (build 20348.2340)"), the product and installation type,
  the domain, the roles that need more than a file backup (domain controller, DFS replication,
  Exchange, Hyper-V, SQL Server), its SQL Server instances and the drive encryption state of its
  volumes. The machine page shows them in a card of their own.
- Fixed app warnings (W1): a Windows machine with SQL Server, Exchange, Active Directory or
  Hyper-V shows on its page, and each of its backup runs carries as a notice, that the file
  backup holds the files of open databases but is no restorable backup of these applications.
  The SQL Server part disappears once the native SQL Server backup covers every database.
- Native SQL Server backup (W2a, preview): a machine job can switch it on for its Windows
  members. After the file backup the agent makes a copy-only full backup (COPY_ONLY, CHECKSUM,
  NO_COMPRESSION) of each database of each instance into a staging folder and stores it in a
  restic snapshot of its own per instance (one `sql` run each); the customer's own backup chain
  stays untouched. The agent signs in with its service SID `NT SERVICE\RestowAgent` and
  integrated authentication; no SQL credential is stored anywhere. The machine page has a SQL
  Server tab: the instances with the sign-in state and the T-SQL block a DBA runs once
  (sysadmin or a small set of rights), "Check sign-in", and every database with its recovery
  model, the newest backup and a rating (not backed up, not checked yet, checked, damage found,
  check overdue). New tables `endpoint_sql_databases` and `endpoint_sql_backups` (migration
  0092, Row Level Security); the LSNs of each backup come from `RESTORE HEADERONLY` of the
  agent's own file. The staging files are deleted after the snapshot and on every other way out
  of the run (a failed or half-written backup, a stop, a failed snapshot). A job's own staging
  folder must be new or empty below a folder only administrators can change; the agent takes it
  over and marks it, and refuses a folder that already holds other files.
- Restore under a new name (W2a): a backup of a database is restored next to the existing one,
  which is never replaced; the agent fetches the file from the repository, checks its SHA-256,
  moves every file into the default folders of the target instance and optionally runs DBCC
  CHECKDB on the copy. The name is checked again in the batch of the RESTORE; after a restore
  that failed or did not end, the agent drops the new name only while it is still restoring,
  and the run names anything left behind with its files. Requested and finished restores are
  audited.
- Restore script for another machine (W2a): for each backup the SQL Server tab offers a
  PowerShell script that fetches exactly that file with restic, checks its SHA-256 and restores
  it under a new name with fixed T-SQL and parameters only, without this server. It works in a new
  folder of its own (below `-StagingDir` or TEMP) that only SYSTEM, the administrators, the user
  and the SQL Server service of the target instance can open, and deletes only that folder; since
  restic restores the permissions stored with the backup (which grant only the SQL Server service
  of the source instance), the script sets that access again on everything it fetched before the
  file is read, and refuses links. The download is audited and carries no secret.
- CHECKDB verification (W2a): once a week at the job's check slot (default Sunday 03:00 in the
  zone of its schedule) the server plans a `sql_verify` task per instance; the agent restores the
  newest full of each database from the repository under a check name, runs DBCC CHECKDB on it
  and drops it. The server judges: green only after a clean CHECKDB of the backup fetched from
  the repository, red only with evidence (CHECKDB consistency errors, a damaged backup, another
  SHA-256), incomplete otherwise (no space, a time limit, a CHECKDB that stopped because tempdb or
  its log ran full, memory ran out or the connection broke). A copy of `master` under a check
  name reports the server-level entries of its catalog as CHECKDB errors (8992); when those and
  the lines that count them (8990, 8991) are its only errors, the check of `master` is incomplete
  (`sql_verify_system_db`), not red. A failed check names the numbers of all CHECKDB errors.
  Restore and check leave a reserve
  free on the volumes they write to, at least 1 GiB and a tenth of the volumes of the data and
  log files, so the live databases there can keep growing. New alerts `endpoint.sql_red`,
  `endpoint.sql_recovered` and `endpoint.sql_overdue` (more than 8 days without a clean check).
  The job editor keeps the check slot at least an hour off a daily backup.
- CI for the SQL path (`.github/workflows/sql-server.yml`): the T-SQL of the agent against the
  SQL Server Linux container (Developer edition, which has the backup compression the
  NO_COMPRESSION check needs), the multi-volume shadow copy finding on a Windows runner with plain
  files and again with the data and log files of a SQL Server database under load, and the whole
  path (sign-in, backup under load, verification green and red, restore under a new name, the
  rendered restore script on a second instance with its default staging folder) with SQL Server
  Express 2019 and 2022 on Windows runners. Release builds call it strictly.

- Installation › Capacity planning (`/resources`, formerly announced as "Soon"): utilisation and
  growth per tenant and per repository, with a plain forecast such as "full in about 120 days".
  Provider admins only; a member of the provider team limited to some tenants sees those. Key
  figures on top: what is stored in total, the growth per day, the free space of the server's
  system disk with the day it runs out at its trend, the repository that runs full first, and
  the tenants near their quota. The table below has one row per tenant with what it stores (the
  chunk store plus the restic repositories of machines, file shares and containers, as on the
  start page), its growth per day over 7, 30 and 90 days, the free space of its repository, the
  day it runs full and its quota. It sorts by the day it runs full (soonest first when the page
  opens), by growth, by what is stored and by name, and the filter "Near quota or full" keeps
  the tenants whose machine or file share quota is near or used up or whose repository runs full
  within 90 days. A row opens in place and shows how the figures come about (what the growth is
  read from, the estimate, the limit) and the tenant's repositories: the chunk store's targets
  (primary and copies, with their kind, status and bytes) and each machine, file share and VM or
  container with its bytes, its budget, its quota level and its growth.
- The forecast is never shown as a fact, and never in green. It is the estimate of the start
  page's storage growth chart (a straight line through the history, from 90 days of history on a
  band between the slowest and the fastest week) and says "about" and "estimate". A day appears
  only where a limit is known: a local repository that the tenant has to itself. Where there is
  none the cell says why: "S3: no limit known", "Shared default repository", "Not enough
  history", "Limit unknown", or that machines, file shares or containers write there as well and
  a week of daily measurements is still missing. The free space of a repository is the
  provider's disk and appears on this page only.
- Daily size samples: once a day and tenant the worker writes down the bytes of the chunk store
  (the sum of its packs) and of every restic repository (`repository_bytes` of each machine,
  file share and container) to the new table `storage_samples` (migration 0073, Row Level
  Security like the other tenant tables, kept 400 days; the endpoint monitor does it with its
  five-minute pass, a tenant at most once per UTC day). A restic repository keeps no history of
  its size, so its growth is known from the day this version is installed; the growth of the
  chunk store no longer shrinks afterwards when packs are pruned. Until a tenant has a week of
  samples, its growth is read from the dates of its packs (the chunk store's net growth, as the
  start page does), and the day it runs full is then not given while machines, file shares or
  containers write to the same repository. Nothing existing is rewritten by the migration.
- The api answers `GET /api/v1/capacity` (the tenants with the installation's figures) and
  `GET /api/v1/capacity/:tenantId` (one tenant's repositories) for provider admins. The list of
  every tenant needs `dashboard.allTenants`, like the provider view of the start page; without
  it the answer is the installation's one tenant (the oldest the viewer may enter) and the page
  says that the comparison comes with Service Provider. A tenant's figures are read in its own
  transaction, a few tenants at a time, and kept for 30 seconds for every viewer.
- A new release is easy to see now. For provider administrators a small blue dot (the accent
  colour, never green) appears beside "Version x.y.z" in the sidebar footer, on the menu entry
  "Server & operation" and on "Updates" in the list of sections of the installation page. Its
  tooltip and its text for assistive technology read "Update to x.y.z available"; it breathes
  gently unless the system asks for reduced motion. The provider team's owner, who may install
  the update, also sees a slim blue bar above the top bar: "Restow x.y.z is available", with
  links to the release notes and to Updates. It can be closed; this browser remembers that for
  that version only, so a newer release shows it again. Tenant users see neither the dots nor
  the bar. An announced, running or planned update, a pause for one and a failed one keep the
  place of the bar.
- Windows agent (preview), groundwork: `agent/build.sh` builds a fifth target, `windows-amd64`,
  with `restow-agent.exe` and the pinned `restic.exe` 0.19.1 (from restic's `.zip`, SHA-256 in
  `agent/tools.env`, checked before unpacking), and the image serves it under
  `/srv/agent/<version>/windows-amd64/`. There is no Windows on ARM. The plan is
  docs/WINDOWS-AGENT.md.
- Windows agent (preview), the parts that depend on the system: the Windows service
  `RestowAgent` under LocalSystem, set up through the service control manager (delayed start,
  restart after a failure and after a self-update, a reduced list of privileges, its own
  service SID), with `restow-agent run --service`; the state in `C:\ProgramData\Restow` behind
  a folder only SYSTEM and Administrators may open, the agent secret and the repository
  password additionally encrypted with DPAPI; the trust check reads owners and permissions
  (no folder anyone else can change, no link, junction or mount point); the run lock, the
  power state, the privilege check (SYSTEM or an elevated administrator), the event log
  (source `Restow`); restic and every hook run in a Job Object, restic is asked to stop with
  CTRL_BREAK, hooks run in Windows PowerShell with an exit code you can rely on; the
  self-update replaces the running `restow-agent.exe` by renaming it to `.prev`; restores go
  to `C:\Restow-Restore-<time>` unless a target is given, never into Windows, Program Files or
  the agent's own folders.
- `GET /install/windows.ps1`: the installer for Windows PowerShell 5.1. It checks the release
  signature itself, with its own Ed25519 check written in PowerShell (no other tool needed),
  before anything is run, shows the fingerprint of the release key and takes a pin
  (`RESTOW_RELEASE_KEY_FINGERPRINT`); it stages the download in a folder only SYSTEM and
  Administrators may open, refuses `C:\ProgramData\Restow` or `C:\Program Files\Restow` when
  someone else prepared them, starts itself again as 64-bit from a 32-bit host and refuses
  Windows on ARM and Smart App Control. `-Uninstall` removes everything. `restow-agent.exe` and
  the script carry no Authenticode signature in this preview.
- Windows agent (preview) with shadow copies: Windows machines on x64 can be enrolled (the
  dialog offers Windows labelled "Preview" and shows the PowerShell command, the fingerprint of
  the release key and the SHA-256 of `windows.ps1` for the way without `iex`; the machine list
  and the machine page mark a Windows machine "Preview" as well). Backups run from a volume
  shadow copy (VSS) through restic's `--use-fs-snapshot`, with removable, FAT and exFAT volumes
  read live. The shadow copy is a switch in the machine's settings, on by default.
  Windows on ARM is refused by the installer and the server.
- Agent policy "When the file system snapshot fails" (`snapshotOnFailure`), on the levels of the
  installation, the tenant and the job and lockable like the others: back up without the
  snapshot and end partial with a clear run error (the default), or stop the backup. The same
  setting will serve LVM, btrfs and APFS snapshots. Every backup report carries a new field
  `consistency` (method, state, the volumes read live), and the run shows it as "Shadow copy
  (file consistent)", "Partly without a shadow copy" or "Without a shadow copy". New run errors
  `snapshot_failed`, `snapshot_unavailable` and `snapshot_cleanup_failed`, with explanations
  and steps in German and English. restic ends with exit code 0 when a shadow copy fails; the
  agent reads restic's own error entries, and when VSS cannot be used at all it backs up a
  second time without it.
- Restores onto Windows machines: the dialog takes `D:\Restore` and checks the Windows rules
  before the request is sent (local drive, no network path, not in Windows, Program Files or
  the agent's data), the API checks them again, and snapshot paths read `C:\Users\...`.
  Mixed backup jobs: each agent takes only the folders written for its system and logs the
  others once.
- Windows defaults: the browser, thumbnail and Windows caches and the data of Defender, Search
  and error reporting are excluded; the agent itself always leaves out the paging and
  hibernation files, System Volume Information, the recycle bin and its own folder, compares
  patterns without case and does not download online-only OneDrive files.
- CI: a job on a Windows runner runs gofmt, `go vet` and the agent's unit tests natively, and
  the agent job vets every package for Windows and checks that `restic.exe` still prints the
  snapshot error texts the agent will recognise. The release runs `restow-agent.exe` and
  `restic.exe` on a Windows runner before the checksum list goes on the draft for signing; the
  request to sign names the SHA-256 of both and reminds of the Defender submission, and the
  release notes list them. The Windows job also creates and deletes a test service, checks
  DPAPI, the trust check on real folders, Job Objects and the exit codes of PowerShell hooks,
  and runs the installer tests: its Ed25519 check against Go's on the RFC 8032 vectors and
  some hundred mutated signatures, the signature fixtures, and a full installation against a
  test instance.
- Proxmox VE, "New data per backup" (#58): a guest's page shows above its restore points a bar
  chart of what each of its newest 30 backups added to the repository, oldest left, coloured by
  type (first backup, incremental, full read) from the categorical chart palette, never green.
  A first backup far above the follow-ups (more than four times the largest) is cut at the top
  of the scale so the follow-ups stay readable, and the chart names it with its real size.
  Screen readers get a sentence with the range and the newest figure, and "Show as table" lists
  every bar with its time, type and size. A machine's Snapshots tab shows the same chart over
  its newest 30 snapshots that carry what they added, from the snapshot list the tab loads
  anyway (restic runs once). A machine's snapshots carry no type, so there a backup is cut when
  it stands more than four times above the next smaller one (its first backup, typically) and at
  least two backups remain below it; it is named with its real size like a guest's. The chart is
  a kit part (`NewDataChart`) on the shared chart card.

- Updater: after an update succeeded (the new version answers and the run is recorded as
  succeeded), it removes the images of earlier releases and keeps those of the version that runs
  now and of the version before it, for a rollback by hand. Only Restow's own images go: every
  name of the image must be in a repository of the installation (application and web image, the
  other build's twins, the local names of `source` mode, the images Compose resolves for api,
  worker, scheduler, updater and mounter; the edge image is only kept, as an override may run a
  stock Caddy there), its release must be older than the previous one (by its version label or
  `RESTOW_VERSION`; by a version tag only in the Restow repositories), no container may use it
  (running or stopped, of any project) and the project must not be configured with it. It is
  removed by its image ID, never forced; an image with several names first loses the others,
  each only while it still names that image. The command runners refuse `docker image rm` with
  anything but image IDs or one name with a tag or digest, `--force`, `rmi`, `image`, `builder`
  and `system prune` and `--rmi`. Nothing is
  removed after a failed, rolled back or interrupted run, and a removal that fails is logged and
  leaves the update succeeded. The run's log says how many images went and their size, the finish
  step carries the numbers. docs/UPDATING.md, "Old images".
- Public demo: in follow mode `reset.sh` checks the free space on Docker's data root before it
  pulls a release (`RESTOW_DEMO_MIN_FREE_MB`, default 4096, `0` turns it off) and stops with a
  log line while the demo keeps running when it is short or cannot be measured. After a
  successful reset it removes the images of the releases it followed before, except the one
  before the current release (in SemVer order, `rc.10` after `rc.9`), and after every
  successful reset the demo's own earlier images that have no name any more (by ID, never
  `docker image prune`, which would also take a co-hosted production stack's) and the build
  cache older than a day, host-wide (`RESTOW_DEMO_PRUNE_BUILD_CACHE=false` leaves it alone;
  deploy/demo/README.md, "Disk space").

- Restore explorer: a person's entry has a new area "Teams & sites" (#89) under Mail, Calendar,
  Contacts and OneDrive. It lists the SharePoint sites and Microsoft 365 group mailboxes (Teams
  included) the person owns or belongs to, owned ones first, each with the role (Owner or Member,
  neutral, never green), its kind, its newest restore point, and "No backup yet" or "Removed"
  where that applies. A click opens the site or group mailbox on its own restore points; it stays
  listed under "SharePoint & Teams" as well, and a restore started from here follows exactly the
  rules of that section. The area is shown to restore operators and administrators only, like
  sites and group mailboxes everywhere else. Listed are objects that are protected or have a
  restore point; a group nobody chose to back up that never was has nothing to restore. The list
  comes from the api a page at a time (25 per page, "Show N more"), so a person in hundreds of
  Teams does not load them all at once.
- The directory sync stores who belongs to which Microsoft 365 group in the new table
  `directory_memberships` (migration 0074, Row Level Security like the other tenant tables): the
  owners (`/groups/{id}/owners`) and direct members (`/groups/{id}/members`) of every group,
  users only, ids only, 999 per page and the rest on the next links, together with the group's
  site (`/groups/{id}/sites/root`), three reads per group sent through `$batch` (throttled
  answers waited out with Retry-After like every other Graph call). A group-connected site gets
  the same rows as its group; someone listed as owner and member is an owner. A group that is
  read again has its rows replaced: a person who left loses the row, a changed role is updated.
  Every group is read on a full sync (at least every 24 hours) and on the first run with this
  version; in between the groups the groups delta reports (a changed membership alone does not
  show up in it) and the groups an earlier run could not finish: refused, throttled past the
  retries, or whose site the sites listing did not have yet (a Team created a moment ago). Those
  are read again on every following run until they succeed, not only by the next full sync; with
  more than 1000 of them the next run reads every group. What a run reads is written at the end
  of each chunk of 50 groups and as soon as it holds 20,000 rows, as the difference to the stored
  rows in statements of at most 5000 rows, so an "All employees" group with tens of thousands of
  members neither fills the memory nor becomes one huge statement. Rows of a group or site deleted at the source stay as last known,
  next to its restore points, and go with the object or the person. Communication sites without
  a group have none: Graph v1.0 does not expose their SharePoint groups.
- No new permission: `Group.Read.All`, which the app has always required, covers owners and
  members, and `Sites.Read.All` (or `Sites.ReadWrite.All`) the group's site. When Graph refuses
  the membership (403 without the consent) or keeps throttling a group past the retries, the sync
  does not fail: the stored rows stay, and the source shows one warning naming how many groups
  could not be read ("Owners and members of the Microsoft 365 groups are not read: the tenant has
  not granted Group.Read.All …"). When a whole chunk is refused with 401/403 the run stops asking
  for the rest, so a missing consent costs one chunk per run. A site Graph does not name keeps its
  rows. Until every group has been read, and while groups wait to be read again, a person's
  "Teams & sites" says that the list may be incomplete ("… that is no proof" when it is empty)
  instead of presenting it as a complete result; the api answers `complete: false` for it.
- The api answers `GET /api/v1/snapshots/people/memberships?key=user:<id>&after=&limit=`: one
  page of a person's group mailboxes and sites with the role and each object as the explorer's
  other lists return it (restore points, readiness, status), owned first, then by name, with a
  keyset cursor. One query reads the page over the index on `(user_id, protected_object_id)`,
  however many groups the tenant has, and one more loads its objects; for a viewer who does not
  see sites the answer is an empty list. Each membership is one button whose accessible name is
  its content (name, kind, role, "No backup yet" or "Removed"), and the area is labelled by its
  heading.
- Restore explorer: "From the archive" (#48). Below the folders of a mailbox or IMAP account,
  administrators find the mail that reached the archive after the account's newest backup, the
  gap between two backups that the archive already holds. It counts the archived items of the
  account (its own captures and the journal reports and copies assigned to it) captured from the
  start of the newest completed backup on, newest first, 50 a page; superseded captures, imported
  mail files and the one-time takeover are left out (they did not arrive after the backup). The
  capture time sets the boundary, so a mail that was in the mailbox just before the backup began
  but reached the archive just after is listed rather than missed; it is marked "Already in the
  backup" (not green) when the newest backup holds a mail with the same Message-ID (as the header
  spells it, with or without angle brackets), and putting it back makes a second copy. The list
  reads the account's own captures and assignments, and looks the page's Message-IDs up in the
  backup, through indexes (migration 0075), never the whole archive of the tenant or every mail
  of the backup. A message opens in the archive's reading pane and downloads as its original
  `.eml`; selected
  messages go back into the account as a restore job through the same worker and engines as a
  restore from a restore point, always into a new folder "From the archive <date>" (below it
  `INBOX` on IMAP), never over anything there. Each message is read from the chunk store and
  checked against the size and SHA-256 recorded at capture before it reaches the mailbox. The
  archive stays as it is: a copy goes back, the item, its retention and any legal hold do not
  change. The restore shows under "Recent restores" as "From the archive". An archived message
  that is gone between the request and the run is reported as failed, never left out quietly.
- The source follows the archive's rules. The archive is for tenant administrators (provider
  admins from the provider team role "Technician" on), so is the source: restore operators and
  end users use the explorer as before, do not see the entry, and nothing is asked of the
  archive on their behalf. Every listing is audited as `archive.searched` with
  `details.view = "restore_gap"` and, for someone else's mailbox, on their behalf; reading and
  downloading keep their audit entries; putting messages back is a `restore.requested` with
  `details.source = "archive"` and the items, and needs a reason for another person's mail like
  every restore of their data; the worker then writes one `archive.item.restore_read` per message
  it reads for the restore (the restore job and who asked for it), before reading its content. Only the original account is a target (an orphaned one is
  refused, 409); the demo does not put mail back into a mailbox.
- The api answers `GET /api/v1/archive/gap?object=<id>` (the gap, tenant admins) and
  `POST /api/v1/restore/archive` (`objectId`, `itemIds` up to 500, `reason`,
  `options.restoreFolderName`; tenant admins). It takes only what the list shows: a superseded
  capture, an imported file, the one-time takeover or mail from before the newest backup is
  refused (422 `urn:restow:problem:archive-not-in-gap`). Each gap item carries `inBackup`. A
  restore's `source` is `snapshot` or `archive` in `GET /api/v1/restore` and
  `GET /api/v1/restore/:id`; a restore from the archive has no `snapshotId`. The engines take
  archived messages as their source through `RestoreRequest.source` (core
  `restore/archive-source.ts`); the stored request keeps them in
  `restore_jobs.source_selection.archiveItemIds` (no new column).
- `GET /api/v1/navigation` tells the web which menu entries the active tenant offers beyond roles
  and the installation's features; today `offers.archive` (always false for someone who is not an
  administrator of the tenant).
- Whole machine backups (preview, Linux): a backup job switch backs up every local file system,
  every btrfs subvolume and every local fstab entry, with its disk layout. The agent records the
  layout (partition tables, RAID, LUKS metadata without secrets, LVM, file systems and their
  features, mounts and fstab, firmware and Secure Boot state, boot loader, initramfs generator and
  its keyboard layout, driver chain of the boot disks) as a layout manifest inside the snapshot and
  reports it; backups run with `--one-file-system` and `--group-by host`. The server checks the
  manifest (`restow-layout-v1`, the same schema and canonical encoding in Go and TypeScript, held
  to the agent's own test data), keeps it once per machine and content in the new table
  `endpoint_layouts` (migration 0100, Row Level Security like the other tenant tables) and links
  the run to it (`endpoint_runs.layout_id`); a refused manifest leaves the run as reported with the
  hint `layout_rejected`. The machine's page shows a card "Bare-metal restore (preview)" with the
  captured layout (disks with their partitions, the storage stack, firmware, boot loader,
  distribution, encryption), its assessment with what is not supported, and how much to leave free
  in a volume group without room for snapshots; a run says "Layout captured". The job lists why a
  member backs up its folders instead (container, Windows, macOS later, agent before 0.5.0) or what
  it should know (BIOS boot needs CSM, arm64 restore later). The switch is on by default;
  `RESTOW_BAREMETAL_PREVIEW=false` hides and refuses it again (409 `baremetal-preview-off`) as an
  emergency brake.
- File system snapshots on Linux: LVM (thick and thin) and btrfs snapshots under the policy 'When
  the file system snapshot fails'; snapshot paths stay the real paths. Thin pools above 80 % get
  no snapshot, and a backup stops its snapshot before a pool runs full. A volume group without free
  space is read live without a warning on every run. The machine's settings offer "File system
  snapshot (LVM, btrfs)" (on, off or the default: on for a whole machine backup, off otherwise);
  `GET /agent/v1/config` sends it as `fsSnapshot`, and a run's consistency names LVM, btrfs or
  both. A backup of folders reads the file systems and btrfs subvolumes mounted below them from
  their own snapshots, or live when they have none, and lists those in its consistency. The agent
  never kills `lvcreate`, `lvchange` or `lvremove`: a cancelled run, a stop of the service or an
  update lets them finish, at their time limit they get SIGTERM, and a snapshot that a failed
  `lvcreate` left behind is removed at once.
- The worker's endpoint monitor removes layouts no run points at any more, keeping each machine's
  newest.
- Layout check after every whole machine backup (preview, Linux): the server validates the
  layout, plans the restore with the agent's own planner (sandboxed, without the server's
  environment), computes restore sizes, and checks that the snapshot holds the layout, every
  mounted file system and fstab entry and the boot chain (kernels, initramfs, boot loader, fstab,
  crypttab and LVM device entries). The finish of a run with a layout queues the new worker job
  `endpoint-baremetal-check` at once, the scheduler catches up a snapshot without one; it reads
  the snapshot under the shared repository lock (`restic ls` once, `restic dump` for at most 80
  small files) and writes a report of the new kind `baremetal_check` (migration 0101) with the
  checks L1 to L8, each with its findings and evidence, the restore sizes per mount point, the
  minimum disk and file system sizes, the planner's answers for the same hardware, the smallest
  possible disks and another disk controller, and the boot chain fingerprint. Red only with proof;
  a repository read that proves nothing is retried, a planner that cannot answer makes the check
  incomplete; a snapshot retention has forgotten gets a report without a rating and is not
  queued again. Hard links are recognised with bounded memory (past one million files a size is
  an upper bound, never too small). The machine's card shows the check report and the minimum
  sizes; its state is "Layout checked" (or "Restore check failed"), never green, until a later
  version adds the boot probe that proves a restored machine starts.
- `restow-agent baremetal plan --manifest <file|-> [--facts <file|->] --target
  <same|minimal|other-controller|file> [--choices file] [--snapshot id] --json`: the restore
  planner of the agent (`restow-plan-v1`): disk mapping with intact parts kept, sizes in bytes and
  sectors, partitions, RAID, LUKS, LVM (LVM RAID LVs sized by all their images and created with
  their type and image count on the physical volumes the plan chose; a RAID LV whose geometry is
  unknown blocks the plan), file systems with their features, the driver check against
  the backed-up kernel's module lists and the Secure Boot check against the target's keys, as an
  ordered list of steps; nothing is executed. It starts no program, reads only its arguments and
  on Linux limits itself (512 MiB data, 30 s CPU). The worker runs it from `/usr/local/lib/restow/restow-agent`
  (`RESTOW_PLANNER_BIN`) with only `PATH` and `LC_ALL`, in an empty folder, under `prlimit`, for
  at most 45 seconds and 4 MiB of output.
- Recovery codes (preview, Linux): a one-time code for one machine, bound to this instance's
  address, valid 4 hours (up to 48), audited, approved by an admin after it is redeemed,
  read-only access to that machine's backups for a bare-metal restore. An admin issues it after a
  recent sign-in (`POST /api/v1/endpoints/:id/recovery-codes`): 25 symbols without look-alikes,
  shown once with the address to type and the instance check value (the first 80 bits of the
  SHA-256 of the instance's TLS public key, `RESTOW_PUBLIC_TLS_SPKI` behind a load balancer). The
  recovery ISO sends only a proof bound to the address it actually reaches, and the server keeps
  only the hash of that proof; a session secret made in the ISO is known to the server as its
  hash, and both sides show a six-digit match number before the admin releases the session.
  The ISO's API (`/agent/v1/recovery/*`) exchanges the code, waits for the release, hands out the
  repository credentials once (and once more within five minutes), takes progress, a redacted
  log of at most 2 MiB, events, the end of its repository access and the result; it reads
  through its own restic route `/agent/recovery/restic/:sessionId` as the read-only principal
  (120,000 requests per 10 minutes), which ends within five seconds of a cancel or the release.
  Codes and sessions run out on their own: unredeemed, not released within 30 minutes, or silent
  30 minutes past their expiry. At most three codes per machine are open; every transition is
  audited once. Failed exchanges count per address in their own limit (20 in 10 minutes), apart
  from the agents'. Migrations 0101 and 0102. The code dialog and the bare metal wizard stay hidden
  until a release ships a verified recovery ISO (`GET /api/v1/recovery-iso`); until then issuing a
  code is refused with `baremetal-not-available` (`iso_unverified`).
- Rebind a restored machine: a separate, short-lived token that gives an existing machine a new
  agent secret and keeps its backups and history; revoked machines stay revoked unless chosen.
  The machine's page has "Reconnect machine…" in its danger zone (an own dialog with the warning
  that the token gives lasting access and the previous installation loses its connection; valid 1
  hour, up to 24). The token works with the existing install command (`POST /agent/v1/enroll`
  answers `rebound: true`) and from the recovery ISO after a successful restore; the operating
  system must match, pending uninstall orders end, and the first good backup afterwards is the
  new baseline of the ransomware signals. Pending tokens list rebind tokens as "Reconnect".
- Recovery ISO (preview): a signed, reproducible Debian 13 live image
  (`restow-recovery_<v>_amd64.iso`, GPL-3.0-or-later build recipe in `integrations/recovery`)
  that boots with UEFI Secure Boot and legacy BIOS and restores a Linux machine from Restow onto
  new disks: GPT and MBR, mdadm, LVM including thin, LUKS, ext4, XFS, btrfs, separate /boot and
  EFI system partition, smaller and larger disks, 4Kn; intact data disks can be kept; the boot
  chain, drivers and Secure Boot state are checked before anything is erased; initramfs and boot
  loader are set up again with the restored system's own tools in an isolated environment (own
  namespaces, a `/dev` with only the target devices, the restored tree and all its mounts
  `nodev` and `nosuid` so that device nodes from the backup cannot be opened, a reduced capability
  set and a seccomp filter that also refuses the device-mapper commands that change mappings, the
  md commands that change arrays, NVMe passthrough, freezing, thawing and shutting down a file
  system (`FIFREEZE`, `FITHAW`, `FS_IOC_SHUTDOWN`), sockets other than Unix, IPv4, IPv6 and
  netlink (AF_VSOCK is not network-namespaced and reaches the hypervisor of a VM), io_uring,
  `open_tree_attr` and system calls newer than its table; `CAP_SYS_ADMIN` only for the boot loader
  and LVM tools on device-mapper volumes, and only while no device-mapper device outside the target
  disks that could hold a key is open: the kernel reads the table of any mapping to such a program,
  and the table of a LUKS1 or plain dm-crypt volume carries its key. The ISO names such a volume
  (for example an old disk opened in the shell) before anything is erased and offers a shell to
  close it; one opened while such a program runs stops the recovery with
  `foreign_mapping_open`). The ISO mounts the target file systems `nodev` and `nosuid` for the
  recovery and never opens a file of the restored system that is not a regular file. After every
  program of the restored system it thaws the target file systems: one the program left frozen
  fails the step before the ISO writes again (a write to a frozen file system waits for good and
  cannot be killed), and a program that does not end after `SIGKILL` fails its step after a grace
  period instead of leaving the recovery hung.
  Such programs also lose `CAP_SYSLOG` and the other capabilities that act on the whole machine
  (`CAP_SYS_RESOURCE`, `CAP_SYS_NICE`, `CAP_IPC_LOCK`, `CAP_SYS_TTY_CONFIG`, the audit and MAC
  capabilities and a few more), and the filter refuses `syslog(2)`: with it a program could
  raise the console log level and have the kernel print text it chose, escape sequences included,
  on the operator's console (a serial BMC console passes them on unchanged). Unattended answers
  from a medium (`restow.answers=media`) are read only when exactly one device carries the label
  `RESTOWANS` and it is a removable or USB medium other than the ISO's; a file system of the
  restored system with that label is no longer taken for the operator's medium, the medium's
  disk is never a target, and the console names the medium and the instance before anything is
  typed. The planner refuses a layout that labels a file system, swap area, LUKS volume or md
  array `RESTOWANS`. Switching remote access from the one-time password to the administrator's
  keys now also ends the SSH sessions already open with the password (and what they started),
  not only the listening `sshd`, and is not reported until none is left.
  Resuming a started recovery now reads the marker on the target's root file system before the
  ISO writes anything there: before, the ISO wrote its own marker right after mounting the root
  and then checked that one, so the check always passed and any disk carrying the backed-up
  machine's disk GUID (its own disks, for example) was restored over in place without the erase
  confirmation, keeping files that are not in the snapshot and reporting success. Without a
  marker of a started recovery of the chosen snapshot the run now stops at the mount of the root
  before restoring anything and explains that after a new start that declines the offer the ISO
  asks what to do with each disk, and that a disk chosen as a target is erased after the
  confirmation; the offer names the chosen snapshot and says the marker decides.
  The disks that are erased are the disks that were confirmed: the ISO reads the hardware a
  second time after the last dialog (and after the shell it may offer) and stops when any device
  differs from what was shown (another identity or size behind a name, a disk that came or went,
  new content on a disk); it then keeps every mapped disk open, so that its name is not given
  to another disk meanwhile, and before every step checks again that each name still leads to
  the confirmed disk. Before, the disks were read once and addressed by their kernel name from
  then on, so a disk that was pulled, plugged or enumerated again between the confirmation and
  the erase could have been erased in place of the confirmed one. The scan of the disks no longer
  writes to any of them (it wrote the first and last MiB back to every disk without a known
  signature, before any confirmation and also to disks the plan never uses); the write probe now
  runs after the confirmation, on the disks to erase only. A disk identity confirms a disk only
  when it names that disk alone: when two disks report the same serial number (USB bridges,
  clones), each is known by its bus path instead, answers that name the shared identity in
  `diskMapping` or `confirmErase` are refused with the identities that name each disk, a disk
  without any identity cannot be confirmed for erasing, and the automatic mapping no longer
  picks one of two disks by an identity both report. The 30 second countdown of an unattended
  run from a medium now ends with any single key (it needed a whole line before) and with
  Ctrl+C; Ctrl+C before the first step now really ends the run, and "Nothing was erased" is
  printed only when that is true (before, Ctrl+C during the countdown printed it and the erase
  went on). A `snapshotId` in the answers must match exactly one snapshot the code may restore;
  otherwise the run fails before anything is planned (before, the snapshot of the code was
  restored in its place without a word). A recovery that was interrupted after partitioning and
  before the first file can be started again: the ISO asks what becomes of the half-written disk
  and erases it after the usual confirmation (before, the plan tried to keep the disk, could not
  run, and no dialog led to the erase). A resumed recovery continues on the disks that carry the
  identities of the backup, whichever disk was chosen in the first run and however many free
  disks are attached (before, it mapped the disks anew and failed, or could pick another disk),
  and it keeps data disks that the first run kept out of the restore: the marker records what
  was done with each disk. Resuming with a kept LUKS volume is not possible yet; the run then
  stops when opening it and writes nothing.
  The plan: before the partition table of a disk is removed, the signatures on every partition
  the disk has now are wiped, and `sfdisk` wipes the areas of the new partitions
  (`--wipe-partitions always`); before, a file system, LUKS header or md superblock that began
  beyond the first 16 MiB of the old disk survived and could show again in a new partition at
  the same place. A bind mount of a folder (`mount --bind /srv/data /var/www/data`) is no longer
  planned as a second mount of the whole file system at the bind target (the manifest records
  the mounted root of each mount in `mounts[].root`; for older manifests the `bind` option in
  fstab decides). A swap file now counts for the minimum size of its file system, so a smaller
  or minimal target no longer fails at the swap file after the whole restore. The disk signature
  of an MBR disk is compared without its `0x`, so an old MBR disk that is still attached is
  found as an identity conflict before anything is erased. A manifest whose partition table
  cannot exist (overlapping partitions, one behind the end of the disk, a logical partition
  without an extended one and the like) is refused by the plan with the reason instead of
  failing at `sfdisk` after the erase.
  An old disk that is still attached and carries identities of the backup (an identity
  conflict) can now be emptied by `recover` instead of only being named: at the console after a
  yes and the last four characters of its identity, unattended only when `confirmErase` names it
  together with exactly the disks the plan erases. It runs `wipefs -a` on its partitions and the
  disk, reads the disks again and plans anew; a disk the plan erases or adopts, one holding an
  adopted part, a shared identity or a SAN LUN is never wiped, and with one refusal none is.
  Adopting a RAID now also adopts what lies on it (an LVM volume group, its file systems): the
  ISO assembles nothing while it scans, so these are checked right after the array is assembled
  and before the first disk is erased (a new `adopt` phase with `adopt_check` steps); a mismatch
  stops the run with nothing erased. An adopted array or LUKS volume whose content would be
  created anew (a PV of a volume group that also lies on an erased disk) is refused as
  `adopt_incomplete` instead of running `pvcreate` on the kept array. When the backup has no
  firmware boot entry, `recover` now adds one for the loader the fallback path starts (systemd-boot
  as "Linux Boot Manager", shim under its vendor folder); a refused write leaves the fallback path
  and the check says so. Wiping the partitions of a target waits for udev and tries again when
  the kernel reread the partition table under it (after the write probe of the disk guard), and a
  file kept before it is replaced on a file system without hard links (the ESP) is now a copy.
  An unattended run whose code was redeemed and whose session ended without success no longer
  restarts with the used code every few seconds (exit code 4, `RestartPreventExitStatus=4`); a
  boot probe then powers the machine off so the lab has the result at once. On a serial console
  (the menu entries with `restow.console=ttyS0`) no login prompt of systemd competes with the
  recovery program for the keystrokes any more.
  The result is honest: the server no longer takes the recovery ISO's word for a successful
  bare metal recovery. A finish that reports `succeeded` is stored as such only when the
  `restow-verify-v1` report it carries bears that out: it parses, none of its checks failed, all
  ten checks are there, and it names a whole machine backup of the machine. Otherwise the
  recovery is stored as failed with the reason (`success_report_missing`,
  `success_checks_failed`, `success_checks_missing` or `success_snapshot_unknown`, shown on the
  recovery page and kept in the audit entry), the alert "recovery failed" is raised, the answer
  to the ISO says `status: failed` with `reported` and `reason`, and rebinding from the ISO stays
  locked. The ISO follows that answer: its console and its result line say failed with the
  reason in the operator's language, and it does not offer to connect the machine again. A
  recovery session that has ended (succeeded, failed or cancelled) takes nothing more from the
  ISO: progress, log, event, release and finish answer 409 `recovery-state-conflict`. Before, the
  session secret could rewrite the progress of a finished session and write audit entries until
  the code expired. The first refused call of a session is audited once
  (`endpoint.recovery.report_refused`), later ones are not; the ISO sends nothing after the end
  and shows no error about it. The credentials of a recovery session now carry the layout of the
  code's snapshot also when the machine has made more than 50 newer backups since the code was
  issued; before, `layoutSha256` was empty and the restore stopped with a manifest mismatch.
  When the backup a code was issued for no longer exists with a layout, the credentials request
  answers 409 `baremetal-not-available` (`snapshot_unknown`) instead of handing out the
  repository password, and counts no fetch; the ISO says so in its own words and asks for a new
  code. The checks after the restore prove more: restore errors beyond the hundred that restic
  lists by path stop the run like missing system files, because a file without a known path may
  be one (before, a full disk in `/home` could hide errors in `/usr` behind a warning); an
  initramfs of the default kernel that was not rebuilt fails the check (it was a warning), a
  unified kernel image is checked instead of passed over, and the image must hold `cryptsetup`,
  `mdadm` and `lvm` when the storage under `/` needs them; a UEFI machine without any boot
  entry and without the fallback path fails, as does a boot entry whose loader is not on the EFI
  system partition (a loader the backup has no check value for is a warning); a crypttab entry
  with a random key counts as plain dm-crypt whatever its options say and must name exactly the
  planned partition. What a check could not look at is a warning, never a silent pass. Two
  reported problems have codes of their own instead of "a step failed": `disks_changed` (the
  disks are not the confirmed ones any more) and `snapshot_id_unmatched` (the `snapshotId` of
  the answers matches no single snapshot).
  The console says what it is about to do: the snapshot that will overwrite the disks is shown
  with its time and the state of its check before the plan and again before the erase, with a
  warning when the check did not pass (before, a single snapshot was taken without a word).
  The erase confirmation lists every disk with path, model, size and identity right above the
  erase word, and every disk is confirmed by the last four characters of its identity, also one
  without a recognised signature; the German prompt names `ERASE` beside `LÖSCHEN`. The question
  about shrinking shows the proposal (which volume, from which size to which) with the volume
  group and the target disk, and Enter means no (it meant yes, and the proposal was not shown).
  The Secure Boot question no longer reads as if the ISO switched Secure Boot off: it asks
  whether the findings of the boot chain shall be warnings only and says that the operator must
  switch Secure Boot off in the firmware setup, as do the warning in the plan and the hint
  afterwards. Steps, check results and findings appear in the language of the console (the plan's
  reasons and the report for the server stay English), German texts address the operator
  formally throughout, and a second operating system in dual boot is no longer called by its
  vendor's name. The layout capture no longer leaves out a mounted file system whose type udev
  has not recorded (a file system made a moment ago, or a system without udev): it reads the
  type from the device, and says so when it cannot. On the recovery page the checks of a
  recovery are green only when the server stored it as succeeded, and the check of a snapshot's
  layout (stage 1) is never green: it shows that a restore can work, not that one did. The
  planner no longer asks more of a target disk than a small btrfs had: its metadata reserve is
  1 GiB per device but at most a fifth of the device, so a btrfs of 1 GiB plans onto a disk of
  the same size again.
  Firmware packages: `firmware-bnx2`, `firmware-bnx2x`, `firmware-qlogic`, `firmware-realtek`,
  `firmware-misc-nonfree` and `firmware-intel-misc` (wired network cards and storage controllers
  only; their licences are in `restow-recovery_<v>_FIRMWARE-LICENSES.txt`, the reasons in
  `integrations/recovery/firmware.md`). The image is built from one snapshot.debian.org time with
  every package pinned in `packages.lock`, twice on two runner images; only when both builds are
  equal does the release list it in `agent-SHA256SUMS` (`recovery/restow-recovery_<v>_amd64.iso`),
  and the maintainer rebuilds it before signing (`scripts/release/sign-agent.sh --iso`). The
  source code of every package is a release attachment (`restow-recovery_<v>_sources.tar`, in
  parts when large, and `restow-recovery_<v>_sources.txt`). On the ISO, `restow-agent recover`
  asks for the address and the code, waits for the release of the session, plans, shows every
  command before it erases, restores, sets the boot chain up again and reports a verification of
  ten checks (`restow-verify-v1`) and its warnings; `--answers` runs it unattended. With the
  preview on, the code dialog and the bare metal wizard appear once a release carries the ISO.
- The bare metal wizard: the whole machine snapshots with their check and whether their layout
  is the newest one's (the newest that passed is chosen first), the full hardware guide of the
  chosen backup (firmware mode and CSM, Secure Boot and the CA the firmware must trust, disks with
  their minimum sizes, memory, the disk controllers the backed-up kernel has drivers for, what may
  and may not change, hardware RAID, the keyboard layout of the passphrase at boot, TPM bindings,
  old disks), where the ISO comes from with the GPL sources and firmware licences, and afterwards
  the ISO's hints (MOK enrolment with the password of the recovery console, network names, boot
  disk, degraded RAID, kernels not adapted, TPM). The live view shows the verification check by
  check, with findings and evidence as text, and the finish warnings by code. The machine list
  marks a machine "Being restored", its page says so on top. `GET /api/v1/endpoints/:id/baremetal`
  adds `snapshots`, `hardware`, `hardwareByLayout` and `activeRecovery`; the machine list and page
  add `recovery`; `GET /api/v1/endpoints/capabilities` says whether bare metal is on.
- Recovery end-to-end tests in QEMU/KVM: E1 (Debian 12, BIOS, RAID1) and E2 (Ubuntu 24.04, UEFI
  Secure Boot, LUKS2 and LVM) on every pull request that touches the restore, E1b and E6 to E10
  every night and before each release (`scripts/recovery-e2e`, `.github/workflows/recovery-nightly.yml`).
  E3, E4, E5 and E6b (AlmaLinux, Fedora, openSUSE, Arch Linux) are described in docs/BAREMETAL.md
  but not run yet: their machines come from cloud images, which the test driver cannot build yet.
- The boot probe of bare metal (M5, docs/BAREMETAL.md 12.3, 12.4): a machine is "green" only when
  the recovery lab restored its newest whole machine backup onto other hardware and the restored
  system started, at most 8 days ago, for the same layout and boot chain. The lab is an optional
  image, `restow-lab` (Debian's QEMU, OVMF, SeaBIOS and virt-firmware; compose profile
  `recovery-lab`, `install.sh --with-recovery-lab`), on a main host with KVM; without it a machine
  stays "Layout checked" and its card says why (no lab, no KVM). The lab runs the same recovery a
  person runs: the worker plans the probe (at once for a new layout or boot chain, weekly, six hours
  after a probe that proved nothing, or "Probe now"), hands the lab a one-time code bound to the
  instance through its lab API (port 8095 on the compose network, `RESTOW_LAB_TOKEN`) and never a
  repository credential; the ISO in the lab's VM exchanges the code, restores through the reader
  route (the session keeps retention away) and reports its verification; its VM reaches only the
  instance's TLS edge through the lab's CONNECT proxy. Once the ISO released its access the lab
  cuts the VM's network for good: `recover` then writes its finish to the serial console as a
  block with length and SHA-256 (`RESTOW-PROBE-FINISH-BEGIN` ... `-END`), the lab checks it and
  hands it in with the result together with the end of the restore console, and the worker
  stores it by the API's rules (one schema, one redaction, a success the verification report does
  not bear out is stored as failed), only for a session that is still finishing, audited
  `endpoint.recovery.finished` with the lab as actor. Probe hardware differs from the source
  (the other disk controller, serial numbers, the other network card), firmware as backed up with
  Secure Boot against the current revocation list (DBX); disks are encrypted with a key only the
  lab holds. Data file systems are created empty, and above `RESTOW_LAB_MAX_RESTORE_GIB` (64) the
  largest folders under /var/lib, /srv and /home stay empty, never the package or systemd
  databases. For diagnostics only, `RESTOW_LAB_SCREEN_DIR` (off by default) keeps a picture of
  the VGA screen of a probe whose start ran out of time. `restow-agent recover` gains a probe mode (answers `probe` only from fw_cfg in QEMU):
  the restored copy logs to the serial console and reports `RESTOW-PROBE-OK`. A probe is red only
  with evidence (a fixed failure pattern of the boot, a failed verification, a problem of the
  backup); anything else is repeated. New report kind `boot_probe` and recovery kind `probe`
  (migration 0104). New alarms `baremetal.red` (once per episode), `baremetal.recovered` and
  `baremetal.overdue`, `job.failed` with queue `endpoint_baremetal_check` or `endpoint_boot_probe`
  for every red report, failure codes `endpoint.baremetal_check_failed` and
  `endpoint.boot_probe_failed`. `POST /api/v1/endpoints/:id/baremetal/probe` plans a probe;
  `GET /api/v1/endpoints/:id/baremetal` adds `probe`; `GET /api/v1/verify/latest` adds
  `baremetal`, the bare metal state of every machine backed up as a whole, counted apart from
  its files. Recovery end-to-end tests P1 (green) and P2 (red, the emergency target) on every
  pull request that touches the restore or the lab, P3 (size limit, NVMe source) every night.
  The opt-in updater moves the lab along where `.env` names its image (`RESTOW_LAB_IMAGE`): it
  verifies the lab image of the target version like the other images (the release workflow's
  signature by the new `restow-lab:` digest line of the release notes, then the pulled digest),
  pulls it before anything is stopped, writes the line with the other two, recreates the
  `recovery-lab` service after the web edge and puts the previous line back on a rollback
  (docs/UPDATING.md, "The recovery lab"; `RESTOW_UPDATER_LAB_IMAGE_REPOSITORY` for a mirror).
  An installation without the lab is untouched.
- Write-once (WORM) storage (docs/STORAGE.md, "Write-once storage"): a repository that takes new
  files but refuses to delete, overwrite or rename existing ones, such as an NFS share of a NAS
  with a WORM lock (EPERM, "Operation not permitted"). Every test of a repository (adding it,
  "Test", a change of its location, the test and the saving of the installation default) now also
  overwrites and deletes its probe object; a refusal (EPERM, EACCES, EROFS, S3 AccessDenied, Object
  Lock, or an overwrite that changed nothing) makes it write-once. The test still passes, with the
  warning "write-once", and the finding is kept with the test (`storage_targets.config.lastProbe`,
  for the installation default `settings.default_storage_write_once`). A later test that fails
  before its overwrite and delete step (a network error, a timeout, a share briefly unmounted)
  keeps the finding of the last test that got there; only new addressing or credentials drop it.
  Before, such a share failed
  its test at the delete step. The repository's card on the Repositories page says what changes
  there: no retention, repositories only grow, lock files stay, a new backup chain begins in a
  fresh folder, backups, restores and restore checks work as usual. On a write-once repository:
  - retention is not applied: no restore point is pruned (Microsoft 365, IMAP, VMs and
    containers, file shares, machines), no `restic forget` or `prune`, no garbage collection in
    the scrub (a re-pack would only write the surviving chunks again). The pages of VMs and
    containers, file shares and machines, the retention settings of their jobs and the retention
    policies page say "Retention is not applied" (`GET /api/v1/storage/write-once`, every member
    of the tenant); the settings are kept for when the backups go elsewhere;
  - a container repository that must begin a new chain (after "Reset repository", or after the
    repository repair found it lost) cannot move the old one aside or clear its prefix: the new
    repository begins under a fresh prefix next to it, `pve-guests/<id>.chain-<n>/`, recorded on
    the guest (`pve_guests.repository_prefix`, and `prefix`/`previousPrefix` in its newest chain,
    shown on the guest page) and audited as `pve.repository.fresh_prefix`. This is the way out
    for a container whose repository holds data without config and keys (CT 109 of the field
    report): reset it, and its next backup begins a whole new chain. The same when a storage not
    yet known as write-once refuses the move or the removal. A file share whose prefix holds data
    without config that no restore point refers to begins under `file-shares/<id>.chain-<n>/`
    (`file_shares.repository_prefix`). Every reader uses the recorded prefix: the restic routes
    of nodes and runners, restores and browsing, checks, retention, the size measurement, a
    storage "move", the repository repair, the renewal of immutable backups and the check before
    an old location is removed. The old chain stays where it was, readable with its sealed
    password file;
  - nothing is deleted: the repository repair leaves a lost repository in place, and purging a
    file share's backups removes only Restow's records (the audit entry counts what was `kept`).
- Proxmox VE job form: guests by node, "Select all" and a search. Putting 40 guests into a job
  no longer means 40 ticks: the form lists the guests grouped by node, with "Select all" per node
  and for every guest shown, and a search by name or VMID. "Select all" never ticks the Restow
  server's own guest (it is ticked on its own, with the confirmation as before) and skips what
  cannot be backed up. The form says how many guests move from other jobs. Saving sends every
  changed guest at once (new route `POST /api/v1/pve/jobs/:id/guests` with `add`, `remove` and
  `confirmSelfBackup`), in one transaction: either every change lands or none does, where one
  request per guest could stop half-way. A failed save no longer creates the job twice when it is
  saved again. docs/PVE.md, "Jobs, backups, retention".
- Proxmox VE: the Restow server in a container (LXC) is found by itself. Up to now only a VM was
  found (by its SMBIOS UUID); a container had to be marked by hand. The api now reads the VMID its
  volumes name from the mount table (`/proc/self/mountinfo`, also inside its Docker container):
  ZFS `<pool>/.../subvol-<vmid>-disk-<n>`, LVM and LVM-thin `/dev/mapper/<vg>-vm--<vmid>--disk--<n>`
  and `/dev/.../vm-<vmid>-disk-<n>` (for example Ceph RBD), and decides only when exactly one VMID
  results (a container on directory storage shows none). New `RESTOW_HOST_PVE_VMID` overrides it,
  as `RESTOW_HOST_SMBIOS_UUID` does for a VM (both now in `.env.example`). A container is marked
  only while no other connected cluster, of any tenant, has a container with that VMID; otherwise
  none is, and each says "Possibly the Restow server" (`restowServerAmbiguous` of the guest, shown
  to the provider's staff only) until an admin marks the right one by hand. "Select all" in the job form leaves such a container out
  too. A VM is never matched by its VMID. docs/PVE.md, "The Restow server's own VM".

### Changed

- The menu entries that lead to a restore ("Restore explorer", "File restore") carry a
  turn-back arrow in a Lapis circle at their right end, beside their own icon, so the way back to
  data stands out. Lapis, not green: green stays proof of a passed restore check.
- Public demo: Postgres is set up for its 512M limit (`max_connections=64`, `shared_buffers=64MB`,
  small `work_mem` and `maintenance_work_mem`, two autovacuum workers), and api, worker and
  scheduler open smaller pools, 48 connections in all instead of the default 90
  (deploy/demo/README.md, "Resource limits").
- The agent no longer backs up its own state file (`/etc/restow-agent/state.json`) with the agent
  secret and the repository password, on any system; the restore dialog hides it in older
  snapshots, and LUKS key files are no longer downloadable for the restore role. The browser hides
  the state file from everybody and the key files that a machine's layout names from restore
  operators; selecting one is refused (422 or 403 `endpoint-restore-path-locked`), a folder ZIP
  leaves them out, and an administrator gets a key file only after a recent sign-in, audited as
  `endpoint.repository.secret_file_revealed`.
- With `RESTOW_BAREMETAL_PREVIEW` on, the machine list and the enroll dialog no longer say there is
  no bare-metal restore: Linux machines can be restored as a whole on new hardware (preview);
  there are still no disk images.
- The recovery ISO now comes from the instance itself: the worker fetches the ISO of the
  installation's own release from the GitHub release once per installation and release (queue
  `endpoint-recovery-iso`, every six hours, resumable, at most 2 GiB, honouring `HTTPS_PROXY` and
  `NO_PROXY`), checks the signature of the release's `SHA256SUMS` itself with the release key of
  the image (the same SSHSIG check as the agent, no new trust root) and the ISO's SHA-256, keeps it
  in the data volume (`RESTOW_RECOVERY_ISO_STORE_DIR`, default `/data/recovery-iso`) and offers it
  to tenant administrators at `GET /api/v1/recovery-iso/file/<file>`; the GitHub release stays the
  fallback link. `GET /api/v1/recovery-iso` adds `rebuild`, `githubUrl`, `sumsUrl`,
  `signatureUrl` and `local` (not fetched, fetching with bytes, verified, failed with a reason,
  disabled), and the bare metal wizard shows that state in English and German. `verified` now
  means the server checked the signature itself; before, a `.sig` file next to the checksums was
  enough. The download needs the rest of the ISO plus 1 GiB free in the store and keeps that
  reserve while it runs; short of it, or on a full disk, it removes its partial file and reports
  `store_full` without retrying until the next pass. One pass works at a time (a lock file in the
  store), and a pass ends itself half an hour before the queue's eight-hour expiry so the retry
  continues the partial file instead of writing it at the same time. Installations without
  internet access drop the ISO into `<store>/import/` or `RESTOW_RECOVERY_ISO_DIR`; the same check
  applies, an unreachable release page is then no problem and no reason to retry, and the wizard
  says the copy was put there rather than fetched. `RESTOW_RECOVERY_ISO_FETCH=false` turns the
  download off. `GET /install/recovery/<v>/<file>` (10 downloads per address and hour) serves the
  same selection. The check commands name the arguments of `verify-agent-signature.sh` in their
  right order and the checksum file the ISO is listed in.
- Rebuilds of the recovery ISO: a tag `recovery-v<v>.<n>` (`.github/workflows/recovery-rebuild.yml`)
  rebuilds only the ISO of the published release `<v>` against a newer Debian snapshot (security
  updates), with the agent of that release, twice and through every end-to-end case, and publishes
  `restow-recovery_<v>.<n>_amd64.iso` with `recovery-SHA256SUMS`, which the maintainer signs with
  the release key (`scripts/release/sign-agent.sh recovery-v<v>.<n> --iso <rebuilt ISO>`). The
  list binds the rebuild to the release (`release/agent-SHA256SUMS` with the SHA-256 of the
  release's signed checksums); installations of `<v>` take the newest rebuild that verifies and
  never one for another release. `integrations/recovery/build.sh` and `sources.sh` take
  `--rebuild <n>`.
- The explanations of `snapshot_failed` and `snapshot_unavailable` no longer speak of the shadow
  copy only: they name it, LVM and btrfs, and the steps cover Windows and Linux.
- The agent's systemd unit allows mount namespaces (`RestrictNamespaces=mnt`) so the snapshot
  helper can build the LVM and btrfs snapshot tree in a private one; every other namespace type
  stays blocked.
- Machines: "Delete every backup" of a revoked machine (Remove from Restow, mode `delete`) is now
  delayed and owner-only. The backups are deleted seven days after the request, not at once; the
  machine stays listed as revoked until then, and its page and File restore show "Backups will be
  deleted on <date>" with who asked and why. Only an owner of the provider team may request it,
  with a reason (kept in the audit entry `endpoint.removal.scheduled`); tenant administrators and
  provider members below owner can still remove a machine and keep its backups until they expire.
  The refusals under a legal hold, an unresolved suspicious restore point and restore mode, and
  the deferral of objects write-once storage still locks, stay as they were (docs/AGENT.md,
  "Rechner entfernen"). Once deleted, the machine stays hidden as before.
- Machines and File restore: when the restore points of a machine cannot be read, the message
  now says which of three causes it is and what to do next: the repository is on no storage
  target of the tenant, the stored password does not open it, or no password is stored. The API
  answers with `endpoint-repository-not-found` (409), `endpoint-repository-password-rejected`
  (500) or `endpoint-repository-password-missing` (409) instead of the shared
  `endpoint-repository-unavailable`, which each of them carries as `category` for clients that
  matched it (docs/AGENT.md, "Problem types").
- The bell always shows the critical events and failed deliveries: its column can no longer
  switch them off (a column saved earlier keeps everything else as it was).
- The weekly report of the tenants' notification recipients covers the calendar week (Monday
  00:00 to Sunday 24:00 in the tenant's time zone) instead of the seven days up to Monday 07:00.
- An SMTP 550, 551, 553 or 554 answer to RCPT TO or DATA (and Microsoft Graph
  `ErrorInvalidRecipients`) is final: the mail is no longer retried four times, and the address
  raises a delivery failure alert. A refused sender is not: a refused MAIL FROM, or an answer to
  RCPT TO or DATA that names the sender ("Sender address rejected", "not owned by user",
  `5.2.252 SendAsDenied`), is the transport's `smtp_sender_rejected`, retried like the other
  transport failures.
- The delivery log across tenants (and its CSV export) lists the provider's own deliveries as
  "Installation", with the tenant an alert is about.
- Every owner of the provider team is now an e-mail recipient of the critical events and the
  installation's own events, without opting in. An installation without a mail transport
  therefore raises one delivery failure alert (bell and webhooks) that lasts until a transport
  is configured, instead of staying silent; with the notification mail marked as not needed (the
  Start checklist) it stays quiet as before and no mail is planned for the provider's
  recipients.
- A new schedule rule starts on the calendar week ("Previous week (Monday to Sunday)") instead
  of an own weekly cron; an own interval or cron stays available as "Own interval or cron".
- Tenant administrators can put "Notification could not be delivered" into an alert rule; the
  System group of the rule dialog shows it, the installation's own events stay with the provider.
- The tenant page's Branding section is closed in the public demo, like the other settings this
  release adds.
- Empty Microsoft 365 objects need no confirmation when Microsoft 365 says so as well: a backup of
  a OneDrive or a mailbox now records what Microsoft 365 itself reports, before and after the run
  (the OneDrive's root folder `size`, the `totalItemCount` of the mail folders the backup reads;
  the quota is recorded for display only, it counts recycle bin, versions and system lists). When
  the backup holds only default folders and 0 bytes and Microsoft 365 reports the object empty
  both times, the restore check rates it "Empty according to Microsoft 365 and to the backup"
  (`snapshot_empty_confirmed_by_source`): neutral like an object an admin confirmed as empty, not
  needing attention, not in the tenant rating, never overdue, and it raises no alert. A never-used
  OneDrive next to a backed-up mailbox no longer reads "Attention". Without such a signal (IMAP,
  SharePoint, items only in hidden folders, an online archive, a count that changed during the
  run, backups made before this version) nothing changes: the object stays yellow and can be
  confirmed as empty. Existing ratings follow with the next backup and check; there is no
  migration. See docs/MICROSOFT.md, "Leere Objekte: Nachweis durch Microsoft 365".
- An empty backup of an object Microsoft 365 reports content for, before and after the run, is
  red: "Microsoft 365 reports content, the backup holds none" (`backup_missing_source_content`).
  It cannot be confirmed as empty, and it ends an existing confirmation.
- Ratings and alerts name the service with the object, since a person's mailbox and OneDrive
  share the person's name: the readiness table reads "OneDrive · msp@contoso.example", the
  person's entry in the restore explorer shows one rating per service ("Mailbox: Ready",
  "OneDrive: Empty") instead of one merged badge, and the bell, the alert mails and the stored
  alert texts of restore checks, finished jobs and overdue backups say "OneDrive · …" or
  "Mailbox · …" (`details.objectKind` on job and overdue alerts as well), and so do the lines of a
  digest mail, the Teams, Slack and Discord messages of finished jobs and restore checks, the
  delivery log (`targetKind`, additive) and the samples of the branding preview. The statistics
  behind the summary reports, the provider's report and the customer monthly report rate an
  empty object by the same rule as the readiness page: green, never needing attention. The check
  report shows what Microsoft 365 reported under "Reported by Microsoft 365". The state "empty"
  now reads "Empty" ("Leer"), since it is no longer only a confirmation.
- Retention of a machine's repository applies its keep rules per group: the snapshots of file
  backups and those of the native SQL Server backup of each instance are counted on their own, so
  neither pushes the other out. SQL snapshots are recorded by their runs and their backup rows and
  never flagged as "not reported by any backup run"; a backup whose snapshot was forgotten is
  marked pruned and no longer offered.
- Proxmox VE inventory (#58): a guest's row says how large its first backup was and when
  ("First backup: 32 GB on 3 Oct"), what the last follow-up added ("Last follow-up: +210 MB", or
  "No follow-up backup yet") and the average follow-up ("Average follow-up: +180 MB (last 7
  backups)"); the tooltip adds the first backup's full time and what the newest restore point
  contains. It all comes with the overview, nothing is loaded per row. `GET /api/v1/pve` names
  the `sequence` of `backups.first` and `backups.last` (additive), so the newest point counts as
  a follow-up by its place, not by its time; the web interface still reads older servers.
- The menu entry "Archive" stays in Mail & SaaS but shows only where the tenant has an archive:
  the archive holds mail of the tenant (from any edition, a file import with "archive at the same
  time" included, and after a change of edition), or the edition includes a capture
  (`archive.mailboxCapture` or `archive.smtpCapture`) and a capture is set up in the tenant: a
  mail job archives (paused or with its way still to be chosen included), the journal address
  was issued, an account has an active forwarding address, or a capture stream is not switched
  off, so journaling shows before its first report arrives. Elsewhere it is hidden: in an edition
  without capture while nothing is archived, and in a tenant where no capture is set up yet. Saving a
  job, the first read of the journal address and issuing a forwarding address ask again, so the
  entry appears once a capture is set up. The journal host note on the tenant page reads the host
  alone (`GET /api/v1/archive/journal/host`, every provider role that sees the tenant) and no
  longer issues the journal address, so looking at the tenant page does not bring the entry. It is hidden until the answer is in,
  so nothing appears and vanishes again; the page stays reachable by its address, and the
  tenant page keeps its archive sections. The same rule decides on the explorer's source "From
  the archive". docs/ARCHIVE.md describes it in "Eintrag „Archiv“ im Menü".
- docs/ARCHIVE.md: the status section is checked against 0.5.0. It now says that a hold on a
  mailbox protects every archived item of that mailbox, not only journal reports: its own
  captures (Graph, IMAP, copies forwarded to the account's archive address, file imports) and
  the journal reports and copies assigned to it; only items without any assignment rely on a
  tenant-wide hold (#48). The retention line says that 8 years is the default no API or page
  can change, and hold scopes by search are not evaluated.
- The storage growth chart of the start page and the capacity page share one module for what
  they have in common (the figures of a series, the estimate, the day a repository runs full and
  what limits a repository). The chart looks as before.
- The menu entry "Capacity planning" no longer carries the "Soon" badge; the placeholder page is
  gone.
- Phones are no longer a supported surface. On a smartphone (a touch device without hover whose
  smaller screen side is under 600 pixels) every page shows a block page instead of the app:
  the sign-in, the setup, the authenticator enrolment and the app itself. It says that Restow
  is too sensitive to administer from a phone and offers a button that copies the address, so
  it can be opened on a computer; there is no "continue anyway". Two pages keep working on a
  phone because people open them from a mail: the page of a reset mail and the page of the
  link to set a password. After setting or resetting the password they show "Password set" and
  "Sign in on a computer" instead of signing in, so the app is not entered on a phone. A
  customer invitation needs a sign-in and cannot work on a phone; it shows its own text, "Open
  this invitation on a computer", and copies the invitation link. Tablets, narrow desktop
  windows and the public demo are not affected, and neither is the layout for them. The block
  page is a design decision, not an access control: the check runs in the browser and the API
  is unchanged. Restow also no longer offers itself for installation on a phone's home screen
  (the web manifest opens in the browser, the touch icon is gone).
- Warnings: the number on the "Warnings" menu entry counts everything the page asks to look at,
  not only the open warnings: also failed backups (machines, mail, file shares, VMs and
  containers) and objects that wait for a confirmation. It reads "n items need attention". The
  three hints above the list lead to their cause with a button, like the hints on the start
  page.
- Controls follow the shared parts: the refresh buttons of Protected objects, Exports, Imports,
  Restore jobs, Manage tenants and the webhook deliveries are the shared icon button (named and
  with a tooltip, busy while it loads); the drop-down lists, check boxes and date and time
  fields of the Proxmox VE job and guest pages, the file share restore and add dialogs, the
  update planning and the price settings have the border, the dark fill and the focus ring of
  the other fields. Icon-only buttons that only had a browser tooltip (remove a file, copy a
  link, remove a member, cancel an invitation, clear the selection) show their name on focus
  too. Every spinning icon stands still when the system asks for reduced motion.
- Texts: the red count on the bell uses the destructive text colour of the theme (readable in
  dark mode); the command of the "Lost your authenticator app" help, the mount example of the
  import wizard and the level badge of the notification matrix are no longer set in 11 px
  type; and the English texts say "organisation" throughout (five places used the American
  spelling).
- The start page under "All tenants" is laid out like the Status tab of a tenant. The readiness
  card of all tenants and the price card stand side by side in the first row (the readiness card
  wider, both as high as the row), "Running now" follows under them, then the figures, the
  alerts and the table. The widths follow the widget area, not the window, so a collapsed
  sidebar counts: from 68rem the price card takes a third of the row, from 42rem two fifths,
  and below that it sits under the readiness card. The six figure tiles use the same
  measure (two columns from 26rem, three from 56rem). Without a price the readiness card keeps
  the whole row, as before.
- The price card under "All tenants" no longer grows with the number of tenants. It shows the
  monthly total, the five dearest tenants in a compact list (long names are cut short and
  complete in the tooltip, the amounts stand on the right), "+N more" and the link "All
  tenants". The link opens Capacity planning by price: the table has a column "Price per month"
  there (after "Stored", sortable, dearest first), for provider admins once a price is set.
  Your own organisation is no customer: like in the card it has no amount there ("Not
  billed") and does not rank among the dearest.
- The update check runs every six hours instead of once a day (four requests a day for the
  release list, far below the limit of GitHub without a token), so a release is known the same
  day. It still runs shortly after the api starts when the last check is older than that, and a
  failed check is tried again after an hour at the earliest, not before a rate limit lifts. The
  browser reads the version again every 15 minutes, so an open tab shows a new release without a
  reload. In the sidebar footer the version of a provider administrator stays "Version x.y.z"
  and carries the dot, instead of turning into the button "Update to x.y.z available".
- Agent self-update, all systems: every file of a release (license notices, restic, agent) is
  downloaded and checked before the first one replaces an installed file. Before, restic was
  already replaced when the new agent then failed its version check. Should the agent's own
  file then fail to move into place, restic and the notices get their previous content back.
- The license notices cover the restic of every target: `licenses/restic-deps/` holds 82 Go
  modules (79 or 80 per target; three only in `restic.exe`, FUSE and xattr only on Linux and
  macOS), and `scripts/restic-licenses.mjs check` compares each restic binary with the modules
  listed for its target.
- Dependencies: better-auth and its passkey plugin 1.7.15, `@better-auth/utils` 0.5.1, hono
  4.13.16, `@aws-sdk/client-s3` 3.1161.0, i18next 26.6.0, react-i18next 17.1.10,
  `@tanstack/react-query` 5.105.1, react-hook-form 7.91.0, react-resizable-panels 4.16.0,
  lucide-react 1.66.0 and cn 0.5.1 (Dependabot #95), and two major updates: `@hono/node-server`
  2 (2.1.6, Dependabot #87), the HTTP server of the api, the updater and the mounter, and unpdf 2
  (2.0.1, Dependabot #90), which reads the rendered PDF reports back in the tests only. With
  `@hono/node-server` 2 a request whose path holds a raw backslash is answered with 400 before it
  reaches a route, and a response without a body no longer carries `Content-Type: text/plain`;
  the advisory GHSA-rmxm-3fg6-px4f (its static file middleware, which Restow does not use) is
  closed with it.
- Dependencies, second round: better-auth and its passkey plugin 1.7.18, `@aws-sdk/client-s3`
  3.1163.0, mailparser 3.14.2, i18next 26.7.2, i18next-icu 2.7.0, react-i18next 17.1.13,
  `@tanstack/react-query` 5.106.1, react-resizable-panels 4.18.1, lucide-react 1.69.0 and cn
  0.5.2 (Dependabot #104), unpdf 2.1.0 (tests only, Dependabot #103), and for development vite
  8.3.6, `@vitejs/plugin-react` 6.2.1, tailwindcss and `@tailwindcss/vite` 4.3.4, vitest 5.1.0
  and Biome 2.6.5 (Dependabot #102). The workflows use docker/login-action 4.8.0,
  pnpm/action-setup 6.1.1 and sigstore/cosign-installer 4.1.3 (Dependabot #101). Since the
  passkey plugin 1.7.16 the `userVerification: "required"` Restow has always set applies to
  signing in as well: the browser asks for the passkey's PIN or biometrics there too, and a
  registration or sign-in without that check is refused. The origin a passkey ceremony is
  checked against comes from `RESTOW_PUBLIC_URL`, no longer from the request's `Origin` header.

### Fixed

- Release build: the image build checked the signed agent (`agent/prebuilt`) against the whole
  signed `SHA256SUMS`, whose line of the recovery ISO names no file of the image, and stopped
  there. Every other file is still checked against it. The recovery ISO is now built the same on
  a host started with UEFI and one started with BIOS (mdadm's initramfs hook adds `efivarfs` only
  on the former; `integrations/recovery/README.md`, "Reproducible build").
- Proxmox VE: a restore from the PVE web UI (storage `restow` > Backups > Restore) of a container
  ended with "Insecure dependency in exec while running with -T switch". pvedaemon runs Perl in
  taint mode, and the storage plugin handed the archive directory from restow-pve to
  pve-container unchecked. Every value the plugin hands back to PVE (archive directory, the NBD
  address and disk sizes of a VM restore, names, sizes of the listing) is now checked against
  what restow-pve sends and untainted, or the call is refused naming the value. `pct restore`
  and `qmrestore` on a shell were not affected.
- Retention frees space on a full storage target (#100). restic's normal prune writes repacked
  packs before it deletes the old ones, so on a full directory, NFS or SMB share, or an S3 bucket
  at its quota it failed and freed nothing. Every server-side prune (machines, file shares,
  Proxmox VE containers) now follows one policy: where the target reports its free space, a dry
  run checks that the repack fits; otherwise, and whenever a prune fails for lack of space, a
  prune that only deletes unused packs runs (`--max-unused unlimited --max-repack-size 0
  --no-cache`), and the repack follows in a later run once there is room. The maintenance
  listener answers an upload the full storage refuses with 403, so restic stops at once instead
  of retrying for a quarter of an hour. A machine's retention report says "Retention could not
  free space: target full" with the next step instead of a generic prune failure
  (docs/STORAGE.md, "A full target").

- File restore of a Proxmox VE container or VM: restoring the guest as a whole is now a button in the title row of the chosen restore point ("Restore whole container …"), which opens the restore dialog for exactly that point on the guest's page. Before, the only way there was a link under the file list.
- The calendar behind "Jump to date" marks every day with a restore point with a dot; bold text alone was hard to see.
- Dialogs no longer cut off their right side when a line inside cannot wrap (a long mail subject, an address): the dialog's grid columns may shrink below their content.

- Data safety: after restoring a database dump (the documented rollback with migrations, a host
  move from an online dump), the database knew less than the storage, and several passes
  deleted by the database's view without asking: the orphan sweep after every storage check
  removed every pack file without a row older than 24 hours on the primary and on every copy,
  overdue retention ran on the first scheduler tick without the legal holds and suspicion holds
  set after the dump, the clean-up removed staging and export areas without a row, the
  comparison of container repositories forgot restic snapshots no restore point named after 6
  hours, repository repairs and resets moved chains aside, and jobs that were running in the dump
  (restores into mailboxes, storage migrations, the file share purge, which the update pause did
  not stop) were put back into their queues two minutes after the start. Backups written after
  the dump could be lost. Now every deletion pass asks the deletion guard first, the storage
  backends refuse a delete outside one while restore mode is on, restore mode is switched on by
  the command line in the rollback procedure or by the worker itself when a storage target shows
  progress the database does not have (progress markers written next to the data), and jobs from
  before the restore are held: queued jobs, file share runs (restores into a share, mirror copies)
  and the tasks machines and Proxmox VE nodes fetch with their heartbeat (restores over a guest,
  uninstalls), while backups queued after the restore still run. The key mirror could also
  overwrite `tenants/<tid>/keys/<v>` in storage with another key when the restored database
  handed out a version again; it now never overwrites a stored key that differs (it reports it,
  always), the copy mirror and storage migrations neither, and a new key version is allocated
  above every version in storage. The same holds for the sealed repository password next to a
  restic repository: a file share whose first backup ran after the dump got a new password and
  its stored password was replaced, which made those backups unreadable; now the stored password
  is never replaced and the share begins a new repository next to the old one.
- Restore mode: snapshot and Proxmox VE retention now take the deletion permit before changing
  anything in the database and stop the run as soon as deleting is paused, so restore points due
  when restore mode (or a storage that cannot be compared) comes on mid-run stay active and keep
  their chunk references instead of being pruned in the database and losing their chunks to
  garbage collection after restore mode.
- Restore mode: EML and MBOX exports no longer fail when a copy storage target is unreachable or
  when restore mode is on: an export only resets its own leftover segments, and only when there
  are some. A failed machine enrollment likewise removes the repository it began under its new
  machine id in either case, under its permit, instead of retrying the removal outside it.
- Restore mode now also stops jobs from the restored database dump that were already running or
  waiting for a tenant slot when it came on (for example a mail restore or an archive backfill):
  they end cancelled (`job.restore_mode_hold`) within a few seconds, without a retry, instead of
  running to the end and writing into mailboxes.
- Restore mode now also refuses pointing a tenant's primary storage target at another location
  (`PATCH /api/v1/storage/targets/:id`) and moving or removing the installation default storage,
  and agent and Proxmox VE heartbeats no longer hand out tasks from the restored dump when the
  restore mode cannot be read (they answer 503 instead).
- Restore from a dump: `restow restore activate` could end with an unhandled database error
  half way through the swap, when ending the scratch database's other sessions also ended the
  connection its own check was still closing. Such a connection is now dropped quietly.
- The storage deletion-sites check now resolves aliased imports, namespace and element access,
  bound and destructured deletes and raw SQL on `archive_items` through the TypeScript checker,
  and counts each delete separately, so a second delete in a registered function is no longer
  missed.
- The restore explorer and the directory ignored a confirmation as empty: an object an admin had
  confirmed as empty still read yellow there while the readiness page showed it neutral. Both now
  read "empty" by the same rule as the readiness page. So do `/api/v1/users` and
  `/api/v1/objects`: an empty object (confirmed by an admin, or empty according to Microsoft 365
  and to the backup) is green there and never overdue, as `/api/v1/verify` and `/api/v1/status`
  already counted it, so a person with a backed-up mailbox and an empty OneDrive no longer reads
  yellow in `recoveryReadiness`.
- Hook documentation: a pre hook with `sqlcmd -Q "BACKUP DATABASE ..."` was documented as the
  way to application consistency on Windows. It fails on a default installation, because hooks
  run as SYSTEM and SQL Server 2012 and later give neither SYSTEM nor the administrators sysadmin.
  docs/AGENT.md, docs/WINDOWS-AGENT.md and agent/README.md now point to the native SQL Server
  backup and name the login the agent's service SID needs.
- The API now writes an unexpected error to its log before it answers with HTTP 500: the method,
  the path, the error's name and message (with secrets masked) and the first frames of its stack.
  Until now such a request failed in the browser while `docker compose logs api` showed nothing,
  so the cause could not be found without a debugger.
- Data safety: container repositories split across storage targets, a promotion that dropped
  the installation default, silent new backup chains and the HTTP 500 that followed. What
  happened on one installation: on 16 October 2026 (0.4.1) a copy target was promoted to primary
  while a container's first backup ran. Nothing pinned a run to one target, so its config, keys
  and first packs landed on the installation default and its later packs, index and snapshot on
  the new primary; the restore point looked fine and cannot be restored. The promotion also
  dropped the installation default from the tenant's targets (no placeholder was kept, unlike
  "keep" and "move"), so every repository that lay only there became invisible. The container's
  next backups failed with "get the restic credential of this run: Restow server answered 500"
  (`restic init` refused a prefix that already held a snapshot), also after "Reset repository",
  and each attempt left an orphan secret; from 0.4.2 on, every other container whose repository
  was not on the new primary silently began a new chain and its restore points became
  unavailable, although the repository was intact on the installation default. Now:
  - A container backup, a container restore and a file share run are pinned to the target their
    credential was issued for (`pve_runs.storage_target`, `file_share_runs.storage_target`).
    Credential issue, machine enrollment and every change of the primary take one lock per
    tenant; promoting a copy and "keep" refuse while a Proxmox VE backup (container or VM) or a
    file share run is running (`storage-switch-blocked-by-runs`), the switch of a "move" waits. A backup whose target stops being the primary anyway gets
    `403 storage-switched-during-run` for its writes and fails cleanly instead of finishing on
    another target. Caches of the tenant's targets (API and worker) compare the tenant's storage
    generation instead of only running out after one or five minutes.
  - "Keep" is refused while the tenant has any restic repository, now counting machines
    (revoked ones included) and file shares whose repository is being created (a container's
    first backup counts through its running run). Promoting a copy waits until every one of
    them is complete on the copy (see "Make primary" under Added). A promotion away from the
    installation default keeps it attached read-only (`previous`).
  - Before a backup, a container's repository must be complete on the primary (config and a
    key). Otherwise every target and the installation default are searched and the backup is
    refused with `pve-repository-elsewhere`, `pve-repository-split` or `pve-repository-missing`;
    the guest page explains it and the way out. A new chain begins without asking only when the
    repository is nowhere and no restore point refers to it. Data without a config is never
    passed to `restic init` (no more 500), the password is stored only after `restic init`
    succeeded, and after a reset whatever is left at the prefix is moved aside
    (`pve-guests/<id>.orphaned-<time>/`), never deleted (0.4.x deleted a leftover with a config);
    on write-once storage, where it cannot be moved, the new chain begins under a fresh prefix
    instead (see Added, "Write-once (WORM) storage").
    Retention and check of a container search the same places, the installation default
    included, and refuse with the same problems instead of "unable to open config file"; they
    also refuse while an active restore point's snapshot lies only on another target, where a
    prune on the primary would have removed the data it needs. No restore test of the container
    is planned while the guest records such a problem, and the guest page says that its restore
    check waits for the repository problem. File share
    runs check their repository the same way (`share.repository_unavailable`) and restores read
    from the target that holds it.
  - A "move" collects each repository from every target (primary, copies, retired targets, the
    installation default) and merges the halves of a split one; a repository that cannot be
    copied whole rejects the migration with a list, and restic checks every copied repository
    on the destination before the switch. Previously a data-only half was skipped silently.
  - Removing a retired location is refused while it holds any file of a repository no other
    target has, not only a `config`, and while it is the only place with a moved-aside folder
    (`previous-holds-moved-aside`; a "move" does not copy those), including a chain under a fresh
    prefix that was moved aside (`<id>.chain-<n>.orphaned-<time>/`). A directory target lists only
    the folder a prefix lies in.
  - New: Repositories › Repository repair (docs/STORAGE.md, "Repository repair"). A scan shows
    every repository of the tenant on every target and what each holds (`ok`, `elsewhere`,
    `split`, `data_only`, `password_only`, `missing`, `conflict`); the repair (recent sign-in,
    typed `REPAIR`) rebuilds split and misplaced repositories on the primary, verified by hash
    and by `restic check`; `config` and the keys are copied last, and taken away again when a
    file or the check fails (the container then refuses backups and retention with
    `pve-repository-repair-failed` until a repair succeeds or it is reset). It works only while
    no backup, file share run or storage migration of the tenant is active (backups wait for it
    meanwhile, and the primary cannot change), only on a scan that read every place (a directory
    whose folder is empty or missing counts as not read: a share that is not mounted), only on
    what still looks as in that scan, and under each repository's lock. Restore points whose
    snapshot is in none of a repository's parts become unavailable; a container repository with
    data but no config or key anywhere is moved aside and its restore points become unavailable
    ("lost"). A repository on no target is never marked lost by the repair: "Reset repository"
    is the deliberate way. An old location can be attached read-only for it ("Attach an old
    location read-only"). Audited as `storage.repositories.scanned`, `storage.repository.merged`
    and `storage.repository.lost`.

  **After updating, check:** run Repositories › Repository repair › Scan for every tenant that
  ever changed its primary (promoted a copy, "keep", "move"), with every storage share mounted.
  A container shown as `split` or `elsewhere` can be rebuilt; one shown as `data_only` (like a
  container whose config and keys lay only in a folder that is gone) cannot be opened without
  its config and keys: if an earlier location or a restored copy of it still has them, attach it
  read-only and scan again before you repair. Look in the audit log for
  `pve.repository.reinitialized` with `reason: "missing"` after a storage change: each one is a
  container whose old chain may still lie on an earlier location (for a promotion of 0.4.1, the
  installation default, by default the volume `/data/chunks`). The repair does not bring those
  restore points back (the new chain on the primary is complete, so the scan shows `ok`); they
  stay unavailable. Keep that location attached read-only so its data is not removed while only
  it has it; the old chain can be restored by hand with restic from there (its password is
  sealed next to it in `restow-repository-password.json`). What was checked about a missing
  `/data/chunks/pve-guests`: from 0.4.1 to 0.4.12 every delete on a directory target, restic's
  own included (it reaches storage through Restow's REST listener), removes single files and
  never a folder, so a `pve-guests` folder that does not exist at all (not merely empty) was not
  removed by those versions; check the host's shell history and volume restores.
- The page "Restow is temporarily unavailable" (the edge's page while the server restarts or is
  updated) speaks the language the app shows. It followed only the browser's language, so a
  German browser got it in German even where Restow was set to English, as on the public demo,
  which starts in English. The app now keeps its language in a cookie `restow_lang` that the
  edge reads first; without it the browser's language counts as before.
- Retention: a tenant with more than 65,535 active restore points (about 500 protected objects
  under the default tiers) could not run retention at all. The run and its preview asked for the
  checked restore points with one bind parameter per restore point, which PostgreSQL refuses past
  65,535; since nothing was pruned, the count only grew and every daily run failed. The failure
  also stopped every task after it: the mail-file sweep, the renewal and check of Object Lock
  and the archive deletion run. The checked restore points are now read by a join, the per-object
  check states take one array parameter, and each retention task runs on its own: a failing task
  is recorded with its error, the others still run, and the job ends failed instead of succeeded.
  The job keeps what every task did in `payload.result` (items deleted, records deferred, Object
  Lock renewals), also when it ends failed; before, a failed job carried only "retention tasks
  failed: snapshots".
- Mail archive: a request to look at a mailbox now, made while a pass over it was still running,
  was overwritten by the pass's own next time when the pass ended. It happened when the IDLE
  watch of an IMAP account began during the account's pass, when new mail was announced by IDLE
  or by a change notification during a pass, and on a resync asked for meanwhile. The account
  then showed "polled" and new mail waited for the next scheduled pass, up to half an hour for a
  watched account. A resync asked for during a pass lost its request as well, so the next pass
  was an ordinary one instead of the full rescan. The end of a pass (and a checkpoint during it)
  now keeps both: the earlier of the two due times and a resync request that is newer than the
  one the pass started with.
  This was the cause of the IMAP test that failed now and then ("shows a watched account as
  IDLE"); with a pass slowed down on purpose it failed every time before and passes now.
- Mail restore: a message, contact, folder or attachment could be created twice in the target
  mailbox when Microsoft Graph answered late. The Graph client sent every request again after a
  504, a 503 or no answer within five minutes, also a POST that creates something, although
  Exchange often has already stored the item when the gateway gives up; the report then counted
  one item while the mailbox held two. A request that creates something is now sent again only
  after an answer that proves nothing happened (429, or 503 with Retry-After). After a 504, a 503
  without Retry-After or a timeout it fails with the new cause "Microsoft did not confirm whether
  the change was carried out" (`graph.outcome_unknown`), and the next attempt checks the target
  first. Reads, PATCH, PUT and DELETE are retried as before; inside a `$batch` a creating
  sub-request answered 504 is handed back instead of being sent again.
- Mail backup: a mailbox folder whose subfolder listing was missing from Microsoft Graph's
  `$batch` answer counted as a folder without subfolders. The backup then removed the mail of
  the whole subtree from the new restore point, forgot its delta links and reported success. A
  `$batch` now hands back one answer per request: a read Graph left out is asked again and,
  if it is still missing, comes back as a 502; a 200 that is not Graph's envelope (a proxy's
  page, a body without `responses`) is an error. A folder whose subfolders could not be listed
  (left out, server error, throttled) keeps its stored subtree and is recorded as a failure.
- Mail backup: two quick HTTP 500 answers from Microsoft for a message's MIME export stored that
  message as JSON for good. It then had no original file for EML, MBOX or PST export, and no
  later incremental run asked for its MIME again. A plain 500 (without a conversion code) is
  now asked again twice with backoff; if it stays, the message is an item failure that the next
  run retries, and only after three runs in a row is its content kept as JSON. When five
  messages in a row get nothing but a 500 (an outage of the mailbox's backend), the run stops
  waiting for each further message: they fail at once and are retried on the next run, and a
  single request a minute checks whether Microsoft answers again. Every JSON copy
  now records why (too large, conversion refused, server error) and is logged. A copy stored
  after server errors ends the run with a warning on the message, in every run until its MIME
  arrives, since it has no original file for export yet. Such a copy, and one stored by an
  earlier version without a reason, gets its MIME asked for again on the next runs and is
  replaced by it when Microsoft hands it out.
- Mail backup: one message that a Dovecot or Gmail server cannot read blocked the whole folder
  over IMAP, on every run. Such servers refuse a whole `UID FETCH` ("Some messages could not be
  FETCHed") when one message of the set is broken; the metadata request for all new messages
  failed, the folder was retried once and then reported as failed with nothing new stored, and
  on a first backup the folder was missing from the restore point altogether. The request is now
  split until the unreadable messages are found: each of them is an item failure naming the
  message, and the rest of the folder, new mail included, is backed up, also when a long run of
  messages is damaged. Gmail's "Account exceeded command or bandwidth limits" is recognised as
  the account's download limit: it is not split into further requests, and the folder fails
  once (retried on the next run) instead of once per message.
- Mail backup: an IMAP folder that failed during a full read (a requested full backup, or after
  the server changed its UIDVALIDITY, for example after a migration) kept only what that attempt
  had downloaded, often nothing, although the previous restore point held all of its mail. In a
  requested full backup the previous messages that were not read again are now carried forward
  with their current flags. After a UIDVALIDITY change the messages already read under the new
  UIDs are kept together with the previous copy of every message not read again yet, and the
  next run goes on with the rest instead of starting over, so a folder larger than a daily
  download limit gets through after a few runs; once it is read completely, the previous
  copies go.
- Mail backup: when an interrupted IMAP backup was resumed after a folder had been renamed or
  deleted in between, the restore point kept the folder the earlier attempt had already stored
  next to its new name, so a restore brought back a folder that no longer existed and every
  message of a renamed folder twice. Folders the server no longer lists are now dropped from
  the resumed restore point, also a folder the earlier attempt was still in.
- Mail backup: on an IMAP server that reports a NIL hierarchy delimiter (a flat namespace) or
  leaves out UIDNEXT when a folder is opened, the folder's state could not be read back, so
  every run downloaded the whole folder again, every night, which can hit the server's download
  limits. Such folders are now backed up incrementally. A folder the server opens without
  UIDVALIDITY made the whole run fail; now only that folder fails and keeps its previous copy.
- Mail backup: IMAP runs are faster and upload far less. After every folder, also one in which
  nothing had changed, and during a download every 250 messages, the run rewrote its whole
  object list to every storage target; a nightly run over a large mailbox without new mail
  uploaded about as many partial manifests as it had folders, and a first backup grew with the
  square of the mailbox size. A folder without changes now writes no checkpoint, and checkpoints
  after a folder and during a download come at most once a minute, during a download also less
  often as the restore point grows.
- Mail backup: a Gmail or Google Workspace account was downloaded and stored once per label plus
  once more in All Mail, because Gmail shows every label as an IMAP folder. A first backup
  transferred several times the mailbox size against Gmail's daily download limit, every newly
  labelled message was downloaded again per label, and a restore to another provider created a
  copy per label. Messages are now downloaded once, from All Mail, Spam and Trash, and their
  labels are kept with each message. INBOX, Sent and every label folder still hold their
  messages in the restore point, so they can be browsed, exported and restored on their own as
  before; their copies take the content of the All Mail message without a download. If All Mail
  is hidden from IMAP in the Gmail settings, the account is still backed up folder by folder and
  every run says so in a warning.
- Mail backup: a Microsoft 365 mailbox with an online archive (In-Place Archive) gave no sign
  that the archive is not backed up. Mail that a retention policy or the user moved there was
  reported as removed by Graph, left the new restore points, and the run stayed green. Every run
  now asks Microsoft whether the mailbox has an online archive and, if it has one, ends with a
  warning that it is not covered (Graph offers no generally available way to read it). When
  Microsoft does not answer that question (a missing permission, the beta interface not
  available), the run also ends with a warning, saying that Restow could not check, and the next
  run asks again; only a proven "no archive" leaves the run green.
- Mail backup: when the consent was revoked or an Application Access Policy was added while a
  Microsoft 365 mailbox backup was running, every further folder became a warning and the run
  committed a restore point that carried those folders forward without reading them, shown as
  "completed with warnings". Once the mailbox itself refuses access, the run now fails with the
  access cause and keeps no such restore point; a refusal of a single folder stays a warning.
- Mail backup: a Microsoft 365 message whose content changed while its subject and preview stayed
  the same kept its old copy in the backup: an attachment removed from a received mail in
  Outlook, or its text edited after the first 255 characters. The backup now also compares the
  message's text and its list of attachments and downloads the message again when they changed.
  Flag, read-state, category and retention changes still download nothing. When Microsoft does
  not answer that check for a changed message, the stored copy is kept, the run ends with a
  warning instead of green, and the next run checks the message again. A copy stored before this
  version is downloaded once more on its next change.
- Mail backup: a Microsoft 365 message stored as JSON (too large or not convertible to MIME) lost
  the Content-ID of its inline attachments, so after a restore the images in its HTML body were
  broken. The Content-ID is now backed up and restored. Messages stored as JSON by earlier
  versions do not have it and cannot be repaired.
- Mail backup: attachments of calendar events (an agenda attached to a meeting, for example)
  were not backed up and nothing said so. They are now backed up with each event of a user's
  calendars, also those attached to a single moved occurrence of a series, and read again only
  when the event changes; an attachment that cannot be read is reported as a failed item. The first run after the update adds them for all events that still
  exist. Group calendars do not hand attachments to Restow: a run whose group calendar has
  events with attachments now ends with a warning that says so.
- Group backup: when Microsoft Graph refused the attachments of group conversation posts to
  Restow, the posts were backed up without their files and the run was green. Such a run now
  ends with a warning naming the number of posts concerned, and the posts are marked as backed
  up without attachments. Once Graph hands the attachments out, the next run adds them. A mail
  forwarded as an attachment to a post, and a file Graph lists without its content, were left
  out silently as well; they are now read on their own and kept with the post, a OneDrive or
  SharePoint link attachment is recorded by name, and an attachment that cannot be read ends
  the run with a warning and is read again on the next run.
- Group backup: when Microsoft Graph refused the full event list of a group calendar and Restow
  read it through the calendar view (five years back to two years ahead), every backed-up event
  outside that window was removed from the new restore point, although it still existed. Such
  events are now kept as last backed up, and the run ends with a warning that the group calendar
  was read within a time window only.
- OneDrive and SharePoint backup: a file or shortcut that one run could not read (a checked-out
  file, for example) lost its author, its last editor and its sharing when the next run fetched
  it again: the snapshot showed a shared file as not shared, and a shortcut was dropped without a
  word. Such items are now stored as completely as any other, and a file whose content is
  unchanged keeps what the earlier backup knew about it.
- OneDrive and SharePoint backup: a file or folder whose only change was its sharing (shared
  with the organisation or through a link after its last edit, or no longer shared) kept its old
  sharing in every later restore point, because the incremental backup never heard of the
  change. Restow now asks Microsoft for sharing changes too, with the sharing each item inherits
  from its folder, and records the current sharing without downloading the file again; a sharing
  change that cannot be read is reported as a failed item and read again on the next run.
- OneDrive and SharePoint backup: an item that Microsoft listed without saying whether it is a
  file, a folder or a shortcut was skipped with a line in the log only, and the run was green; a
  new file that arrived this way was missing from every restore point until it changed again.
  Restow now asks Microsoft for the item itself and backs it up; an item that still cannot be
  told apart is reported as a failed item and tried again on the next run.
- OneDrive and SharePoint backup: a downloaded file was checked only for its length, so bytes
  of the right length but the wrong content were stored as a good copy, and restore checks
  confirmed them (they compare with what was stored). When the server announced no length, the
  bytes were not checked at all. Restow now compares every downloaded file with the QuickXorHash
  Microsoft reports for it (files of another size than reported, such as Office documents
  SharePoint rewrites on download, carry no hash to compare with) and, without an announced
  length, with the reported size; such a rewritten Office document is then taken when its
  bytes form a complete ZIP, so it does not fail on every run. A file that changed while it was read is stored as its newer
  version; any other mismatch keeps the last good copy, is reported as a failed item and is read
  again on the next run.
- OneDrive and SharePoint backup: a file that could not be read and was deleted later in the
  same run (or a file in a folder deleted later in the same run) stayed in the run's failed
  items and was tried again on the next run, although it no longer existed. Such failures are
  now taken back; a folder moved out of the deleted one in the same run keeps its files' failures.
- SharePoint backup: a document library that Microsoft refused to Restow (403, 404, 423) kept its
  files from the previous run in the new restore point, with nothing in the restore point saying
  so; it looked as current as the libraries that were read. The library folder is now marked as
  carried forward from an earlier run, with the time its files were last read, and `site.json`
  says the library was not read in this run. The run still reports the library as a failed item.
- Mail restore: a message backed up in the JSON format (Graph had refused its MIME export: larger
  than about 150 MB, protected with IRM or not convertible) could not be restored into a mailbox.
  The backup stores the message with its transport headers (Received, DKIM-Signature, Message-ID
  and the like), the restore sent them back, and Graph refuses every header that does not start
  with `x-` on a new message (400 `InvalidInternetMessageHeader`), so each such message failed.
  The restore now sends only custom `x-` headers (at most 5, without the ones Exchange stamps on
  delivery) and says how many transport headers stay in the backup. A message that was not a
  draft also comes back as received mail with its own received and sent dates instead of a draft
  dated the day of the restore (the properties `PidTagMessageFlags`,
  `PidTagMessageDeliveryTime` and `PidTagClientSubmitTime` are set when it is created); if
  Exchange still shows it as a draft or with other dates, the message is "Not confirmed" with the
  reason.
- Mail restore: no message larger than about 3 MB could be restored into a mailbox. The restore
  sent every message as one base64 MIME upload, Graph takes at most 4 MB in one request and
  refused it (413), and the item failed with "restore it as a download (EML) instead"; an ordinary
  mail with a 5 MB PDF was enough. Before Graph refused it, a 100 MB message also took about
  230 MB of memory. A message whose base64 MIME is larger than 3.5 MiB is now created from its
  header and body, and its attachments are added one by one (from 3 MB through an upload
  session, up to 150 MB each), with inline images and attached messages (as .eml); the backup
  is read twice as a stream and no attachment is held in memory. Afterwards the message's
  attachments are listed and compared by name and size. What does not come back (transport
  headers such as Received and References, the exact MIME) is said on the item; an attachment
  that could not be added or that the message does not list, or a different Message-ID, makes it
  "Not confirmed". Images an HTML body carries inline as `data:` URIs (a newsletter) become inline
  attachments so the body fits one request; a text that is larger than 4 MB on its own still
  cannot go into a mailbox and fails with "restore it as a download (EML)". A message of this
  size without a recorded draft state (a group conversation post) is created as what its MIME
  import would be, received mail when its header has Date and From, instead of a draft dated the
  day of the restore that still counted as confirmed; a message from the JSON fallback whose
  draft state the backup does not record and that Exchange shows as a draft is "Not confirmed".
  An encrypted (S/MIME, PGP/MIME), opaquely signed or rights-protected (Purview) message of this
  size is not rebuilt, since Exchange could not open or check the result: it fails with the hint
  to restore it as a download (EML). A signed message (multipart/signed) is restored readable,
  with its signature file attached, but "Not confirmed", because the signature no longer
  matches. Up to that size such messages are imported as they are and keep their protection.
- Mail restore: when Exchange carried out a create but its answer was lost (the gateway answered
  504, no answer came in time, or the connection broke), nothing checked whether the item already
  existed. A message was then reported as failed although it was in the folder, or, sent again,
  ended up there twice; a folder whose create was sent again failed the message with 409; a
  contact or an attachment could be duplicated. The restore now looks first: a message by its
  Message-ID in the target folder (a copy the folder did not have before the restore is the one
  the create made), a folder by its name (also after a 409), an attachment by name and size on
  its message, a contact by name and address. Exchange may still be working on the request when
  the gateway gives up (a large import into a throttled mailbox commits a minute later), so it
  keeps looking for about two minutes before anything is sent again. What it finds is kept and
  the item says so (it counts as restored, without the confirmation a matching item gets); only
  what none of the looks found is sent once more, and when the first create still made its copy
  after all, the message or attachment is "Not confirmed" with both copies named. An event is
  sent once more
  with the same `transactionId`, so Exchange returns the one it made. A message without
  Message-ID and a contact that is not found are never sent again but reported, so that no second
  copy is made.
- Mail restore: a restore job that was retried (after an update's drain, an expired attempt or a
  lost IMAP connection) only had the target to tell what its earlier attempt had done, and that was
  not enough. Into a server that re-renders what it stores (Exchange over IMAP) every message the
  first attempt had appended was appended again, as was every message without Message-ID; in
  Exchange a message whose create had gone through but whose attachments or flags never followed
  was skipped as "already restored", without its attachments and without a failure. A restore job
  now keeps its own record of what it restored (a finished message, or one that exists but still
  waits for its attachments), one database row per item, written in batches of only what is new,
  so the record of a mailbox with a million messages costs no more per batch than that of a small
  one; it is dropped when the job ends. An attempt that restored nothing writes nothing, so a
  restore stuck on one item until its time limit still uses up its retries and fails instead of
  continuing for free for up to 21 days. A retry reports what an earlier attempt
  restored as "restored by an earlier attempt of this job" with that attempt's verdict, finishes a
  message that still lacks attachments (only the missing ones are added) and never restores a
  message twice. For the moments the record does not cover yet, a rename-mode retry now also takes
  a copy that the server re-rendered (only for a Message-ID that occurs once in the restore, so two
  different messages with the same Message-ID are still both restored), finds an IMAP message
  without Message-ID by size and SHA-256 within a day of its date (a server judges the day in its
  own time zone, so a message from late in the evening is on the next day there), and adds missing
  attachments to an Exchange message it finds in its restore folder. In "skip" mode such an
  identical message in the original mailbox is skipped as already there, not reported as restored
  by an earlier attempt, since the mailbox may have held it before the job.
- Mail restore: an imported mailbox (PST, MBOX, EML) or an IMAP backup restored into a Microsoft
  365 mailbox lost its read state, follow-up flags and keywords, yet every message counted as
  confirmed. The restore only read Exchange's own properties; the IMAP flags were ignored. `\Seen`
  now sets the read state (unread without it), `\Flagged` the follow-up flag, keywords become
  categories, and flags Microsoft 365 has no counterpart for (`\Answered`, `$Forwarded`) are
  named on the item. Folder names came from the escaped path ("100%" became "100%25", "A/B"
  became "A%2FB"); they are now the real mailbox names, and in "skip" mode `INBOX` goes into the
  target's inbox and a mailbox with a SPECIAL-USE (`\Sent`, `\Drafts`, `\Trash`, `\Junk`,
  `\Archive`) into the matching folder, instead of new top-level folders "INBOX" and "Sent".
- Mail restore: a message that Exchange created as a draft (a MIME import whose header lacks Date
  or From, for example) counted as confirmed as soon as its Message-ID matched, although it was
  no draft in the backup and Outlook shows it as an unsent draft. The draft state of every
  restored message is now compared with the backup (`isDraft` of an Exchange backup, `\Draft` of
  an IMAP backup or import); a difference makes it "Not confirmed" with the reason.
- Mail restore of a Gmail or Google Workspace backup: every message came back once per label and
  once more for "All Mail". Gmail shows a message in every mailbox that is one of its labels, and
  each mailbox was restored on its own, so a whole-account restore into another server or into
  Microsoft 365 (a migration, or after the account was lost) wrote a message with three labels
  four times; into Gmail itself it also came back as separate copies. Each message is now restored
  once, into the folder its labels point to (Inbox, then Sent, Drafts, Trash, Spam, then its first
  own label, else the archive), and its other labels follow: into Gmail as labels again, on
  another IMAP server as keywords, in Microsoft 365 as categories; Starred becomes the flag. A
  server that keeps no new keywords is not sent any, and the result names the labels that are
  lost, as it does when Microsoft 365 refuses the categories and the flag of a message. A retried
  restore into Gmail that finds a message its earlier attempt appended adds the labels as well,
  in case that attempt ended before them. The objects of the backup that stood for the other labels are listed as skipped with
  what became of their label, and Gmail's Important and Starred are not created as folders on
  another server.
- Mail restore: an event that had attachments counted as confirmed although nothing of its
  attachments came back. Backed-up event attachments are now added to the restored event (from
  3 MB through an upload session, up to 150 MB each) and confirmed on it by name and size; those
  of a moved occurrence of a series go onto that occurrence once its changes are applied again,
  and an attached item (a forwarded mail, an event) comes back as a file with its content as
  JSON. An event whose attachments the backup does not hold (a backup that did not save them, a
  group calendar) is "Not confirmed" with the note that its attachments were not part of the
  backup.
- Group conversations: a post whose attachments Microsoft did not hand out to the app (or some of
  which could not be read at the backup) came back from a restore or a ZIP download as
  confirmed, and the restore explorer showed it like any other post, although its files were
  never backed up. Such a post is now "Not confirmed" with the attachments it lacks, and the
  explorer shows "Not all attachments backed up" on it, naming both causes. An EML ZIP or
  MBOX export of such posts reported every one of them as exported and finished clean; they are
  now listed with the status `incomplete` and the reason in `MANIFEST.csv`, counted and named
  on the export page ("Mails without all their attachments"), and the export shows "Completed
  with issues".
- Restore job page: the explanation of a skipped item did not always fit. An event attachment
  read "Belongs to a message that was not restored", also when its event was skipped because the
  calendar already had it; an attachment inside a restored message's MIME, a Gmail message under
  a further label, and Gmail's Important and Starred folders read "The target already holds this
  item", although the target held no such item. Such items now say that they belong to an item
  (a message or an event) that was not restored, belong to an item that already exists, were
  restored with another item, or are no item of their own in the target (carried as a label,
  category or flag).
- Restore into another IMAP account: the target was stored as the bare login and looked up without
  order, source or status, so with two IMAP sources that know the same login (an old and a new
  server during a migration) a restore could write into the wrong server while the job reported
  success, and it could even pick an account that is no longer protected. The dialog now sends the
  chosen account itself (its suggestions name each account's source), the API records the
  account's id and the worker resolves exactly that active account. A login that more than one
  active account has is refused with the sources named ("Choose the account from the
  suggestions"); a login that only one account has, as sent by older API clients or jobs queued
  before the update, still works. A restore of an imported mailbox into a Microsoft 365 mailbox
  whose address two mailboxes of the tenant share is refused the same way instead of picking one.
  The job list, the job page and the audit entry name the target account by its login and source
  ("Into info@contoso.test · New mail server"), not by its id.
- OneDrive/SharePoint restore: in "rename" mode an Office file of a SharePoint or OneDrive for
  Business library came back as a numbered copy ("Report 1.docx") next to the unchanged original,
  and every retry of the job (after an update's drain or a restart) added one more ("Report
  2.docx", ...). SharePoint rewrites the document properties of an Office file on download, so the
  backup holds other bytes than the library, and the duplicate check compared the library's size
  and hash with the backup's. The unchanged original is now recognised by the size and hash the
  library reported at backup time, the backup's own hash is used for everything else, and the job
  records which item it uploaded for which file, so a retry never uploads it again. Such files
  were also marked "Not confirmed" after every restore because the sent bytes were compared with
  the hash the library reported at backup time, which belongs to the library's rewritten copy;
  that comparison is gone. A library that rewrites the uploaded file as well (the usual case for
  SharePoint document properties) still reports another size or hash than was sent, and the file
  stays "Not confirmed" with that size or hash as the reason: Restow cannot check what the
  library made of it.
- OneDrive/SharePoint restore: a OneNote section could not be restored into its notebook while
  the notebook was still there (the usual case: one section deleted or damaged). OneDrive lists a
  notebook as a package, not as a folder, and the restore stopped at it with "a file with that
  name exists", so the notebook and every section below it failed in every mode. A notebook in the
  target is now treated as the folder it is, and the sections go into it.
- SharePoint restore: a library Graph refused at a backup keeps the files of the last run that
  could read it, but a restore and the restore explorer showed them as if they were that backup's
  state. The library and every file restored from it now say that the library could not be read
  at this backup and from when its files are, and the explorer shows "Library not readable at
  this backup" with that date on the library. The files keep their normal verification.
- OneDrive/SharePoint restore and mail restore: a large file started again from its first byte
  after any hiccup on one of its fragments. A 500 or 502 from SharePoint, a connection that broke
  while a fragment was sent, or a fragment sent once more after a timeout (which the session then
  refused with 416) failed the whole file, and the half-finished upload session was left open on
  the target; a retry of the job uploaded it again from 0. A 40 GB file needed some 4,000
  fragments in a row without a single error. The restore now asks the session what it holds and
  sends only what it lacks, up to six times per fragment with a growing pause; a file reads that
  part again from its backup, also one the session lost. When it gives up, the upload session is
  cancelled. The same applies to attachments from 3 MB that are added to restored messages.
- Mail archive: a resync asked for while a pass ran that a change notification or IDLE had
  started was still lost. The end of that pass cleared the mailbox's "new mail" mark, and the
  next pass then counted as a scheduled one because the request was only looked at when the mark
  was set: Graph skipped the full catch-up, IMAP did not rescan, and the request was removed as
  if it had been carried out. A resync request now decides the next pass by itself, keeps the
  mailbox marked until it ran, and only the pass that ran as that resync clears it (a request
  made during that pass stays for the next one).
- Mail archive (security): any mail that carried an `X-MS-Journal-Report` header, or whose first
  part merely looked like a journal report's envelope (`Sender:`, `Message-ID:`, a recipient
  line), was processed as an Exchange journal report, also at the archive address of an IMAP
  account. An outsider who mailed an archived user whose provider copies mail to the archive
  could so plant an item labelled `journal` into every mailbox of the tenant the forged envelope
  named, and the mail the user actually received was replaced by its attachment. Only a mail
  with the header sent to the tenant's journal address alone is now taken as a journal report;
  everything else, a copy to an account address always, is archived as received (source
  `smtp_forward`) and, when it is built like a report, flagged `journal-shaped`. docs/IMAP.md
  describes how to restrict port 25 to Exchange Online.
- Mail archive: capture from a mailbox (Graph and IMAP) skipped every mail whose Message-ID the
  archive already held for the mailbox, before downloading it. A second mail with the same
  Message-ID and other content (a ticket or notification system that reuses its ids, a resend
  with edited content, a sender who copies an archived mail's id on purpose) was therefore never
  archived and only counted as skipped, although the archive's own rule keeps both and flags
  `message-id-conflict`. A Message-ID now skips the download only together with a cheap check
  that it is the same mail: for IMAP the size (RFC822.SIZE) or the Date header (ENVELOPE),
  for Graph the Date header (`sentDateTime`). Anything else is downloaded and decided by the
  append, which merges a true duplicate and keeps a different mail. A rescan after a
  UIDVALIDITY change still downloads nothing that is archived already, also on Exchange, whose
  RFC822.SIZE is an estimate unless `EnableExactRFC822Size` is set (by size alone it would have
  downloaded the whole mailbox again after every mailbox move).
- Mail archive: the one-time takeover of a mailbox's existing mail (the backfill) could restart
  forever or never run. Its position lived only in the job's cursor, and a continuation after the
  time budget (2 hours for Graph, 30 minutes for IMAP, the latter only checked between folders)
  is a new job with an empty cursor, so every continuation started again with the first folder:
  quadratic work, and for a large mailbox a backfill that never got past its biggest folder. The
  backfill was also queued exactly once, at activation: a failed enqueue, a job that used up its
  retries during an outage, or a run skipped while the stream was off left the stream
  "taking over" for good with no alert, and its older mail never reached the archive. The
  position is now kept on the capture stream (migration 0080 `backfill_cursor`), IMAP also stops
  inside a large folder, every capture pass queues the backfill again when none is queued or
  running (after a failed job, and after one that ended waiting to retry what the server
  refused, once an hour: before, such a job ended plainly completed and the next pass queued a
  new one at once, hitting an account under Gmail's cap again on every pass; it now lists what
  waits as failed items), a failed backfill job can be retried under Jobs,
  and a takeover not done after 48 hours or whose last job failed is shown as stuck on the
  archive page and raises the capture alert `backfill_stalled`.
- Mail archive: IMAP capture dropped mail with only a warning in the log, and the account stayed
  "live". The takeover of the existing mail marked a folder done on any NO to EXAMINE, a
  throttling cap such as Gmail's "[OVERQUOTA] Account exceeded command or bandwidth limits"
  included, and gave up a message the server listed but did not deliver after one try; live
  capture never reads below that point, so the folder's or message's older mail never reached
  the archive. The catch-up skipped folders whose STATUS or EXAMINE failed and dropped the count
  of messages it gave up on. Now a server limit stops the takeover and the catch-up without
  counting against any folder (on STATUS, EXAMINE or FETCH; Gmail's cap lasts hours while a
  takeover downloads the account, and every live pass would have counted it), the next job or
  pass resumes; a folder refused otherwise and an undelivered message are tried again by the
  next jobs and only given up after three. The takeover counts a folder as a gap of its own (`backfill_folder`,
  migration 0087), apart from the live capture's: a live pass that only asked STATUS no longer
  resets its attempts (a folder that refuses EXAMINE was never given up), and failures of both
  no longer add up, so a folder refused for two passes is not given up and then marked done by
  the next live pass with its older mail missing; only a takeover of that older mail (the
  backfill, or a resync that reads the folder from the start) resolves it. Whatever is given up,
  by the takeover or the catch-up, is kept as a
  capture gap (migration 0081 `archive_capture_gaps`): the archive page shows the way and the
  mailbox as incomplete with the count, `GET /api/v1/archive/capture/mailboxes/:objectId/gaps`
  lists them, the capture alert `capture_gap` names them, and a gap that is taken in later is
  resolved.
- Mail archive: Graph capture lost old mail that a user moved into a folder made while the
  takeover of the existing mail ran. The takeover fixed its folder list when it started, and the
  catch-up's first look at the new folder left every mail received before capture started to the
  takeover, then stored the folder's delta link, so nobody ever read those mails again (certain
  without change notifications). The catch-up now remembers the folders the mailbox had when
  capture started and reads a folder made later in full, and the takeover lists the folders again
  before it reports completed and takes over the new ones.
- Mail archive: the takeover of a Microsoft 365 mailbox's existing mail skipped one older mail
  for every mail the user deleted or moved out of the part of a folder already read. It paged
  each folder with Graph's nextLink, which for a folder's messages is an offset (`$skip`), over
  hours or days of continuations; each removal shifted the rest by one, and the catch-up leaves
  mail received before capture started to the takeover, so those mails never reached the
  archive (an Inbox of 80,000 mails with 40 newer mails deleted meanwhile lost about 40). The
  takeover now pages by received time, oldest first, and asks each page afresh from the last
  one's time; a takeover in progress pages its current folder again from the start (held mail
  is skipped without a download).
- Mail archive: Graph capture dropped for good every message whose MIME export failed and logged
  it as "too large for a MIME export". Two transient HTTP 500 on `$value` in a row, and items
  Exchange cannot convert to MIME (IRM, corrupt items), ended up there as well as mail over
  ~150 MB, and the message was marked handled, so no later pass asked for it again. A 5xx now
  keeps the message pending (a catch-up and the takeover put it into the pending list) and it is
  fetched again on the next passes, given up only after three failures; a message too large or
  not convertible is recorded as an open capture gap at once (`too_large`, `not_convertible`,
  `export_failed`), shown on the archive page and named by the capture alert.
  Attempts counted once per pass, with no time between them, so an outage of minutes still lost
  mail for good: with a full batch of 500 announced messages passes ran back to back, and
  Exchange answering 500 on `$value` for two minutes during a backlog made 600 fetchable messages
  gaps nobody asked for again; an IMAP folder or message the takeover gave up after three jobs
  (about half an hour) was just as final. An attempt now counts at most once an hour (migration
  0088), so a gap opens after two hours of failures at the earliest; a pending message that
  failed or whose export failed waits before its next fetch (10 minutes, doubling, at most an
  hour; the mailbox is due again then), also when passes run back to back; and an open gap that
  may succeed later is asked for again once a day: an undelivered IMAP message, the older mail
  of a folder the takeover gave up (read from its first UID), a Graph message whose export or
  fetch failed. One too large or not convertible is not.
- Mail archive: a captured mail could be committed with a chunk that existed nowhere. Capture
  reuses a chunk the store already holds, also one an expired backup left unreferenced, and
  scrub's garbage collection does not wait for continuous capture or the journal receiver: when
  it collected such a chunk between the upload and the commit, the reference landed on nothing
  and the item could never be read back. The commit now checks after taking its references that
  every chunk still exists; if one is gone it releases them, stores the mail again (the missing
  chunks are written anew) and commits then.
- Mail archive and storage: the sealed record of each archived mail
  (`tenants/<tid>/archive/`) was never copied after it was written. A copy target added later
  never received the records written before it, a `move` of the primary left them only on the
  old location, the completeness check before promoting a copy did not count them, and the old
  location could be removed while it held the only copy of years of records with their Object
  Lock retention. The copy mirror of the storage check, the migration and the completeness
  check now include them, each written with the item's retention (records of items deleted
  after their retention are left out), and removing an old location is refused while it holds
  a record no current target has. The copy dialog lists "Sealed archive records". The storage
  check's mirror reads the records from the catalog, a page at a time, instead of listing the
  whole archive prefix and looking up every record's retention on every check (for a tenant
  with millions of archived mails: a listing of several hundred MB in the worker, thousands of
  catalog queries and a check of every record on every copy each time, so the check ran for
  hours and the pack mirror and garbage collection after it were delayed): a scheduled check
  copies only the records written since the last one reached, a full check and the first check
  after a copy is added or changed go through every record.
- Mail archive: the deletion run after the retention period read the legal holds and every
  due item of a tenant once (a whole capture year under the default "end of year" rule) and
  then deleted item by item. A legal hold placed while it ran did not stop it for the items it
  had not reached yet, the list of all due items sat in the worker's memory, and a cancelled
  job did not stop. The run now reads the due items in batches of 500 in retention order (an
  index, migration 0082), checks the legal hold inside the delete statement itself and writes
  the audit entries in the same transaction, and stops between batches when the job is
  cancelled.
- Mail archive: the first deletion after the retention period made the archive check report a
  broken chain for good. The deletion run removed the item and with it its chain link, so the
  check recomputed the next entry against a predecessor that was gone, and every daily anchor
  after the deletion pointed at a shifted position; a real deletion by hand could no longer be
  told apart. The run now keeps the link of each deleted item as a tombstone (hash, time,
  previous and own chain hash, position; no content; migration 0083, append-only), written in
  the same statement as the delete. The check walks items and tombstones together, counts them
  for the anchors (so do the nightly anchors) and reports "deleted after the retention period"
  separately from a break; a row removed without a tombstone is still a break. The next capture
  after a deleted newest item links to its tombstone.
- Mail archive: the deletion run after the retention period removed only the item's row in the
  database. The chunk references the item held were never released, so storage only grew, and
  its sealed record stayed on the primary and every copy, so the "deleted" mail could still be
  rebuilt, while the audit log said it was deleted. The run now releases exactly the item's
  references in the same transaction (chunks a backup or another item still uses keep theirs;
  garbage collection decides), and deletes the sealed record on the primary and every copy. A
  target that refuses (Object Lock still active, an outage) keeps the record queued (migration
  0084) for the next run; the run reports it as deferred and audits it, never as deleted.
- Restore check: the attachments of Exchange messages stored as JSON with separate attachments
  (messages too large for a MIME export) and the earlier versions of OneDrive files were never
  read back, not by the weekly check and not by a health check, although the health check is
  described as reading every object. A message whose attachment chunk was missing from the
  chunk index was rated green. A sampled message now has its attachments read with it and a
  sampled file three of its versions (the newest, the oldest and one at random; OneDrive keeps
  up to 500, and reading all of a sampled 1 GB file would read hundreds of GB and run the weekly
  check into its deadline); a failing attachment or version counts against the message or
  file with its cause ("items missing" and so on). The health check reads every attachment and
  version, also one whose message is not in the snapshot, and the versions of a file emptied to
  0 bytes (they hold its real data; the empty file itself is no item to read).
- Restore check: a backup whose run could not back up some items (a folder denied on every run,
  hundreds of failed messages) was rated green as long as what it held read back fine, on the
  readiness page, in the tenant rating, the statistics and the `verify.completed` webhook; only
  the run in History said "partial". The rating now takes the failed items of the run that made
  the checked backup into account: yellow ("the backup is incomplete") while items failed, red
  for items that failed in each of the last three runs. Green needs an intact read-back of a
  complete backup. The `job.completed` webhook of a backup now carries `failedItems`.
- Restore check: a backup whose manifest was deleted on every storage target (a lifecycle rule
  on the manifests prefix, a cleanup by hand) kept its last green rating for good. Every check
  ended "not completed", which rates nothing, and the storage check read only packs; an object
  no longer backed up (removed from its source, in no job) stayed green forever, although
  nothing could be restored from that backup. A manifest that no target has, while the same
  targets still hold the tenant's keys or other manifests, is now evidence: red "the index of
  the latest backup is gone" (`manifest_missing`); an emptied or unmounted target still leaves
  the check incomplete. The storage check asks every target for the manifest of each active
  backup (a sample run: the newest of each object) and files the same red finding, named by the
  `scrub.corrupt` alert. Three checks of the same backup in a row that could not complete now
  rate it yellow ("the last checks could not complete", `check_incomplete`) with a "needs
  attention" alert, so an old green no longer counts as proof while nobody can read the backup.
- Restore check: a mailbox whose backups stopped right after a green check (an expired Entra
  secret, say) stayed green on the readiness page, in the tenant rating, the integration API and
  the statistics until the next weekly check, although the check itself rates a backup older
  than 48 hours yellow and one older than 7 days red. The age of the newest backup was rated only
  when a check ran. It is now judged when the view is built, the worse of the check's rating and
  the age counts, and the reason ("the latest backup is n hours old") is listed with the current
  age. Objects removed from their source or in no backup job are still rated without it. The
  same rule applies wherever an object's rating is shown: the integration API (`/v1/objects`,
  `/v1/users`), the directory's mailbox list and a backup job's members, which still showed the
  stored green until the next check.
- Restore check: a rating that stayed red or yellow raised nothing when its cause got worse. A
  mailbox red only because its newest backup was too old ("Backup too old") gave no new alert
  when the next check found messages missing, unreadable or different, its manifest unreadable
  or the test restore failing, so the operator kept acting on "merely too old"; a yellow that
  gained a new cause (a pack the storage check cannot read, items the backup could not back up,
  an unconfirmed test restore, checks that could not complete) was just as quiet. Such a check
  now raises `verify.red` again with the "a restore would not be complete" wording
  (`previousRedReason: "outdated"` in its details), or `verify.yellow` for the new cause. Damage
  the storage check finds still raises `scrub.corrupt`.
- History: a restore check that rated a backup red (a pack the storage check found damaged, a
  backup more than seven days old, a failed test restore) was listed as a neutral "Completed"
  whenever none of its sampled items failed, next to "Completed with failed items" for a red
  check that did fail items; the rating was only in the run's detail. A finished mail restore
  check now takes its state from its rating: red reads "Check failed: not restorable" (state
  `failed`), yellow "Check needs attention" (`partial`), green "Restorable"; the run carries
  `checkReadiness`. A check that could not complete still reads "Not completed, will be
  repeated".
- Mail archive: an announced Graph message that could not be fetched other than with 404 (a
  403 for an item the app may not read, a 5xx) stayed pending for good at the head of the
  queue. A pass in which no announced message could be fetched failed and skipped the
  catch-up, so a single such message could put the mailbox's capture into error with backoff,
  and 500 of them blocked every newer notification. Such a pass now succeeds and runs the
  catch-up; each pending message counts its failed attempts (migration 0085), those tried least
  come first, and after five failures the message is recorded as an open capture gap
  (`fetch_failed`) and left to the catch-up. The catch-up and the takeover no longer fail on
  such a message either: a 403 (or 400, 409, 422) on its MIME export failed the catch-up at
  that message on every pass, its delta position was never saved and newer mail of the folder
  was blocked; it is now counted like a failed export and given up as a gap (`fetch_failed`)
  after three attempts, and the run goes on.
- Mail archive: IMAP capture left out every folder whose name was a Drafts name (Drafts,
  Entwürfe, Brouillons, Borradores, Bozze, Concepten) wherever it sat, so the received mail a user
  filed under "Kunden/Bozze" or "Projekte/Acme/Drafts" never reached the archive, without a
  warning. Only the folder marked `\Drafts` is now left out; a server that marks none has a
  folder skipped by its name only at the top level or directly under INBOX. Drafts in any other
  folder are still skipped by their `\Draft` flag.
- Mail archive: a journal report Exchange sent again, because Restow's 250 was lost or came
  after Exchange's timeout, became a second item: search, export and archive restore showed the
  mail twice for every mailbox it belonged to. Each journal item now keeps the hash of its report
  as delivered, transport fields (Received, Return-Path, DKIM and ARC signatures) left out
  (migration 0086 `report_hash`, unique per tenant); the same report again is answered with 250
  before it is parsed and adds nothing, also when both deliveries arrive at once. Another report
  for the same mail (other recipients, another journal rule) stays an item of its own.
- Mail archive: the archive check with a content sample counted a storage outage as failed
  integrity. Every read error, a 503 or a timeout of the storage and a reader that could not
  be opened included, made the sampled messages content failures ("Check not passed"), and the
  audit entry `archive.chain.verified` recorded `ok: false` with their ids; a chunk really
  missing or damaged got the same label "Not readable from storage". Only evidence now fails
  the sample, each with its cause: missing, damaged or different from its checksum. A message
  storage did not deliver is not checked; the check then reads "Not checked, please run again"
  (`ok: null`) instead of failed, and the audit entry records the cause per failed item and the
  number not checked.
- Old images filled the disk: neither the updater nor the demo reset ever removed the images of
  earlier releases, the updater only refused an update when the space was short. A demo host
  that followed the releases had 25 GB of images (half of them unused) and 3.7 GB of build cache,
  its disk ran full and PostgreSQL stopped. Both now clean up after a successful update or reset
  (see Added). For updates by hand (`docker compose pull` and `up -d`, `install.sh`),
  docs/UPDATING.md gives the commands that remove old Restow images safely (only version tags
  older than the previous release, in the repositories of `RESTOW_IMAGE` and `RESTOW_WEB_IMAGE`
  from `.env`), and its duplicated heading "Disk space" is gone.
- Servers & clients › Jobs: the detail panel of a running Proxmox VE job showed only how many
  guests of its round were done, run and wait, with no live progress and no speed graph, unlike
  a mail, machine or file share job's panel. It now lists the guests the round backs up at this
  moment, each with its progress bar, what its node has read and its speed, and the small line
  of that speed over the last minutes (sampled as on the start page's "Running now"), and a
  boot test the job started, marked as one (it reports no progress, so it has no bar); the
  panel of a backup asked for by hand shows the same for its guest. The percent beside the
  job's state in the list moves with the running backups' progress instead of only when a guest
  finishes (a boot test is not part of the round), and a backup asked for by hand shows its own
  percent there. The live channel's Proxmox VE runs (and "Running now" of the start page) carry
  the job that started a run as `jobId`, and as `jobName` the job of the round for a guest that
  a job over all guests covers (it was empty there). The live channel now carries up to 500
  running Proxmox VE runs of a tenant instead of 51, so the panel of a busy tenant's job lists
  every guest of its round; the start page still lists 50 and says that more go on. The web app
  matches the runs of an older server by the job's name, and then only backups while the job's
  round runs guests: such a server cannot tell a backup asked for by hand from the round's.
- Servers & clients › Jobs: the schedule of a Proxmox VE job on chosen weekdays, monthly or with
  a cron expression read "every 0 h" in the list and in the detail panel, and a daily one showed
  its time unformatted. Both now use the words of every other schedule ("Monday to Friday at
  01:30", "Monthly on day 1 at 03:00", "Custom: …"), as on the Proxmox VE page; the time zone is
  shown for clock times only.
- The detail panel and the row of a copy job showed no progress while it copied: its runs are
  restores of what it copies and were not counted as the job's.
- Proxmox VE: a restore or a restore check that failed showed as succeeded (green), with the
  node's error only as a warning, and set the guest's "Last backup" to that moment though no
  backup ran. This happened for every failure the node reported (PVE refusing a bind mount
  point to the API token, a full target storage, a restore that ended with an error) and for a
  restore task the server closed because it expired. The server took the restore point a
  restore reads for one a backup had committed. Such a run now ends failed with the node's
  error, or cancelled when it was stopped, and "Last backup" moves only for backups.
- Proxmox VE: a restore, restore check or boot test whose result never came (restow-pve was
  restarted while it ran or waited, or the node was offline) showed as succeeded after 48
  hours, and until then it kept the guest's checks and the node's boot tests waiting. Such a
  run now ends failed ("The node never reported the result"), a boot test with the outcome
  "error", which rates nothing, and its task is closed with it. restow-pve from 0.5.0 reports
  in every heartbeat which tasks it holds: a restore, restore check or boot test it no longer
  holds fails within minutes instead of 48 hours, and a backup that waits in the node's queue
  behind a long one no longer expires after 12 hours while it still runs later (a failed
  backup, a false alert and a second backup the same night). A task the server closed this way
  is withdrawn from the node. A restore or boot test that never reached the node now expires as
  well.
- Proxmox VE: a restore or restore check that succeeded showed plain green, whatever it
  reported beside it. Nothing read what the node sent: mount points left out of a container
  (bind and device mount points are not in a backup), raw LXC options PVE skipped for the
  node's token, the restore task's warnings, host devices the copy shares with the original, a
  temporary guest the check could not remove, or a start that was asked for and did not
  happen (a check, which never starts its copy, and a restore without "Start after the restore"
  are never "not started"). Such a run is now
  amber with what it was ("Checked without 1 mount point", "Restored with warnings", "Temporary
  guest 105 could not be removed", "Restored, not started"), and the guest's page and panel
  list each line with what to do: the commands that put the mount points back as root and the
  warning that a bind mount put back shares the original's live data. Green is left for a
  restore that ran to `OK` with nothing to report; docs/PVE-PROTOCOL.md ("Task `restore`")
  lists each field restow-pve sends and what it does to the run. The restore dialog says that IP addresses
  stay the same and only the MAC addresses are new.
- Proxmox VE: every boot test of a container, and every container restore started in the PVE
  UI, opened a run "Restore" that nothing ended. For 48 hours the guest counted as busy, so its
  restore points were not checked; with boot tests after every backup that was always the case.
  Then the run turned green, also when the restore had failed. A boot test now reads under its
  own run and opens none. A restore started in the PVE UI gets one run however often PVE asks
  for the credential (never the run of a check or boot test of another restore point of the
  guest that waits on the node meanwhile), keeps the guest's checks out for two hours at most, and ends as PVE ended
  it once restow-pve from 0.5.0 reports it: green only for `OK`, amber for `WARNINGS: n`, failed
  otherwise. Without a report it fails, never green: ten minutes after it started when it never
  got its credential (it cannot have read anything), else after 48 hours.
- Proxmox VE: the monthly restore check of a job was planned for the first due guest whatever
  its node could do, and the guest counted as checked at once. On a node with restores switched
  off it ended red every month; on a node that was off it waited and expired; with one target
  storage for VMs and containers (often a VM-only NFS storage) every container's check failed
  and blamed a backup that was fine; the other guests of the job waited behind it. The worker
  now takes the guest that waits longest among those whose node allows restores and reported
  in the last ten minutes, with no restore or boot test waiting and no run going; a guest passed
  over is not counted as checked, and its page says why. A check restow-pve skips because of the
  target storage (missing, inactive, without the guest's content type, too small) reads "Not
  checked" in grey, neither red nor green, and is tried again after a day; skipped again for
  the same reason, after 2 and 4 days, then weekly, so a storage that stays missing does not
  add a run "Not checked" to the history every day.
- Proxmox VE: the list of VMs and containers showed a guest as green "Restore check passed" when
  its newest restore point had passed the read-back but failed its boot test, while Recovery
  readiness showed the same restore point red; the filter "OK" listed it too. The row now rates
  the restore point by both checks, as readiness does: "Boot test failed" (red) for a boot test
  that did not boot, "Boot test without proof" (amber) for one that started without an answer,
  and green only when neither stands against it.
- Proxmox VE: a boot test skipped for a reason that passes (a backup ran on the node, memory or
  space was short at that moment) or one the node could not carry out was not tried again: after
  every backup the restore point counted as tested, weekly the next try came a week later, and
  nobody was told. Such a test is now tried again after 30 minutes, then with a doubling wait (at
  most 6 hours, five attempts per restore point). A guest whose boot tests came to no result for
  longer than its schedule allows (two days after every backup, eight days weekly) raises the new
  event "No boot test result" (`boot_test.skipped`) once, with the last reason, as soon as its
  newest restore point is no longer being tried (a reason that stays, or five attempts used up)
  or the skips have gone on that long; a first skip whose retry is still due raises nothing.
  Rules and the bell can pick it like the other boot test events.
- Proxmox VE: a boot test whose temporary guest could not be removed left no trace in Restow.
  When the test failed on the way (isolating the guest or waiting for its restore went wrong),
  the server discarded the whole result, the VMID and "not removed" included, and the node's log
  with it; after a rated test the fact was stored but shown nowhere, so a green run could leave
  a VM taking memory and disk on the node. The server now reads the temporary guest from every
  result. Its run names it ("The temporary guest 9007 on local-zfs could not be removed"), is
  amber instead of green or grey, the restore point's boot test says it, and the guest gets the
  state "Boot test guest left over" with a notice on its page, until an inventory of the node no
  longer lists that VMID or a later boot test there removed it.
- Proxmox VE: a container backup that ran longer than 24 hours always failed. Its restic
  credential expired a day after it was issued, so after that every request of restic (and its
  progress reports) got 401, and the first backup of a large container over a slow link or with
  a bandwidth limit started again from the beginning every day. The credential now lives as
  long as its run: while the run is open and younger than 48 hours (when the worker closes it as
  stale). A run that ended or was stopped keeps the 24 hours to release its lock.
- Proxmox VE: the check of a container restore point passed although its restic snapshot was
  gone from the storage (a lifecycle rule, a cleanup by hand, a move that missed the file):
  `restic check` checks only the snapshots it finds, and restoring or browsing the point then
  failed with "no matching ID". The check now first makes sure the snapshot is in the
  repository's list and carries the tag of the restore point's run; a missing or foreign one
  fails the check. A list the network or the storage did not deliver this time postpones the
  check instead of failing it; a restic that cannot be started (missing, not executable) or a
  damaged repository fails it with restic's words.
- Proxmox VE: the restic repository of a container grew for good. Retention marked restore
  points pruned and then ran `restic forget` and `prune` once; when that failed (another run's
  lock, a file restore reading the repository, the storage, a restart) it was only logged and
  never tried again, and the snapshots of runs that never committed (a cancel at the end, a
  refused commit, vzdump failing after the archive step) were never forgotten at all. The worker
  now compares each container repository with its restore points after a prune and once a
  day, and forgets every snapshot no active restore point holds: those of pruned points (also
  ones pruned before this release), and after six hours those of runs that never committed and
  no longer run (never the snapshot of a run that commits while the comparison reads). A pass
  that does not get through is repeated an hour later (at once when a restore point was pruned
  meanwhile); forget and prune wait two minutes for another run's lock. Retention now also
  leaves a guest alone while a run of it is going.
- Proxmox VE: a storage whose clock lags the server's by more than 30 minutes (a NAS set to
  local time as UTC) made every live restic lock of a container repository look stale, and the
  worker removed it and pruned while the node's restic was restoring, testing or backing up. A
  lock of a container repository now counts as stale only when the time restic wrote into it is
  30 minutes old as well; a lock whose own time could not be read at that moment (a timeout of
  the storage, restic failing) is kept for the next pass and removed unread only once the
  storage received it more than a day ago; the warning about such a lock says which of the two
  happens to it. A disagreement of the two clocks is logged as a warning. Endpoint repositories keep the storage rule, where an agent could plant a lock dated
  in the future.
- Proxmox VE: guests in the pool `restow-restore` (a restored copy not yet accepted, a leftover
  temporary guest of a restore check or boot test) were taken by a job for "all guests": a
  restored copy was backed up as a second guest with the original's name, a boot test's guest
  got a backup planned that failed once it was gone, and both counted as unprotected or "in no
  job". Such a guest in no job is now left out of the job for all guests and every count, and
  the list shows it as "Restored, in restow-restore (move it out of the pool to protect it)". A
  guest put into a job by hand is still backed up.
- Proxmox VE: a guest that moved (HA, a migration) to a node of the cluster without restow-pve
  silently dropped out of backups and of every count: the node it left no longer listed it, so
  it read "No longer reported" and no job, unprotected count or overdue warning took it. With
  restow-pve from 0.5.0, which sends the cluster's whole guest list with its inventory, such a
  guest stays in the list with its node, reads "Node without restow-pve" (amber) and counts as
  unprotected; only a guest the cluster no longer has is absent. An older node keeps the
  previous behaviour.
- Proxmox VE: a restore, restore check or boot test could take the VMID of a guest deleted in
  PVE whose restore points Restow keeps (PVE hands out the lowest free VMID), and the next
  inventory turned the copy into that guest: its restore points, job and repository, a backup
  of the copy into the old guest's chain, and during a check the old guest briefly read present
  under the temporary name. Restores, checks and boot tests now give the node the VMIDs to
  leave alone (used by restow-pve from 0.5.0), a VMID typed into the restore dialog that
  belonged to such a guest needs a confirmation, and another guest that still turns up under
  such a VMID gets its own row while the old one stays absent with its restore points: another
  kind, a temporary or restored guest, a container with another hostname, a VM with another
  SMBIOS UUID and another name. A VM restored with "Unique" into its own VMID (a new SMBIOS
  UUID, the same name) is the same guest back and keeps its history and job.
- Proxmox VE: a backup stopped after it had committed its restore point, or whose vzdump failed
  afterwards (removing the fleecing image, for example), ended "Cancelled" or "Failed" next to a
  valid new restore point; a cancelled one did not move "Last backup", so the guest could turn
  overdue. Such a run now ends "Succeeded with warnings" with the node's message, its task done,
  and "Last backup" moves. A run without a restore point still ends cancelled or failed.
- Proxmox VE: browsing the files of a VM restore point could show an ext4 file system as it was
  before its last committed changes, or with blocks in the wrong places, while it said that the
  journal was replayed. The replay in memory took the revoke records of a last transaction that
  never committed (the usual state of a running guest's restore point) and so dropped a
  committed write of the same block; it read the tags of a journal with checksum v3 on a file
  system without the 64bit feature as 12 bytes instead of 16; and it skipped a block whose first
  bytes looked like the journal's magic number, keeping an older copy. It now replays as the
  kernel and e2fsck do, tested against journals written by debugfs.
- Proxmox VE: the server took no consistency from a VM backup, so a restore point whose
  fs-freeze failed or was skipped looked like a frozen one. It now records the `vmConsistency`
  restow-pve 0.5.0 sends with the commit (completed from the task log when the commit could not
  tell), shows it with each VM restore point on the guest page ("Freeze failed" and "Guest agent
  did not answer" amber, the others neutral, none green) and makes a failed freeze or thaw a
  warning of the run: "Succeeded with warnings" instead of plain green.
- Proxmox VE: the job settings `bandwidthKbps` and `verifyReadEvery` were taken by the API and
  stored, but never applied: backups uploaded without a limit and the full read stayed every
  30th backup, and nothing said so. A job that sets either is now refused with 422 and a text
  that names it ("not supported for Proxmox VE jobs yet"); a job saved with them before no
  longer shows them and can be edited as it is. The web app never offered either.
- Proxmox VE: the listing of restore points that restow-pve keeps for PVE's storage view stopped
  at the newest 10,000 of the cluster. In a large cluster (700 guests with the default retention
  hold about 11,900) the older restore points vanished from "Storage > restow > Backups" and from
  each guest's Backup tab, though they were active and restorable in Restow, and PVE asking for
  the size of one got "volume not found". The server now lists every restore point of one VMID
  on request and the cluster's in pages (docs/PVE-PROTOCOL.md); restow-pve from 0.5.0 uses both.
  An older node gets the newest 10,000 as before.
- Proxmox VE: whether a container's restore point could be restored was decided by what the
  guest is now, not by the restore point: after a container was converted, an old restore point
  of the privileged container was allowed (and its files with ids above 65535 and device nodes
  would not have restored), a newer unprivileged one was refused. The refusal blamed PVE, though
  the rule is Restow's own (it restores containers only as unprivileged), and the monthly restore
  check skipped such a container for good without a word. The restore point's own configuration
  decides now, for the restore, the restore check and the boot test; the text says that Restow
  restores containers only as unprivileged and why, and the guest's page says "Not checked:
  privileged container".
- Windows agent (preview), run details: a run that saved no snapshot (the shadow copy of C:\
  failed under the policy "stop the backup") still showed a consistency line such as "Partly
  without a shadow copy: C:\", which read as if data had been backed up that way. The line is
  left out for a run without a snapshot; its errors say why the shadow copy failed. A run read
  from a shadow copy with some volumes read live (an exFAT or removable disk beside C:\) showed
  only "Shadow copy (file consistent)"; it now names them: "Shadow copy (file consistent); read
  live: E:\".
- Servers and clients: a machine whose newest backup recorded no sample files (every Windows
  backup before agent 0.5.0) was never restore-checked, and nothing said so: it stayed
  "Unverified" for good, the worker only logged it, and "Check now" was accepted and ended
  without a result. The machine now shows "No restore check possible" in amber, the readiness
  overview says "No sample files recorded; restore check not possible for this backup", and a
  check asked for is refused with that reason (`endpoint-no-samples`). It is never green.
- Proxmox VE: after the first VM restore on a node (a restore into a new guest, a restore check or
  a VM boot test) the node counted as busy until it rebooted. The restore server's log stayed in
  `/run/restow-pve/restore`, and restow-pve took any file there for a running restore. Every
  later boot test on the node was skipped with "A backup or a restore runs on this node", and the
  self-update (the automatic one, **Update now** and `restow-pve update`) was refused with "a
  backup or restore is running; the update waits". The node now counts only live work: a restore
  server whose pid file names a running `restow-pve serve-restore` of that disk, and an open
  backup job (with a running provider, or while a vzdump task runs on the node); the job file of
  a backup whose provider was killed (OOM, a crash of the node) no longer holds back boot tests
  and the self-update for two days. The cleanup of a restore
  removes the log as well, and a restore server that fails to start, ends early or whose call is
  cancelled is stopped and its files removed, so it no longer serves for up to two days. A pid
  file is checked against `/proc/<pid>/cmdline` before restow-pve signals it, so a stale one
  never stops another process that has the pid since.
- Proxmox VE: one failed status call of the PVE API failed a running backup or restore. During a
  long vzdump or restore pveproxy restarts now and then (an upgrade of pve-manager, a renewed
  certificate); restow-pve then reported the task failed, the server closed the backup's run,
  and the backup vzdump went on with was refused at its commit after hours of upload. A restart
  of restow-pve itself (`systemctl restart restow-pve`, which `restow-pve config` asks for, the
  installer, a self-update) did the same with "context canceled". The wait now asks again for
  up to ten minutes while the PVE API does not answer (no connection, a timeout, 5xx including
  595 and 596) and ends at once only on an answer of PVE itself. A stop of the service reports
  nothing: the node keeps the running PVE task in `/var/lib/restow-pve/inflight.json`, waits for
  it again when the service starts and reports how it really ended. Every `qm` and `pct` call
  of a boot test has a deadline now (a hung storage blocked the node's only task worker, and
  every backup of the node waited behind it), and so has the boot as a whole.
- Proxmox VE: a restore task that PVE ended with `WARNINGS: n` counted as failed. PVE ends so a
  restore by the node's API token of a container with raw `lxc.*` lines (GPU or Coral
  passthrough, `/dev/net/tun` for Docker or Tailscale, a custom idmap): it skips those lines,
  which it restores only for root@pam, and creates the container completely. Every restore of
  such a container failed although the container was there, its restore checks failed and left
  their restored copy behind, and its boot tests were red with "restore_failed". A restore with
  warnings now succeeds with them (`result.warnings`, the warning lines of the task log) once the
  guest's configuration can be read; the skipped lines are listed (`skippedLxc`, to add as root),
  a restore check goes on to remove its guest, and a boot test goes on to the boot. Any other
  exit status but `OK` still fails; a failed restore of a container with a custom `lxc.idmap`
  says that the default map was used.
- Proxmox VE: a container restored as a new guest kept the original's MAC addresses and
  `onboot`. Only VMs were restored with `unique=1`. "Start after restore" brought up a copy with
  the production container's MAC (and, with a static configuration, its IP) beside the running
  original, and a copy without the start came up so at the next reboot of the node; the same held
  for the copies restore checks left behind. Container restores, checks and boot tests now ask
  PVE for new MAC addresses (`unique=1`) and `onboot=0`; the result says when the original
  started with its node (`onbootCleared`). IP addresses stay the same, which docs/PVE.md now
  says.
- Proxmox VE: restore tests left their restored guest behind, and boot tests could remove the
  wrong guest. A restore test removed its guest only on the happy path: not after a restore with
  warnings, an error or a failed wait, not when the copy was protected (PVE copies `protection`
  from the backup), and it said "deleted" even when the delete task failed. Nothing found these
  copies again; they kept the original's `onboot` and network and came up at the next reboot of
  the node. The delete also sent `purge` and `destroy-unreferenced-disks` in the body of a
  DELETE, where PVE does not read them. A boot test's marker, on the other hand, destroyed
  whatever guest had its VMID by then. Restore tests and boot tests now share one lifecycle: a
  marker per guest in `/var/lib/restow-pve/tempguests` written before the restore, tag and name
  (`restow-restorecheck-<vmid>`, `onboot 0`, `protection 0`) right after it, removal on every way
  out only with proof that the guest is ours (tag and name in `restow-restore`, the marker's
  running restore task, or the creation time the marker recorded), with a running restore task
  stopped first, the lock and the protection cleared, and the removal counted only when the
  guest is gone (`deleted: false` with `leftoverVmid` otherwise). Leftovers go when the service
  starts, also with boot tests or restores switched off. When PVE cannot be asked (the node
  boots and pveproxy is not up yet, pveproxy restarts), the marker stays and the service tries
  again between tasks until the guest is gone, instead of forgetting a guest it could not yet
  prove its own. A restore task of root@pam (a VM restored as root) is stopped as root with
  `pvesh`, which the node's token may not do, and nothing is destroyed while the restore may
  still run. A VMID that another restore got at the
  same moment is asked for again instead of failing, and a boot test whose restore PVE never ran
  ends with an error, never red. DELETE parameters go into the query string.
- Proxmox VE: a restore into a new guest of a container with a bind or device mount point still
  failed with "restoring 'mp0' to bind mount is only possible for root" (the known issue of
  0.4.10): only checks and boot tests named the mount points themselves. Every container
  restore now names rootfs and its volume mount points (same options, new volumes on the target
  storage) and leaves bind and device mount points out, whose data is not in the backup. The
  result lists them as configuration lines (`omittedMounts`) with the commands to put them back
  as root (`remountCommands`), and such a copy is never started by the restore. A volume
  without a size (`size=0T`, a ZFS or directory subvolume without a quota) broke the checks and
  boot tests of such containers; it is now restored as a subvolume where the target storage has
  them (zfspool, dir, btrfs), else with the size the restore point knows; with nothing to size it
  the restore fails before it starts and names the storage type (a boot test: an error, not
  red). A privileged container restored unprivileged says so (`madeUnprivileged`).
- Proxmox VE: VMs with PCI or USB passthrough (`hostpci0: 0000:01:00.0`, `usb0: host=1-2`), a
  device mapping (`hostpci0: mapping=gpu`), virtiofs, serial or parallel ports on host devices
  or raw `args` could not be restored by the node's API token: PVE's restore permission check
  lets only root@pam restore these (a mapping needs `Mapping.Use`, which the token does not
  hold). Every restore into a new guest, restore test and boot test of such a VM failed, and the
  boot tests were red although the backup was fine (the isolation that removes the devices came
  only after the restore). restow-pve now restores such a VM as root with `qmrestore ...
  --unique 1 --pool restow-restore` (never `--force`, never `--start`) and follows root's restore
  task like any other (wait, stop, removal, restart of the service). The result says so
  (`restoredAsRoot`); a copy restored with the original's host devices (`keptDevices`) is never
  started by the restore. A boot test removes the devices, and now also raw `args`, before the
  start. The node's role is not widened.
- Proxmox VE: "Start after restore" was never verified. PVE starts the guest of a restore with
  `start=1` in a task of its own, so the restore read succeeded although the start failed (a
  bridge or VLAN missing on another node, a busy passthrough device), and the start may need
  `VM.PowerMgmt`, which the node's role does not hold. restow-pve now always restores without
  start and, when asked, starts the copy as root afterwards and waits until it runs: the result
  says `started`, or `started: false` with `startError`, and the restore stays successful. A
  copy that may not run is not started, with the reason (`startSkipped`): mount points the
  restore left out, the original's host devices, or a static IP in the configuration while the
  original runs in the cluster, a container's `ip=` ("the original CT 113 runs with
  192.168.1.20; change the IP, then start it") or a VM's cloud-init `ipconfig0: ip=` (the copy's
  new MAC makes cloud-init configure the same address again). An address set inside the guest
  cannot be seen from the node.
- Proxmox VE: the boot test's isolation left keys in place that reach out of the guest, and
  trusted the isolated bridge blindly. A VM with raw QEMU `args` (`-netdev user`, `-device
  vfio-pci`, `-drive file=/dev/disk/by-id/...`) could boot with its own network or open the disk
  the running original uses; `ivshmem`, `audio0`, `rng0`, `hugepages`, `keephugepages` and the
  NUMA binding (`numa0: ...,hostnodes=1,policy=bind`) stayed, so a VM with 1 GiB pages beside its
  running original often failed to start and the restore point read red. The read-back looked
  at the NICs only. A VM whose `args` do more than tune the CPU, SMBIOS or the clock is now
  skipped (`custom_qemu_args`) before anything is restored, a restored disk on a host path skips
  the test (`host_disk`), the other keys are removed before the start, and the read-back fails
  (the guest is never started) when any removed key, a device or bind mount point or a raw
  `lxc.net`, `lxc.mount.entry` or `lxc.hook` line is still there. With `--boot-test-bridge` the
  bridge may have only ports of guests (`tap`, `veth`, `fwpr`); a network card, bond, VLAN or
  tunnel on it skips the test (`bridge_not_isolated`). A start that fails because the node
  cannot allocate the memory is skipped (`node_resources`), not red.
- Proxmox VE: the boot test's space check counted only the restore point's data, also on thick
  storage. On a `lvm` storage or a `zfspool` without "Thin provision" (zvols with a
  refreservation of their full size) a VM with a 500 GiB disk and 40 GiB of data passed the
  check, the restore then failed with "insufficient free space", and the boot test was red
  (`restore_failed`, the notification `boot_test.failed`), which blamed the restore point. The
  check now asks for the full size of the disks on thick storage (for a container its rootfs
  and volume mount points) and for the data on thin storage, reading `sparse` and
  `preallocation` from `/etc/pve/storage.cfg`; an unknown storage counts as thick. A restore
  that runs out of space anyway is skipped (`storage_space`), never red.
- Proxmox VE: the boot test's evidence was weaker than its colours said. A container was green
  as soon as `pct exec -- cat /proc/1/comm` answered, which `pct start` alone proves, also for a
  container whose systemd dropped to emergency mode; OCI and minimal containers without `cat`
  were never green. A VM in a BSOD loop or a kernel panic was yellow with "its QEMU guest agent
  did not answer (not installed?)", although its configuration had the agent enabled, and a VM
  paused by an I/O error of the boot test storage was yellow as well. On ZFS nodes the
  reclaimable ARC was not counted, so larger VMs were skipped for "not enough memory". Now a
  container's PID 1 is read from the host (`lxc-info`, `/proc`); with systemd the node asks
  `systemctl is-system-running`: `running` is green, `degraded` green only when the failed
  units are network units (the test takes the network away) and yellow with the failed units
  otherwise, emergency or rescue mode is red, still starting is yellow. Another init is yellow
  (`init_running_unverified`), no longer green. A VM's `qm status --verbose` makes
  `guest-panicked` and `internal-error` red and `io-error` skipped; the yellow text blames a
  missing agent only when the test switched it on, and otherwise says that the agent of the
  guest did not answer within the wait. The ARC above `zfs_arc_min` counts as available memory,
  and the skip text names it. The server and the web app know every reason the node sends
  (`system_running`, `agent_not_answering`, `guest_paused`, `system_degraded`,
  `system_starting`, `system_unknown`, `guest_internal_error`, `system_maintenance`,
  `storage_io_error` beside the older ones; a test checks the server's list against the
  node's), and each one that is not a proof has its own text in English and German: a red
  reason is red whatever outcome came with it, and a test skipped for `storage_io_error` is
  tried again like one skipped for space.
- Proxmox VE: the six-hourly self-update of restow-pve did not look at the service's own task.
  It reloaded pvedaemon, pveproxy, pvestatd and pvescheduler and restarted the service in the
  middle of a boot test (while the guest booted), a restore check, a container restore or a
  backup whose vzdump had not called the provider yet: the result was never sent, and the boot
  test's temporary guest waited for the next start. Only **Update now** checked for a running
  task. Both now install only while no task of the service runs or waits, no `vzdump` task runs
  and no backup or restore is open, and the service starts no task from that check until the
  restart. An offer that waited is tried again after 15 minutes instead of six hours.
- Proxmox VE: a container restore (also a restore check, a boot test and a restore from the PVE
  UI) unpacked the whole restore point into `/var/tmp/restow-pve` on the node's root file system
  without looking at its free space, and without `--sparse`. A 300 GB container on a default
  install filled `/`, where pmxcfs, the journal and vzdump keep their files, and failed after
  hours with a bare restic error. The restore did not wait for the repository lock the server
  holds while it checks or prunes, typical right after a backup, so a boot test after every
  backup was red (`restore_failed`). Two restores of one restore point shared one folder: the
  second deleted the tree the first one's PVE was copying, and either cleanup removed the
  other's. Now the node checks the folder before restic starts (the restore point's size and a
  tenth, 5% of the file system stay free) and refuses with the free space and
  `restow-pve config --restore-tmp`; restic runs with `--sparse` and `--retry-lock 15m` and says
  "the Restow server is checking or pruning this container's repository; try again in a few
  minutes" when the lock stays; every restore gets its own folder, which the shim names to the
  cleanup, and a folder whose PVE worker is gone is removed by the next restore. `restow-pve
  diagnose` shows the restore folder and its free space, and a running container restore holds
  back the self-update and boot tests.
- Proxmox VE: two restores of one VM restore point at the same time (a boot test or restore
  check beside a restore from the PVE UI, two GUI restores of one backup as clones) killed each
  other's restore servers. The server was keyed by the volume and the disk only: the second
  restore's init stopped the first one's server mid-copy, and either cleanup stopped every
  server of the volume, so `qemu-img convert` failed with an NBD error. A restore server now
  belongs to the PVE worker that restores, and a cleanup stops only its own worker's servers;
  an init stops another worker's server only when that worker is gone. The restore server also
  stopped after 48 hours whatever it was doing and fetched one batch of blocks at a time, so
  disks of many terabytes could not be restored: it now stops after an hour without a request
  (30 days at most), keeps two batches in flight, and the init waits up to ten minutes for a
  server that is still loading the hash list of a large disk.
- Proxmox VE: a restart of the Restow server (an update applies its migrations for a minute or
  two) or one bad block read failed a running VM restore or VM boot test. The restore server's
  block reads had five attempts, about 30 seconds, where the calls of a backup wait five
  minutes, and the first failed read stayed with the restore server for good: every later read
  of every block failed, `qemu-img convert` stopped, and PVE removed the half-written disks of a
  restore that had copied for hours (a boot test was red). The block reads, the lookup of the
  restore point and a container's restic credential now ride out a server restart like a
  backup's calls, and a failed read fails only the reads waiting for it: the blocks are fetched
  again (three attempts), and a fetch that keeps failing still ends the restore with its error.
- Proxmox VE: after an upload failed for good (a run closed or cancelled on the server, a quota,
  the end of the outage window), the VM backup went on reading, hashing and copying every
  remaining block of the disk, possibly for hours on a disk of several TB, and only then
  reported the error. All that time vzdump held the backup access open and no block was trimmed
  any more, so every guest write went into the fleecing image, which can fill the thin pool it
  shares with the guests' disks. The read loop now stops at the first failed upload, and the
  backup ends at once with the upload's error.
- Proxmox VE: every backup of an unprivileged container with an ext4 volume mount point ended
  "Last backup incomplete" ("Succeeded with gaps", "could not read .../srv/data/lost+found") when
  vzdump backed it up in suspend or stop mode, its fallback on storage without snapshots (dir,
  NFS, CIFS, thick LVM). In those modes PVE copies or mounts every mount point below the backup
  folder and names only `.`, so only the root file system's `lost+found` was left out. The node
  now takes the mount points with `backup=1` from the container's configuration and leaves out
  each one's `lost+found` in every mode; bind and device mount points are not in the backup.
- Proxmox VE: a container backed up in suspend or stop mode was read and hashed completely on
  every run, hours for a large container, and every file counted as new or changed, which made
  the change rate (the ransomware signal) meaningless for it. PVE hands over its copy in a folder
  that is new on every run (`/var/tmp/vzdumptmp<pid>_<vmid>`), and restic chooses its parent
  snapshot by host and path, so it never found one. The node now backs such a copy up through
  the same folder every time, `/run/restow-pve/ctroot-<vmid>`, mounted in a mount namespace only
  restic sees, and compares the copy's files by size and modification time; the restore point
  records that folder, and older restore points restore as before. Where the mount namespace is
  not possible the task log says so and the backup reads everything, as before.
- Proxmox VE: every container backup started with an empty restic cache in `/run/restow-pve`,
  a tmpfs of a tenth of the node's RAM, and downloaded the repository's index and the parent's
  trees again, which for a container with millions of files could fill `/run` during the backup.
  The cache now stays between backups in `/var/cache/restow-pve/ct-<vmid>`, owned by the uid the
  backup runs as (handed to the new uid after a change of the ID map), and goes when the
  container is no longer on the node; with less than 1 GB free there restic runs without a cache.
- Proxmox VE: a container backup or restore that was stopped (cancelled in Restow, a stopped
  vzdump or restore task) killed restic with SIGKILL, which left its lock in the container's
  repository: the server's check and retention of it waited until the lock was stale, 30
  minutes. restic is now asked to stop with SIGINT and removes its lock; it is killed only
  after 15 seconds. restic's error output is also read while it runs, in bounded memory: after
  a change of the ID map, with millions of unreadable files, the provider kept every error line
  and could use gigabytes on the node; it now counts them and keeps the first 20, and a line
  longer than 1 MiB no longer stops the reading.
- Proxmox VE: stopping in Restow a container backup that a PVE backup job started did not stop
  it, and the node logged "no backup of it runs on this node" while restic went on reading. The
  provider of an unprivileged container runs as the mapped container root and could not write
  its pid file into the root-only `/run/restow-pve/providers`, a vzdump task of several guests
  has no guest id to match, and stopping the task of a PVE job (root@pam) needs `Sys.Modify`,
  which the node's token does not hold. The provider now records itself in its run folder,
  which root prepares for it, and the node stops it there; the record counts only for a
  container provider that holds that guest's backup open, so another container's provider is
  never stopped. The node stops only vzdump tasks of its own, and when it finds no provider the
  log says that the backup ends at its next upload, which the server refuses.
- Proxmox VE: a restore or restore check that the server withdrew (cancelled in Restow, or
  closed by the server) ran on to its end on the node, which logged "it will not start" or "its
  PVE task is stopped when the node takes it up again" although nothing stopped it: only backups
  had their PVE task recorded. A check still restored, tested and removed its guest. restow-pve
  now stops the restore task of a running restore or check, also of one it waits for again after
  a restart, as its token or, for a VM restored as root, as root; one cancelled before PVE was
  asked never starts. The task ends failed with "cancelled in Restow", and a check still removes
  its guest.
- Proxmox VE: a backup of a guest that had just migrated to another node (live migration, HA,
  maintenance mode, between two inventories) failed with "PVE API answered 400 ... unable to
  parse worker upid". vzdump answers `OK` and starts nothing for a guest that is not on its
  node, and restow-pve waited for a task called "OK". A call that should start a PVE task (a
  backup, a restore) and answers anything but a UPID now fails at once. For a backup the node
  looks the guest up in the cluster and says "guest 101 now runs on node pve2; Restow backs it
  up there after the next inventory" (and sends its inventory at once), "guest 101 was not found
  in the cluster", or, when the cluster cannot be read, that the guest is probably no longer on
  the node; it never stops a task that does not exist, and a full read asked for with the
  backup is not left over for the next one.
- Proxmox VE: a Restow backup that started while a Proxmox VE backup job ran on the same node
  waited up to three hours for vzdump's lock of the node (`lockwait`) without a word, and then
  failed with `vzdump ended with "can't acquire lock '/var/run/vzdump.lock' - got timeout"`. The
  node now reads the task's log while it waits; the service's log says "waiting for another
  backup on node pve1 (a Proxmox VE backup job holds vzdump's lock)", and the run's log says from
  when the backup waited. A lock timeout fails with "another Proxmox VE backup job held the
  backup lock of node pve1 for all of vzdump's lock wait ...; move the schedule of the Restow job
  or of the PVE backup job". PVE's own lock wait stays as configured.
- Proxmox VE: a VM restore point did not say whether PVE froze the guest's file systems. With
  the guest agent configured but not running, or a freeze that failed (a Windows VSS writer
  error, a timeout), vzdump went on crash-consistent and the restore point looked like a frozen
  one; the failed freeze's ERROR line was not among the task's warnings. The node now reads
  vzdump's log of the backup and records with the restore point whether it was frozen, taken
  from a stopped guest, without an answering agent, crash-consistent (no agent enabled or the
  freeze switched off), with a failed freeze, or unknown (`vmConsistency`, with a line for the
  restore point where it is not frozen). A failed freeze, a failed thaw and a freeze without a
  logged thaw are warnings in the task log.
- Proxmox VE: a PVE backup job onto the Restow storage with retention settings (the Retention
  tab, `prune-backups`) failed every guest after Restow had committed its restore point: the
  storage plugin died when vzdump pruned, so the PVE task ended with an error and the job mail
  said failed while Restow showed the backup green. PVE's prune is now a no-op that removes
  nothing and logs "restow: retention is managed in Restow; PVE's retention settings are
  ignored", as the notes update does; `pvesm prune-backups` on the Restow storage lists nothing.
  Retention stays Restow's.
- Proxmox VE: every backup Restow started sent a Proxmox VE notification. From PVE 8.1 on,
  vzdump without `mailto` notifies after every backup, also a successful one, and the default
  matcher mails it to root@pam: an hourly job for 30 guests meant about 720 mails a day, and
  admins who muted them lost PVE's real alerts as well. restow-pve now starts vzdump on PVE 8.1
  and newer with `notification-mode=legacy-sendmail` and no `mailto`, so PVE sends nothing for
  it; Restow reports the outcome itself. A PVE that refused the parameter would get the backup
  started again without it, never a failed backup. Backups started in PVE notify as before.
- Proxmox VE: the guest's disk list showed a container's bind or device mount point with
  `backup=1` (`mp0: /srv/media,mp=/media,backup=1`) as backed up. PVE never backs those up,
  whatever the flag says, so /media looked protected although none of it is in any restore
  point. The node now reads the mount point's options one by one (`backup=1`, `yes`, `true` or
  `on`; a path such as `mp=/backup=1` no longer counts) and reports a bind or device mount point
  as not backed up, with the reason "not part of the backup", as the server's file view of a
  restore point does.
- Proxmox VE: the temporary guests of boot tests and restore checks (`restow-boottest-<vmid>`,
  `restow-restorecheck-<vmid>` in the pool `restow-restore`) were reported in the node's
  inventory as ordinary guests. They counted as unprotected or "in no job", a job for all guests
  could plan a backup of one that failed once the guest was gone, and as they take the lowest
  free VMID they could take over the guest row (name, kind, restore points, job) of a deleted
  guest with that VMID. The node now leaves them out: guests tagged and named so, and guests in
  `restow-restore` with that tag, that name or a marker of the node (a restore still running).
  A real restore in `restow-restore` is still reported.
- Proxmox VE: docs/PVE.md said that container restore points are plain restic repositories, as
  if a container could be recovered without Restow with restic alone. It could not as written:
  the snapshot holds no `pct` configuration (the configuration is kept by the Restow server),
  and files restored with restic belong to the ids as the container sees them, so copied into
  a new unprivileged container they are owned by the host's root and read as nobody:nogroup.
  The section "Without Restow" now says where the configuration is, that `restow-restore
  endpoint-password` does not open a container's password in this release, and how to recover
  a container: `restic restore` as root, then `tar --numeric-owner -cpf - . | pct restore
  <vmid> - --unprivileged 1 --rootfs <storage>:<GiB>`, which lets PVE map the ids, with notes for
  privileged containers and a custom `lxc.idmap`. docs/PROXMOX.md no longer plans the
  configuration as a file in the snapshot.
- Windows agent (preview): a backup recorded no sample files for restore tests and no entropy for
  the ransomware signals. The agent looked for `/C/Users/a.txt` from the snapshot at
  `\C\Users\a.txt` instead of `C:\Users\a.txt`, found none of the files and wrote "No sample
  files could be recorded", so a Windows machine never got a restore test.
- Windows agent (preview): a backup path on a drive that is locked by BitLocker, offline or not
  ready, or that the agent may not read, was logged as "does not exist" and the run stayed
  green while the drive was never backed up. Only a path that really does not exist is skipped
  that way now; any other error is the run error `source_unreadable` with the system's text,
  and the run ends partial (failed when no path is left). The run details word it and
  `source_is_mount_point` in both languages, and the run's explanation names the folder and
  what to do (unlock the drive, give the volume a drive letter) before a single unreadable file.
- Windows agent (preview): a junction (`mklink /J`) or a folder a volume is mounted at,
  configured as a backup path, was backed up as a bare link without its files, and the run was
  green. The agent now backs up the junction's target and the mounted volume by its drive
  letter, and says so in the log; a volume without a drive letter is the run error
  `source_is_mount_point` (the run ends partial). A backup in which restic read no file at all
  from such a linked folder that holds files ends partial as well; a plain folder whose files
  the job's exclusions leave out is no error.
- Windows agent (preview): a backup that read no volume from a shadow copy reported the
  consistency "Shadow copy (file consistent)", for example a job with only an exFAT disk or a
  volume whose snapshot provider does not support it. Such a backup is now "Without a shadow
  copy: E:\" with the volumes read live; "used" needs at least one volume that really came from
  a shadow copy and lists the others it read live. A volume VSS cannot do by design (exFAT,
  FAT32, a removable drive) is no failure, also when it is all the backup has: the run stays
  succeeded, as it does for such a disk next to a snapshotted C:\.
- Windows agent (preview): a short network or server failure while restic opened the
  repository (exit code 1 before any progress) was put down to the shadow copy. The agent backed
  up again without it, so a backup with a shadow copy became a live one, and the run was
  explained as "File system snapshots cannot be used on the machine"; when the second attempt
  failed too, the error said the backup ran without a shadow copy although none was made. Only
  restic's own messages of the Volume Shadow Copy setup lead to the backup without it now
  ("restic could not initialise the Volume Shadow Copy service: ..."), and only a backup that
  was made reports that; any other early failure is an ordinary failure whose retry uses the
  shadow copy again.
- Windows agent (preview): removing the agent with `restow-agent.exe uninstall` or a server
  uninstall task marked `restow-agent.exe` (and `restic.exe` when it was in use) for deletion at
  the next restart of Windows under their fixed names. An agent installed again before that
  restart was then deleted by it, and the service did not start any more. Such a file is now
  renamed to `<name>.old-<random>` first, and only that name is deleted at the restart.
- Windows agent (preview): on a computer where an administrator owns what it creates (UAC
  switched off, the built-in Administrator account, the policy "Default owner for objects
  created by members of the Administrators group: Object creator"), the installer refused its
  own folder: "C:\Program Files\Restow is owned by S-1-5-21-..., someone else may have
  prepared it". The same held for `service install`, for hook scripts after
  `restow-agent hooks scripts`, and for the service after `restow-agent update` run by an
  administrator, which then did nothing and the machine showed as offline. The installer and
  the agent now make Administrators the owner of every folder and file they create, keeping
  the inherited permissions. Hook scripts you copy into `hooks.d` yourself belong to you on
  such a computer; `icacls <file> /setowner *S-1-5-32-544` makes them usable.
- Windows agent (preview): the documented alternative to `iex`, downloading `windows.ps1` and
  running it with `powershell -File`, failed on Windows PowerShell 5.1 without strong
  cryptography (Windows Server 2016, older Windows 10) against an instance that speaks TLS 1.2
  only, and so did the restart of a 32-bit host in 64-bit PowerShell: only the `iex` command
  line enabled TLS 1.2, in the caller's own session. The installer enables TLS 1.2 itself now,
  and a download that fails while setting up TLS says that TLS 1.2 is needed instead of
  asking to check the network.
- Windows agent (preview): a PowerShell hook that ran a program which writes warnings or its
  progress to stderr, such as `mysqldump` ("Using a password on the command line"), `git` or
  `pg_dump --verbose`, failed with exit code 1 under Windows PowerShell 5.1 although the program
  succeeded, and a pre hook then stopped the backup. The hook wrapper no longer sets
  `$ErrorActionPreference = 'Stop'`, which turned the first stderr line into a terminating error;
  a failing cmdlet still stops the hook with exit code 1 and its error text in the run log, and
  a program's own exit code decides for the program.
- Windows agent (preview): when the Volume Shadow Copy service was disabled, or Windows denied
  the agent access to it, every backup reported a "snapshot_failed" for each volume, which reads
  as a passing problem (a busy VSS writer, another backup taking a shadow copy); under the policy
  "stop the backup" every run then failed with that wording, and the service was never named.
  restic only notices this at the first volume and still ends with exit code 0. The agent now
  recognises the texts that concern the whole machine (service disabled, not installed or not
  starting, a wrong restic architecture or an unknown provider; access denied only when every
  volume of the backup got it) and reports one "snapshot_unavailable" with the cause, under
  both policies, and its run log points to the service "Volume Shadow Copy" in services.msc. A
  volume whose shadow copy failed while another one got its shadow copy stays a
  "snapshot_failed" of that volume, with the consistency "partly without a shadow copy" and the
  volume listed.
- Agent: `restow-agent enroll` used up the one-time token before it created the agent's folders
  and stored the credentials. A state folder that someone else had prepared (refused on
  Windows), a full disk or an unusable DPAPI then ended with "The token is used up" and an
  endpoint on the server that no machine could use; every retry left another one. The agent now
  creates its folders, protects a test secret and writes it next to the state file before it
  contacts the server, and stops with "The token was not used" when that fails; an existing
  enrollment stays untouched until the new one is stored. Should storing fail afterwards all the
  same, the message names the new endpoint to delete in the UI.
- Windows agent (preview): a service that started before the machine was enrolled (an expired
  token, then a restart of Windows) wrote `agent.log` before it protected its folders, so
  `C:\ProgramData\Restow\logs` got the permissions of `C:\ProgramData`: every user could read
  the log and create `C:\ProgramData\Restow\state` themselves, which the next enrollment then
  refused. `restow-agent service install` and the service now create `C:\ProgramData\Restow`
  with `state`, `data` and `logs` protected before anything is written, `agent.log` and its
  rotated copies are reset to SYSTEM and Administrators whenever they are opened, and an empty
  folder that a user created there is replaced (one with files is still refused, with the advice
  to delete it).
- Windows agent (preview): the installer run from a 32-bit host (Intune, many RMM tools), which
  starts itself again in 64-bit PowerShell, could stop in the middle of the installation, for
  example after the enrollment and before the service was started, when the 64-bit run printed
  a warning on stderr; Windows PowerShell 5.1 turned that line into an error of the 32-bit run.
  Only the exit code of the 64-bit run counts now, and the options no longer stay behind in the
  session's environment. A token file that the 32-bit program wrote to
  `C:\Windows\System32\config\systemprofile` (where Windows puts it into `SysWOW64`) was reported
  as missing after the service had been installed; the installer now hands the 64-bit run the
  path it is really at, and a missing token file stops it before anything is installed, naming
  the copy in `SysWOW64` if there is one.
- Agent installers: every failed enrollment ended with "Create a new token in the Restow UI (the
  old one may have expired or been used)", also when the agent never reached the instance, for
  example on a Windows computer whose proxy comes from Internet Options or a PAC file: the
  installer's downloads used it, the agent does not read it. `restow-agent enroll` now ends with
  exit code 4 only when the instance itself refused the token (HTTP 401 with its problem type),
  5 when it could not be reached or a proxy asked for a login (HTTP 407), and 1 with a note on
  the address, reverse proxy and firewall for any other answer (a 404 of a wrong URL, a 403 of
  a web application firewall); the installers ask for a new token only on 4. On 5 they point to
  the network and the proxy, and the Windows installer names the proxy Windows uses for the
  instance (`-Proxy <proxy>`, never taken over unasked).
- Agent installers: on a machine that was already enrolled, a failing `restow-agent hooks` (for
  `-Hooks`/`--hooks`) was reported as done on Windows, and an existing state file counted as an
  enrollment even when the agent could no longer read it; the installer then said "installed
  and enrolled" while the service waited for an enrollment. The installers now stop with the
  agent's error, decide "enrolled" with `restow-agent status --json`, and for an enrollment that
  cannot be read name the reason, ask for a new token and enroll again (`enroll --force`).
  `restow-agent hooks scripts` also fails now when `hooks.d` exists as a file instead of a folder.
- Windows agent (preview): when the agent stopped with an error, the service ended with the
  Windows exit code 1, and the event log and the services console said "Incorrect function",
  which pointed administrators to the wrong cause. The service now ends with its own
  service-specific code: 536870913 (0x20000001) for an error, whose reason is in `agent.log`,
  and 536870914 (0x20000002) for a usage or configuration error; codes from this range have no
  Windows text, so the event shows the number, which docs/WINDOWS-AGENT.md (section 9.2)
  explains. The restart after an update keeps the code 3.
- Windows agent (preview): an uninstall while a backup or a post hook was still ending went on
  after the service had not stopped within 90 seconds. It deleted the enrollment and the data
  while the agent still ran, and the installer's `-Uninstall` then failed with a PowerShell
  error on the running `restow-agent.exe`, leaving the computer half removed. A service that
  does not stop now removes nothing ("the Restow agent is still running ...; nothing was
  removed"); the installer waits for the agent's process to end, tries once more, retries a
  file that is still in use for a moment, and otherwise stops with a clear message to run the
  uninstall again later. Without a usable agent binary it stops the service with a time limit
  instead of waiting without an end.
- Windows agent (preview): a volume mounted in a folder below a backup path (for example an
  exFAT disk at `C:\Data\Archive`) that the shadow copy cannot cover was read from the live file
  system without a word, and the run reported "Shadow copy (file consistent)" for its files too.
  The agent now looks at the folders volumes are mounted at below each backup path, tells restic
  to read a removable, FAT32 or exFAT one live and names it among the volumes read live. When
  restic made such a folder's shadow copy but cannot use it ("VSS error:
  GetSnapshotProperties() for mount point ..."), the run ends partial with `snapshot_failed` for
  that folder instead of green with a file error beside it.
- Windows agent (preview): under the policy "stop the backup" for a failed shadow copy, a restic
  that had already saved its snapshot when the agent stopped it (a small backup set) left that
  snapshot, with files read from the live file system, in the repository without the failed run
  naming it; the server then flagged it as "Not reported by any backup" and retention never
  removed it. The same held for a snapshot saved just before an interruption or the time limit.
  The failed run now reports the snapshot with its figures, its error says that the snapshot
  stays in the repository but is no backup the policy accepts, and the run details say so beside
  the snapshot of a failed run and of a run cancelled in Restow.
- Windows agent (preview): the installer stopped only when Smart App Control was on, and
  installed without a word when it was in evaluation mode, which a freshly installed Windows 11
  starts in. Windows may switch Smart App Control on later by itself; it then blocks the unsigned
  `restow-agent.exe`, `restic.exe` and every agent update, the service no longer starts, and the
  Restow UI only shows the computer as offline. The installer now warns clearly at its start and
  at its end in evaluation mode, and both its texts say how to switch Smart App Control off and
  that this is for good (only a reset or a new installation of Windows switches it on again).
- Proxmox VE: restore checks of VMs and containers stayed "Check queued" for good, with no
  explanation, when the containers' repositories were on a write-once share (an NFS share that
  takes new files but refuses to delete or overwrite them). Before a check the worker removed
  stale lock files and then ran `restic unlock`; the share refused the deletion, the server's
  restic listener answered restic with HTTP 500, and restic tried each lock file again for up to
  a quarter of an hour. That `restic unlock` had no time limit and held the worker's whole PVE
  pass: no further check, no retention, no restore test or boot test was planned, and no new
  backups either, with nothing in the log but a misleading "the locks of a container repository
  could not be listed". Now:
  - A deletion the storage refuses for good (EPERM, EACCES, EROFS) reaches restic as 403, which
    it takes as final, on the server's own listener and on the agents' restic routes.
  - When stale lock files cannot be removed, the log says so ("cannot be removed: the storage
    refuses deletes (write-once storage)"), `restic unlock` is not run, and retention leaves
    `restic forget` and `prune` out for that container instead of failing on every pass. Once a
    test of the repository found it write-once, retention is not applied there at all and the
    pages say so (see Added, "Write-once (WORM) storage").
  - The restore check of a container runs `restic check --no-lock`: nothing else writes
    meanwhile (the server's own repository lock, and no run of the guest going), so it never
    waits for a lock, and on a write-once share it can run at all and leaves no lock behind
    that would block the next backup.
  - Every restic run of the PVE pass has a time limit (unlock 2 minutes, the snapshot list and
    reading a lock's own time 10, check 60 minutes, forget 15, prune 60; `restic unlock` of
    machines and file shares 2 minutes as well). A
    check that runs out of time is tried again later and after two hours reads "could not
    check", never "failed".
  - Each step of the pass runs on its own, so one that fails no longer skips the others, and
    the checks run last, after the planning; a restore test or boot test is not planned for a
    guest whose check is due and can run (it would keep the guest busy until the test is over),
    it follows on the next pass. One restore point whose check cannot start (its
    repository password, the storage) is postponed with the new reason "the check could not
    start" instead of failing the pass on every run and holding up the queue behind it. No new
    check starts after 20 minutes in one pass, and whether a guest is busy is asked again right
    before its check. A pass that runs longer than ten minutes says so in the log while it
    runs, with its step; every pass logs its duration.
- Proxmox VE: restore and boot test runs that nothing would close any more kept their guest
  "busy", so its checks waited up to 48 hours: the extra restore run the server opened when a
  container boot test restored through the storage, restores without a task that never got
  their restic credential, and restore checks or boot tests whose task was over. The worker now
  ends such a run the way it ends every run whose result never came (failed with "The node never
  reported the end of this run", cancelled when it was stopped in the UI, a boot test with the
  outcome "error"; never succeeded) once its task is over, once a restore without a task turns
  out never to have got its credential, or once the boot test whose restore it was has ended. A
  restore with a credential is not ended early: its credential lives as long as its run, so it
  may still be reading. Runs left open by earlier versions end on the first pass after the
  update.
- Recovery readiness: a restore check of a VM or container that has been due for more than 30
  minutes without running reads "Check overdue" instead of "Check queued", with the reason when
  one is known (a run of the guest still recorded as running without a sign of life for two
  hours, and since when), and the summary no longer says such checks wait "for the next pass".
  A check that waits behind a run that is going (a long backup, a boot test) stays "Check
  queued" and names that run on hover.

### Security

- Repository pruning waits while a recovery runs; redeeming a code, trying a dead code and
  rebinding a machine alert the tenant admins. Retention and the removal of a machine's backups
  check for a running recovery session before and after they take the repository's lock, and a
  session is released only under the shared lock, so neither order prunes beneath a restore; a
  session that waits for its release holds nothing. Removing a machine (or scheduling the deletion
  of its backups) is refused while a recovery session reads it, and its unredeemed codes are
  revoked; the deletion that starts seven days later waits for a running session as well. The new alerts
  `endpoint.recovery.started`, `endpoint.recovery_code.rejected`, `endpoint.rebound` and
  `endpoint.recovery.failed` are errors of the group "Recoverability" and go to the bell and to
  every rule that lists them. Recovery codes, rebind tokens and the 64-digit hex values of a
  session are removed from every stored log and failure text.
- The download of the recovery ISO takes over a stale lock of its store atomically: the old lock is
  renamed aside and dropped only when it is still the stale one, so two passes that both find it
  stale never both write the partial file, and a pass checks that the lock is still its own before
  every write and stops without writing once it is not.
- `pnpm audit` (CI and release smoke) leaves out GHSA-fc5q-39xc-vjpf (picomatch, regular
  expression denial of service with crafted glob patterns), for which no fixed version exists.
  picomatch reaches the dependency tree only through the test runner; no Restow code and no
  production package calls it, and the production images no longer contain it (the build stops if
  it is left). The CI fails as soon as a fix is published (docs/CI.md "Audit exceptions").

### Upgrade Notes

Thirty-two database migrations (0073 to 0104) run on start: 0073 creates the new table `storage_samples` and 0074
the new table `directory_memberships`; neither rewrites anything. 0075 serves the restore
explorer's "From the archive": an index on `archive_items` (tenant, mailbox, capture time), the
index on `archive_item_mailboxes` (tenant, mailbox) replaced by one that adds the time of the
assignment, a partial index on the Message-IDs of `manifest_versions` (mail only), and the new
column `tenants.journal_address_issued_at`, empty for every tenant. Building the indexes reads the
archive's rows, its assignments and the backup index's mail rows once, and new captures and
backups wait for it meanwhile; nothing is rewritten. A journal address issued before 0.5.0 no
longer brings the menu entry "Archive" on its own: up to 0.4.12 the tenant page and the Archive
page issued it when they were first opened, also where journaling was never set up. Such a
tenant gets the entry once a journal report arrives, a mail job archives, or an administrator
opens the journal setup on the Archive page (it stays reachable by its address) or issues a new
address there; the address itself keeps working. 0076 adds three nullable columns to `pve_guests`
(`repository_reconciled_at`, `smbios_uuid`, `retired_at`) without a rewrite and rebuilds the
unique index on cluster and VMID once, now for guests that are not retired; every container's
repository is compared with its restore points once after the update. 0077 adds nullable
columns to `pve_runs`, `file_share_runs`, `pve_guests` and `pve_snapshots` and creates the table
`storage_repository_repairs` without rewriting a table; after the update, scan the repositories
of every tenant that ever changed its primary (see Fixed). 0078 adds the nullable columns
`pve_guests.repository_prefix`, `file_shares.repository_prefix` and
`settings.default_storage_write_once`, empty for every row, without a rewrite. A repository counts
as write-once only once a test of this version found it so: after the update, run "Test" on every
repository (and on the installation default) that lies on a WORM share, so that retention stops
trying to delete there and a reset begins its new chain under a fresh prefix at once. 0079
creates the new table `job_cursor_entries` (a restore job's record of what it restored) and a
trigger on `jobs` that empties it for a job that ends; nothing is rewritten. 0080 to 0088 serve
the mail archive: 0080 adds the nullable column `archive_capture_streams.backfill_cursor`; 0081
creates the type `archive_capture_gap_kind` and the table `archive_capture_gaps`, 0083 the table
`archive_chain_tombstones` and 0084 the table `archive_record_deletions`, all new and empty; 0082
adds a partial index on `archive_items` (tenant, end of retention, id) for the items with an end
of retention, and 0086 the nullable column `archive_items.report_hash` with a unique partial index
on it; 0085 adds the columns `attempts` (0 for the existing rows), `last_error` and
`last_attempt_at` to `archive_capture_pending`; 0087 adds the value `backfill_folder` to
`archive_capture_gap_kind`, and 0088 the column `archive_capture_gaps.last_attempt_at`, taken from
`last_seen_at` for gaps already recorded. Building the two indexes reads the rows of
`archive_items` once, and new captures wait for it meanwhile; no table is rewritten. 0089 creates
the new tables `installation_restore_mode` (installation-level) and `storage_progress`,
`storage_progress_checks`, `restore_mode_refusals` and `key_mirror_findings` (under Row Level
Security like every tenant table); it changes no existing table and writes no row (a tenant
without a row in `storage_progress` counts as 0). 0090 creates the new tables
`cluster_join_tokens` and `cluster_nodes` (installation-level, no Row Level Security) and widens
the check on `installation_restore_mode.source` by `setup`; both are new and empty. 0091 serves
the notifications and branding of 0.5.0 (see below). 0092 creates the new tables
`endpoint_sql_databases` and `endpoint_sql_backups` (Row Level Security) for SQL Server backups of
Windows machines and adds values to the enums of endpoint run, task and report kinds; both tables
are new and empty. 0093 creates the new table `repository_copies` (Row Level Security), which is
empty until the first copy pass, and 0094 adds the defaulted column `settings.modules`; neither
rewrites a table. 0095 to 0098 are those of the size and space guard (see Added). 0099 creates
the table `restic_snapshot_origins` (Row Level Security), empty until the first copy of a restic
repository. 0100 creates the table `endpoint_layouts` and adds the empty column
`endpoint_runs.layout_id`; 0101 adds the value `baremetal_check` to the report kinds of machines;
0102 creates the tables `endpoint_recoveries` and `endpoint_recovery_log`, adds the empty columns
`endpoint_id`, `purpose` and `unrevoke` (false) to `endpoint_enrollment_tokens` and
`endpoint_runs.activity_baseline` (false); 0103 adds `endpoint_recoveries.log_in_key_block`
(false); 0104 adds the values `boot_probe` (report kinds) and `probe` (recovery kinds) and the
empty column `settings.recovery_lab`. None of them rewrites a table. The recovery lab is not
started by an update: turn it on with `install.sh --with-recovery-lab` on a new installation, or
on an existing one with `RESTOW_LAB_TOKEN` (at least 32 characters), `RESTOW_LAB_IMAGE` and
`RESTOW_LAB_KVM_GID` in `.env` and `docker compose --profile recovery-lab up -d`; from then on
the opt-in updater moves the lab's image with every update (docs/UPDATING.md, "The recovery
lab"). The first directory sync after the
update reads the owners and members of every Microsoft 365 group once (three Graph reads per group, through
`$batch`); until it has run, a person's "Teams & sites" is empty and says that it may be
incomplete. Whole machine backups are offered at once; `RESTOW_BAREMETAL_PREVIEW=false` for the
api hides them again. Agents before 0.5.0 ignore `snapshotOnFailure`, `wholeMachine` and `fsSnapshot`, and the
release key keeps the fingerprint `SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o`. Once the
release carries a recovery ISO, the worker downloads it (under 900 MiB, leaving at least 1 GiB
free) into the data volume once, in the background, and again only for a newer rebuild; set
`RESTOW_RECOVERY_ISO_FETCH=false` to keep it from doing so.

Migration 0091 (0.5.0 notifications and branding) creates the tables `report_events`,
`provider_notification_recipients`, `provider_report_rules`, `provider_branding`,
`tenant_branding` and `branding_images`, makes `report_deliveries.tenant_id` nullable and adds
nullable or defaulted columns to `report_deliveries`, `report_rules`,
`tenant_notification_recipients`, `tenant_contacts`, `webhooks` and `settings`; no table is
rewritten. It moves the weekly report rule of the tenants' notification recipients to the
calendar week (also when the migrating owner is bound by Row Level Security). After the update
the owners of the provider team receive the critical events and the installation's own events by
e-mail; an installation without a mail transport shows a lasting "notification mail cannot be
sent" alert until a transport is configured, unless the notification mail is marked as not
needed. Before you brand a From address on SMTP, add it (or its `@domain`) to the allowed
sender addresses of the notification mail and let your mail server send as it.

From this release on every storage target gets small progress markers under
`tenants/<tid>/progress/`; they are never copied or counted, and the storage check prunes old ones
on mutable targets. Restore mode never comes on by itself after the update: a target without
markers triggers nothing. Rolling back below 0.5.0 with migrations cannot use restore mode;
docs/UPDATING.md ("Rollback") says how to keep that version from deleting.

- Proxmox VE nodes that ran a VM restore, restore check or VM boot test since their last reboot
  refuse the update to this release: their current restow-pve still counts the leftover restore
  log as a running restore (see Fixed). On such a node run `rm -f /run/restow-pve/restore/*.log`
  as root once (or reboot it, or run the installer again), then the update installs by itself,
  with **Update now** or with `/opt/restow-pve/bin/restow-pve update`.

### Known Issues

- Windows is a preview: x64 only, no Authenticode signature on `restow-agent.exe`,
  `restic.exe` or `windows.ps1` (Defender, Smart App Control and ASR rules may block them;
  each prerelease is submitted to Microsoft by hand), and it is tested on real machines only
  through the maintainer checklist in docs/WINDOWS-AGENT.md.
- A shadow copy makes a backup file consistent, not application consistent: SQL Server or
  Exchange files are crash consistent; use a pre hook for a dump.
- No alternate data streams (no Mark of the Web after a restore), no EFS files of other users,
  online-only cloud files are left out, junctions inside a backed-up folder are backed up as
  links, no system state or registry, no bare-metal restore for Windows, and further data
  drives are not reported as data folders yet.
- Bare metal (preview): Windows bare metal comes later; no change of the storage stack (BIOS to
  UEFI is a 0.5.x candidate); no Wi-Fi, VLAN or bonding in the recovery ISO; TPM2 and FIDO2
  bindings must be enrolled again; raw logical volumes (the VM disks of a Proxmox VE host) are
  not backed up; amd64 only. The recovery ISO never restores onto SAN LUNs (Fibre Channel,
  iSCSI) or removable disks yet, an unattended run (`--answers`) cannot keep an encrypted volume
  (the old passphrase is asked on the console only), and the details of an error (the message
  of a failed command or request) are shown in English on a German console. The first
  `packages.lock` of the recovery ISO is written by the CI
  job `recovery-iso` (input `update-lock`) and committed by hand; until then the ISO is not
  built, and it counts as reproducible only once two CI builds were equal. The ISO download of the
  instance does not support a proxy that is itself reached over https (`HTTPS_PROXY=https://…`),
  and the rebuild workflow and the signing of a rebuild have not run against a real release yet.
- Bare metal restore is tested in the CI for Debian 12 and 13 and Ubuntu 22.04 and 24.04 only.
  AlmaLinux and the RHEL family, Fedora, openSUSE Leap and Arch Linux are meant to work but are
  not tested yet (their test machines come from cloud images, which the test driver cannot build
  yet); the assessment calls them "untested distribution". A test restore onto spare hardware
  tells before you rely on it.
- Bare metal restore is proven in the CI only (QEMU/KVM, see Verification), not yet on real
  hardware: the maintainer checklist of docs/BAREMETAL.md 21.4 has not run for this release.
  Test a restore of your own machines onto spare hardware before you rely on it.

### Verification

Before the tag, on the release branch at the commit of this release: lint, typecheck and build of
every workspace package; the test suites with Postgres, restic 0.19.1 and the restore planner
(API 4,780 tests, web 5,103, worker 933, core 3,651, database 267, i18n 289, ee/api 299,
ee/web 218, ee/licensing 115, ee/worker 17, scheduler 90, cli 34, demo seed 216, with nothing
failed; 225 Postgres test files with 2,474 tests, none skipped); the script tests (315, one
skipped locally for want of `ssh-keygen`, which the CI has) and the install script's test (790);
`pnpm audit --audit-level high` with the one documented exception (see Security).
The CI built the recovery ISO twice (ubuntu-24.04 and ubuntu-22.04 with another time zone and
umask) with the same SHA-256 and ran the bare metal end-to-end cases in QEMU/KVM on the commit
of this release: E1 (Debian 12,
BIOS, mdadm RAID1 onto one disk, degraded) and E2 (Ubuntu 24.04, UEFI Secure Boot, LUKS2 and LVM,
NVMe, smaller disk, other MAC) restore and start, and the boot probe rates E1's source green on
other hardware (P1) and a machine that starts into the emergency target red (P2,
`boot_failed: emergency_mode`). The nightly run on 1c8eff7b (after it, only the login prompt
on the serial console was masked in the recovery ISO) restored and started E1b (Ubuntu
22.04, BIOS, GPT, RAID1 with a missing disk), E6 (Debian 13, LVM thin, systemd-boot, 4Kn disk,
once with empty NVRAM variables), E7 (LUKS1 with encrypted `/boot`), E8 (cancel and resume after
a hard power loss), E9 (system disk plus an adopted data RAID5 with LVM, the old system disk still
attached), E10 (plain dm-crypt swap, disks in another order), and P3 (an NVMe source probed on
AHCI with a size limit) green. Not run: E3, E4, E5 and E6b (cloud images, see Added) and the
real hardware checklist of docs/BAREMETAL.md 21.4 (see Known Issues). The release workflow runs
all of these again on the tag.

## [0.4.12] - 2026-11-04

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.12 is a hotfix of 0.4.11: a ZIP download of folders (file shares, machines, Proxmox
VE container files) could hang now and then and never finish. No database migration, no agent
change.

### Breaking Changes

None. The integration API contract stays at 1.9.0.

### Added

None.

### Changed

None.

### Fixed

- ZIP downloads of folders (file shares, machines, Proxmox VE container files) could hang now
  and then and never finish (#96): the reader of `restic dump`'s tar stopped at the first zero
  block of the end marker, so the rest of restic's output stayed unread, restic's process never
  reported its end, and the download waited for it. The reader now reads the stream to its end.
  It showed in the release smoke as "a ZIP download of two folders" timing out.

### Security

None.

### Upgrade Notes

New images; no database migration, no new or changed environment variable, and the
`docker-compose.yml` of 0.4.0 stays. Pull the images of 0.4.12 and restart as for any update.

- restow-pve and the agents need no update in this release (no change to the agents or the
  Proxmox VE plugin).
- A download that hung before the update ended with the restart; start it again.

### Known Issues

- The known issues of 0.4.11 still apply.

### Verification

Before the tag: lint and typecheck of `@restow/core`; the core tests of machines, restores and
Proxmox VE (580), among them the new tar test that delivers the end-of-archive marker late and
checks the stream is read to its end (it fails with the fix taken out); the release check
(`scripts/ci/check-release.mjs --tag v0.4.12`) and the install script's test
(`deploy/install/test.sh`).

## [0.4.11] - 2026-11-04

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.11 is a hotfix of 0.4.10 for Proxmox VE containers: a container repository that kept
a lock a backup had left behind (one that ended without releasing it, for example when the PVE
API went away during an update) had its restore check postponed as "repository locked" for
good. The server now removes such leftover locks before it checks or prunes. The detail panel of
a guest also stops calling a red boot test "Succeeded". No database migration, no agent change.

### Breaking Changes

None. The integration API contract stays at 1.9.0.

### Added

None.

### Changed

None.

### Fixed

- Proxmox VE: a restore check of a container whose repository kept a lock a run had left behind
  (a backup that ended without releasing it) was postponed as "repository locked" every time,
  for weeks. Before the check and before retention, the server now removes the lock files the
  storage received more than 30 minutes ago, as for machines: restic writes a fresh lock file
  every five minutes while it works, so a live run never has an older one. What `restic unlock`
  reports is logged instead of dropped.
- Proxmox VE, detail panel of a guest: a boot test that ended red ("Did not boot") read
  "Succeeded" under Recent runs; it now says how it ended, as on the guest page.

### Security

None.

### Upgrade Notes

New images; no database migration, no new or changed environment variable, and the
`docker-compose.yml` of 0.4.0 stays. Pull the images of 0.4.11 and restart as for any update.

- restow-pve and the agents need no update in this release (no change to the agents or the
  Proxmox VE plugin). Nodes still on 0.4.9 or older need 0.4.10 for the boot tests and restore
  checks of containers with a bind mount point.
- Containers whose checks were postponed as "repository locked" are checked again on the
  worker's next pass (the postponed check is tried every ten minutes, a check that gave up after
  a day); "Check now" on the guest starts one at once.

### Known Issues

- The known issues of 0.4.10 still apply.

### Verification

Before the tag: lint and typecheck of the worker and the web app; the worker's Proxmox VE tests
against Postgres (18), among them the container check with a lock file stored weeks ago and a
fresh one (the old one is removed, the fresh one stays; the test fails with the removal taken
out); the web tests of Proxmox VE (99), among them the detail panel labelling a red boot test
"Did not boot" (fails with the fix taken out); the release check
(`scripts/ci/check-release.mjs --tag v0.4.11`) and the install script's test
(`deploy/install/test.sh`).

## [0.4.10] - 2026-11-03

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.10 is a hotfix of 0.4.9 for Proxmox VE: the restore checks and boot tests of a
container with a bind or device mount point failed every time, so such containers never got a
passed check. No database migration; restow-pve on the nodes needs the update.

### Breaking Changes

None. The integration API contract stays at 1.9.0. The result of a container's restore check
can carry the new field `omittedMounts` (the mount points the check left out).

### Added

None.

### Changed

None.

### Fixed

- Proxmox VE: restore checks and boot tests of a container with a bind or device mount point
  (`mp0: /host/path,mp=...`) always failed with "restoring 'mp0' to bind mount is only
  possible for root": PVE lets only root@pam restore such a mount point, and the node restores
  with its API token. A check now names the container's rootfs and volume mount points itself
  (same size and options, on the check's storage) and leaves bind and device mount points
  out; their data lives on the host and is not part of the backup. The check's log names the
  mount points it left out. Restores into a new guest are unchanged.

### Security

None.

### Upgrade Notes

New images and a new restow-pve; no database migration, no new or changed environment variable,
and the `docker-compose.yml` of 0.4.0 stays. Pull the images of 0.4.10 and restart as for any
update.

- restow-pve on every Proxmox VE node needs 0.4.10: the fix is in the node's agent. Nodes update
  by themselves (when idle, at the latest six hours later), with the server update, with
  **Update now** on the node, or by hand with `/opt/restow-pve/bin/restow-pve update`.
- Containers whose checks failed read green again after their next restore check or boot test
  (the scheduled one, or "Check now" / "Boot test now").

### Known Issues

- The known issues of 0.4.9 still apply.
- A restore into a new guest (not a check) of a container with a bind or device mount point
  still fails with PVE's "only possible for root" for the node's API token; restore such a
  container on the node as root (`pct restore`).

### Verification

Before the tag: `go vet` and the tests of every agent package, including the new unit tests of
the mount points a check names and leaves out, the boot test of a container with a volume and a
bind mount point against a fake node that refuses a bind mount point from the backup like PVE
(it fails with "only possible for root" with the fix taken out), and the restore check of such a
container against a stand-in of the PVE API and the Restow server; the release check
(`scripts/ci/check-release.mjs --tag v0.4.10`) and the install script's test
(`deploy/install/test.sh`).

## [0.4.9] - 2026-10-31

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.9 is a patch release of 0.4.8: bug fixes, one security fix, two small additions and
one database migration (0072, a new table). The security fix closes a leak in the audit log,
where a tenant's administrator could read the prices the provider had set for their tenant
(Security). Empty objects no longer swell "needs attention": the restore check reads a
SharePoint site's own content back (site.json, list schemas and list items), it calls an
empty mailbox, OneDrive or site "empty" instead of "nothing to verify", and an admin can
confirm an empty object as empty, after which it reads grey. Prices can bill the storage in
started blocks of 100 GB or 1 TB. The other fixes are about screens that said "nothing here"
when they had only failed to load, the Recovery readiness table that built every row at once on
a large tenant, and the currency field of the price settings.

### Breaking Changes

None. The integration API contract stays at 1.9.0: no field is added or removed. The
differences to see:

- The audit log: anyone who is not a provider admin gets the entry `tenant.pricing.updated` with
  `details` set to `null`, and no `mailboxPrice` or `storagePrice` in the details of any other
  entry (Security).
- Readiness values in `GET /verify/latest` and `GET /status`: an object an admin confirmed as
  empty reads `state: "green"` and `rating: "green"` there, and the summary counts it in
  `green`, no longer in `yellow`; `overall` no longer turns yellow for it. A report's `reasons`
  can carry the new code `snapshot_empty` (an empty object) where it said `nothing_to_verify`
  before. Per-object readiness in the user and object routes is unchanged (still yellow).

### Added

- Recovery readiness, "Confirm as empty": an object whose newest restore check found it empty
  (only default folders or system pages, 0 bytes) can be confirmed as empty by a tenant admin,
  one row at a time or as a selection under the new filter "Empty (not confirmed)", after a
  confirmation dialog. It then reads grey "Confirmed empty by <who> on <date>", counts for no
  "needs attention" (tenant rating, dashboard, statistics, provider view, alerts) and is never
  overdue. The confirmation ends by itself with the first check that finds content (the worker
  removes it with that report) and counts only while the newest check says "empty" and nothing
  else; it can be revoked. A selection of more than 200 objects is sent in requests of 200.
  API: `POST /api/v1/verify/empty-confirmations` (`{ objectIds }`, at most 200, or
  `{ filter: { state: "empty_unconfirmed" } }`, with an optional `note`; objects that are not
  empty or are excluded from protection come back in `skipped` with the reason, and the filter
  passes excluded objects over) and `DELETE /api/v1/verify/empty-confirmations/:objectId`, both
  audited (`verify.empty_confirmed`, `verify.empty_confirmation_revoked`).
- Prices, "Bill storage in": exactly (as before, the default), started blocks of 100 GB or
  started TB. The stored bytes are rounded up to the next full block (decimal units, 0 stays
  0) before the storage price applies, whatever its unit, for tenants with prices of their own
  as well. The cards say both, for example "1,240 GB, billed as 2 TB × €15.00 = €30.00", and
  the estimate carries `billedBytes` next to `storedBytes`. Kept with the installation's prices
  (owner only, audited as before).

### Changed

- Restore check of SharePoint sites: a site's own JSON objects (site.json, the list schemas and
  the list items) are read back and compared with their checksums like any other object (a new
  sample category "Site content", a quarter of the sample size, at least one). A site that holds
  only these now reads green after its next check instead of yellow "nothing to verify". They
  are never handed to a test restore.
- The wording of an empty object: a check that finds only default folders or system pages
  (0 bytes) now says "Empty: only default folders and system pages, 0 bytes (n items). Nothing
  to restore." (new reason `snapshot_empty`, still yellow until confirmed). "Nothing to verify"
  stays for a backup that holds data of a type a check cannot read back, and names its size.
  Reports written before keep their earlier text.

### Fixed

- Recovery readiness: the table listed every object at once, so a tenant with thousands of
  mailboxes built thousands of rows, and its last row ran into the edge of the card. It shows 50
  rows, then "Load more" under the table (with the count shown); changing the state filter
  starts on the first page again.
- A card that fails to load no longer leaves a gap that reads as "nothing to report": the sum
  over all tenants on the start page of a provider admin and the pending enrollments of the
  machines page now say that they could not be loaded and offer a retry. The same holds for the
  account list of the restore explorer, the bell and the last runs in the panel of a job: a
  failed read no longer reads as "No matching account", "Nothing new" or "No run yet".
- Prices: the currency field sits under its label, not beside it (the label is a block of its
  own now).
- The price settings section asks for nothing and shows nothing when it is mounted for anyone
  who is not a provider admin.

### Security

- Audit log, prices: the audit entry of a changed tenant price (`tenant.pricing.updated`,
  written since 0.4.8, when per-tenant prices came in) carries the tenant's stored mailbox and
  storage price before and after the change. The entries of a tenant's chain are readable by
  that tenant's administrator, and nothing took the details out: they were shown in the audit
  log viewer, in `GET /api/v1/audit` and `GET /api/v1/audit/:id`, and in the JSON and CSV
  export. So a tenant's administrator could read the prices the provider had set for their own
  tenant, which are the provider's business figures and meant for the provider team only. Only
  the prices of the reader's own tenant were exposed: no other tenant's prices, and not the
  installation's prices (their entry, `settings.pricing.updated`, is in the provider's chain).
  Only 0.4.8 is affected, and only where an owner had given a tenant prices of its own (Service
  Provider edition); 0.4.7 has no per-tenant prices.
- Anyone but a provider admin now gets that entry without its details, and no price figure
  (`mailboxPrice`, `storagePrice`) in the details of any other entry, in the viewer, both
  endpoints and both export formats. The entry itself and its hash check stay: the hash is
  checked against the stored entry before the details are taken out, so the chain still reads as
  valid, and the stored entries are not changed. Provider admins see everything as before. Tests
  state it for the provider admin and a tenant's administrator (list, one entry, JSON and CSV
  export, hash check); the other routes that serve a price (settings, estimate, a tenant's own
  prices, usage) are tested to refuse a tenant's administrator and end user.

### Upgrade Notes

New images and one database migration; no new or changed environment variable, and the
`docker-compose.yml` of 0.4.0 stays. Pull the images of 0.4.9 and restart as for any update.

- Migration 0072 adds the table `empty_confirmations` (with Row Level Security like every
  tenant table). It rewrites nothing; the new table is empty, so its foreign keys take only a
  brief lock on the referenced tables.
- Sites that read yellow "nothing to verify" turn green after their next restore check (the
  weekly one, or "Check now"). Empty mailboxes, OneDrives and sites read yellow "Empty" after
  their next check and stay yellow until someone confirms them as empty.
- Prices stay billed exactly until the owner picks blocks.

- restow-pve and the agents need no update in this release (no change to the agents or the
  Proxmox VE plugin).
- Nothing has to be rotated or rewritten: the fix changes what the api hands out, not what is
  stored. If you gave tenants prices of their own under 0.4.8 and want to treat them as seen by
  that tenant's administrators until now, that is the extent of the exposure (Security).

### Known Issues

- The known issues of 0.4.8 still apply.

### Verification

Before the tag, on the release branch (0.4.8 plus the fixes and additions above): lint, build
of the libraries and typecheck of all workspaces; the core tests of the sampling (site content,
quota), the readiness rating (empty, nothing to verify) and the verify engine (site read back,
nothing of a site to the test restore); the migration and Row Level Security tests with 0072;
the Postgres tests of "Confirm as empty" (skip reasons, excluded objects, bulk limit, audit,
tenant boundary, rating, overdue, the integration API's values, the read-time guard) and of the
worker ending a confirmation; the unit and Postgres tests of billing in blocks (0 bytes, exactly
100 GB, 100.000000001 GB) and the web tests of the objects table, its selection, the
confirmation of more than 200 objects in requests of 200, the price card and the price settings;
the unit tests of the audit log's price redaction and the Postgres test through the real
application (a tenant's administrator and the provider admin on `/audit`, `/audit/:id` and the
JSON and CSV export, including the hash check; the Postgres test fails with the fix taken out);
the route test and the Postgres test of who may read or change a price; the web DOM tests of the
price cards and settings, the bell, the restore explorer's account list, the job panel, the
pending enrollments and the Recovery readiness paging; the i18n tests; the install script's test
(`deploy/install/test.sh`, 679 checks), the release check (`scripts/ci/check-release.mjs --tag
v0.4.9`) and the third-party notices (unchanged). The full suites of every package were not
rerun for the patch.

## [0.4.8] - 2026-10-30

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.8 shows on the start page what runs right now and what each tenant comes to. The new
widget "Running now" lists every backup, restore and restore check of the moment with its speed,
live, for one tenant and across all tenants. A provider admin sees the monthly price beside the
last successful backup and the total over all tenants, and with the Service Provider edition the
owner can give a tenant prices of its own. An IMAP account whose login keeps being refused no
longer fails every night without a word: it asks the admin whether it was shut down, and once
the admin says so it is no longer backed up, its login is tried once a week and it resumes by
itself when a login works again. Mailboxes, OneDrives, sites, groups and IMAP accounts that no
enabled job covers any more read "In no backup job" instead of "The latest backup is too old".
The protected objects get "Back up now" in the row menu, a "Backup" column, a panel for the
checked objects and the end of a scroll bug. zod 4 closes the last advisory the dependency audit
ignored, and a sizing guide with adjustable database pools helps with large installations. Two
database migrations (Upgrade Notes).

### Breaking Changes

`withoutJob` in the readiness summary (`readiness` of `GET /api/v1/status`, and
`GET /api/v1/verify/latest`) changes its meaning: it counted servers and clients in no backup
job, and now also counts the mailboxes, OneDrives, SharePoint sites, groups and IMAP accounts
that no enabled backup job covers any more but that keep a backup. The new `objectsWithoutJob`
says how many of them it holds. An integration that reads `withoutJob` as machines only should
subtract `objectsWithoutJob`. Such objects are no longer rated by the age of their last backup,
are never overdue and raise no `backup.overdue` alert. The new `inJob` on an object's readiness
(`GET /api/v1/objects`, `/users`, `/verify/latest`) is false for every active object that no
enabled job covers; `withoutJob` counts only those of them that keep a backup, while one without
any backup stays `no_backup` and can still turn overdue.

Nothing else changes in a breaking way. The integration API contract moves from 1.7.0 to 1.9.0,
otherwise additively: `statusReason` of `GET /api/v1/objects`, `/users` and `/jobs` can also be
`login_refused`, and `GET /api/v1/objects` carries `loginQuestionAt`; clients that handle
`statusReason` exhaustively should accept the new value. `objects.orphaned` of `GET
/api/v1/status` includes the IMAP accounts confirmed as shut down. The events `object.inactive`
and `object.inactive_many` can carry `details.question = "login"`, and provider alerts know
`objects_without_job` and `login_question`. With zod 4 the api accepts identifiers only as RFC
9562 UUIDs (version 1 to 8): an id of another shape, which no Restow object has, is refused as
an invalid request instead of not being found. The problem answers and the generated OpenAPI
document of `/api/v1` are not changed by zod 4; the document changes only by the additions
above.

### Added

- Protected objects: the "..." menu of a row has "Back up now". It backs up exactly that object,
  the same way as on the backup page, and gives the same notices (queued, already queued,
  failed). It is closed with the reason for an IMAP account without a password, a source that is
  disabled or not connected yet, and an object that is already queued or running; objects that
  are excluded or no longer backed up do not offer it (a shut-down IMAP account does, see
  below). Who may use it is decided by the server, as on the backup page.
- Protected objects: a "Backup" column says for each object whether it is included in or
  excluded from the backup, and below it whether the source's rules decided that ("by rule") or
  an admin did ("manual": "Always included" or "Always excluded", and every IMAP account). It
  replaces the small override badge under the name. An object that is no longer backed up shows
  a dash: its status says why.
- IMAP: an account whose password login keeps being refused no longer fails every night without
  a word. After 3 counted refusals over at least 24 hours (at least 6 hours apart for backup
  runs, so retries count as one, and at least 20 hours apart for archive capture passes, which
  would otherwise outrun the nightly backup) the account asks "Login refused since <date>. Was
  this account shut down?" (docs/IMAP.md "Anmeldung abgelehnt: Konto abgeschaltet?"). The
  account stays active and red until an admin answers. "Yes, shut down" turns it grey
  "Intentionally no longer backed up" (never overdue, no `backup.failed`, no `job.failed`,
  backups kept); "No, fix the login" keeps it protected, opens the password dialog (or points at
  the source) and is not asked again until a login works, a password or the source's login
  changes, or 90 days pass. Only the answer sets the state: a database check allows the new
  reason `login_refused` for an IMAP account that is orphaned and confirmed, and nowhere else.
  Counted are refused password logins of active accounts only, from backups and archive capture
  (a refused weekly probe of a shut-down account only sets the next probe); server limits,
  network errors, a missing password and OAuth2 sources (Microsoft, Google) are not. The
  question appears at the account, in a banner and under the filter "Login refused: answer
  needed" (`?status=login_question`), as the events `object.inactive` and `object.inactive_many`
  with `details.question = "login"` (one mass warning instead of many notices above 10 accounts
  or 20% a day) and, for providers, as the alert `login_question` ("answer needed") per tenant
  while questions are open. A bulk "Yes" in the list shows the sources and warns when the login
  fails for almost the whole source (check its password first). Audit:
  `directory.login.question_raised`, `directory.login.dismissed` and `directory.login.restored`;
  the answer "Yes" is the existing `directory.inactive.confirmed` with `details.via =
  "login_question"`.
- IMAP: a shut-down account resumes by itself. The scheduler checks its login once a week,
  independent of the job schedules (also for accounts only in an archive job or in no job). The
  probe is a normal backup run that logs in first: it ends neutral when the login is still
  refused, and carries on into the backup, with the account active again, when it works. A new
  password (single, CSV import or the source's), "Test login", "Back up now" and "Include"
  resume the account at once (while the source awaits its test or is paused, the scheduler's
  check follows as soon as it is usable, so no job is refused); "Exclude" stops the probes.
- Start page: the new widget "Running now" ("Läuft gerade") shows what is being copied or
  backed up this moment: every run that goes on (Microsoft 365 mailboxes, OneDrives,
  SharePoint sites, groups, IMAP accounts, machines with the agent, Proxmox VE guests and file
  shares, and their restores and restore checks) with its object, its kind, how long it has
  gone on, the items and bytes so far, its speed and a small line of that speed over the last
  five minutes. One graph above the runs adds the speeds up (the graphs have a text for screen
  readers: the figures now, on average and at most). The widget moves with the live channel,
  without a request of its own: the channel now also carries the runs of Proxmox VE guests
  (the event `pve_run`, in the snapshot as `pveRuns`, read every second poll with the node's
  last progress report). The graphs are buffered in the browser: a run that carries no
  measurements adds one point for each new report, dated by the report, not one for every look
  of the page. A Proxmox VE node that stops reporting loses its speed after 20 seconds in the
  row, the total and the graph, though its run stays listed; with no speed reported at all the
  graph says "No throughput reported yet" instead of drawing a flat line. The widget lists 50
  runs per tenant and says when more go on, in the live view too (only backups, restores and
  restore checks count: an active export or maintenance job neither uses up the limit nor
  makes a tenant look busy). While the live connection is off or lost the widget keeps the
  last known state and says so; before the channel has spoken it shows the state of the page's
  own request. With nothing running it says "Nothing is running right now" and when the next
  planned backup starts. Only administrators see it (`running` in `GET /api/v1/dashboard`).
- Start page, "All tenants": the same widget lists what runs in every tenant, with the tenant of
  each run (a click switches into it) and the next planned start over all of them. It asks the
  new `GET /api/v1/tenant-running` every 10 seconds while the tab is in front; the server reads
  each tenant in its own transaction, a few at a time, and keeps an answer for 8 seconds for all
  viewers. Provider admins only; a member of the provider team limited to some tenants sees
  those only.
- Dashboard › Status: for a provider admin whose installation has a price (the tenant's own
  counts), the row of "Readiness" and "Last successful backup" gets a third card, "Price per
  month", always beside the last backup, never below it. On a wide page all three stand in one
  row; where the last backup's list would not fit a third of it, readiness takes the row above
  and the two cards share the row below; on a phone they stack. It shows the total per
  month, one line per price (quantity × price = amount), "Custom price" where the tenant has its
  own, the way to the prices and, for the owner, to this tenant's prices. Figures that are not
  available yet read "Figures not available yet" instead of the card disappearing. Without a
  price, and for everybody else, the row is unchanged.
- Dashboard under "All tenants": a card above "Running now" with the monthly total over all
  customers at their prices, the five tenants with the highest amounts (a click switches into
  the tenant), "+N more", and a note when the figures of some tenants are not available. The
  own organisation is not counted. Only for provider admins, only once a price is set.
- Prices per tenant (Service Provider): the owner can give a tenant its own price per mailbox,
  its own price per GB or TB, or both, in a dialog opened from the tenant's price card ("Prices
  for this tenant"). A field left empty ("Use installation price") takes the installation's
  price again; the currency and the unit stay the installation's. Without a key for several
  tenants (the feature `tenants.additional`) the dialog is not offered, the change is refused
  with the feature-unavailable problem and stored prices are ignored, so the installation's
  prices apply everywhere; they apply again when the feature is back. `GET` (provider admins
  within their tenants) and `PUT` (owner only; body `mailboxPrice` and `storagePrice`, a number
  from 0 to 1,000,000 with at most four decimals, or `null` to remove) on
  `/api/v1/tenants/:id/pricing` answer the stored prices, the installation's and the ones that
  apply. Every accepted change is audited as `tenant.pricing.updated` in the tenant's chain with
  the stored prices before and after. Installation › Prices lists the tenants with their own
  prices, with a link to each, and says where to set them.
- `GET /api/v1/settings/pricing/estimate` (every provider admin; one with only some tenants
  gets those) is the one source of every price card: per tenant the protected mailboxes (the
  counting rule of `GET /api/v1/usage`), the stored bytes (the dashboard storage widget's
  figure, chunk store plus repositories), the price that applies, the amounts and the total,
  and over all customer tenants a total and the number of tenants whose figures could not be
  read. `?tenant=<id>` answers for one tenant. A tenant without any price is not read at all;
  the figures are kept for 30 seconds, prices are always read fresh. Tenants being deleted are
  left out. Amounts are not rounded.
- Database pools: the size of the Postgres pools is set by `RESTOW_DB_POOL_MAX` (application
  pool of api, worker and scheduler), `RESTOW_DB_PROVIDER_POOL_MAX` (installation pool) and
  `RESTOW_DB_BOSS_POOL_MAX` (pg-boss's own pool in worker and scheduler). Each defaults to
  10, the old fixed value, so nothing changes for an installation that sets nothing. A value
  that is not a whole number from 1 to 500 stops the process at start with a message naming
  the variable (the api reports it and exits instead of failing with a stack trace). The
  worker warns at start when `RESTOW_DB_POOL_MAX` is smaller than
  `WORKER_CONCURRENCY` + 2, because its jobs would then wait for a connection. Listed in both
  `.env.example` files.
- docs/SIZING.md: a sizing guide for large installations. It covers the backup concurrency
  settings, Microsoft Graph throttling per tenant, the database pools, Postgres settings
  (`max_connections` above the sum of all pools), CPU, RAM, disk and bandwidth, first-backup
  estimates and a worked example for 2,000 seats, with recommended server sizes. It says
  what comes from the code and what is estimated: nothing in it was load-tested.

### Changed

- Protected objects: the actions for checked objects no longer sit in a bar above the table.
  From the large breakpoint on they appear in a panel in the free space at the bottom of the
  tenant's section column, as soon as one object is checked; on smaller screens in a bar at
  the bottom of the screen. The panel offers the same actions with the same confirmations
  (include, exclude, follow the rules again, "Yes, intended", a new job or an existing job with
  the selection, select all matching), announces the count to screen readers, and Escape clears
  the selection. Row checkboxes are named "Select <name>" instead of "Actions for <name>".
- The api and the web UI validate with zod 4 (Dependabot #86). Nothing changes for clients: the
  problem answers keep their `issues` (codes, fields and messages as before), and the generated
  OpenAPI document of `/api/v1` is identical. Identifiers must now be RFC 9562 UUIDs (version 1
  to 8), which every id Restow creates is.
- Recovery readiness: a mailbox, OneDrive, SharePoint site, group or IMAP account that no
  enabled backup job covers any more (taken out of a job that names its objects, or named by a
  disabled job only) is no longer rated red with "The latest backup is too old". Like a VM or a
  file share in no job it reads "In no backup job" in the readiness table, the protected
  objects, the dashboard and the reports: it is rated by whether its newest backup restores, not
  by that backup's age, it is never overdue (no `backup.overdue` alert), and it keeps the tenant
  from green (yellow, red when that backup does not restore). Its last backup still gets one
  restore check if it never had one, planned from the job-level restore check schedule of an
  enabled mail job (a mailbox's own schedule does not count); a tenant whose enabled mail jobs
  have none, or that has no enabled mail job, keeps the object "unverified" until a check is
  started by hand. An object without any backup keeps "No backup yet" (red), and no
  `backup.overdue` alert is raised for it. The dashboard and the provider view count these
  objects apart from the machines. The integration API contract moves to 1.8.0: new are `inJob`
  on the readiness of an object (`GET /api/v1/objects`, `/users`, `/verify/latest`) and
  `objectsWithoutJob` in the readiness summary. The value of `withoutJob` in the readiness
  summary changes: it counted servers and clients only, and now counts these objects too
  (`objectsWithoutJob` says how many of them they are).
- The integration API contract moves to 1.9.0, additively: `statusReason` of `GET
  /api/v1/objects`, `/users` and `/jobs` can also be `login_refused` (an IMAP account whose
  login is refused and that an admin confirmed as shut down; clients that handle `statusReason`
  exhaustively should accept it), and `GET /api/v1/objects` carries `loginQuestionAt` (null
  while no question is open). `objects.orphaned` of `GET /api/v1/status` includes such accounts,
  `readiness.toConfirm` does not (they are confirmed). No API key can answer the question.
- "Back up now" (the row menu and the backup page) is allowed for a shut-down IMAP account: the
  run probes the login and backs the account up when it works. Restoring "to the original
  account" says the account is shut down; restoring into another account or downloading works as
  before.
- The price card of the tenant's overview takes its figures from the server's estimate instead
  of adding them up in the browser, so it shows what the dashboard shows. It marks a price of
  the tenant's own ("Custom price"), reads "Figures not available yet" instead of disappearing
  while a figure is missing, and gives the owner the way to this tenant's prices. Where tenants
  may have prices of their own, the owner also sees the card on a tenant without any price, to
  set the first one.

### Fixed

- Protected objects: after checking a row near the end of the list, the first swipe up over the
  table did nothing. The pinned name column's shadow reached 1px below the table, which let the
  table scroll 1px vertically and swallow the gesture; this affected every table with a pinned
  column. Checking a row also no longer moves the rows under the pointer (the actions bar used
  to appear above the table), and no longer rebuilds every cell of the table, which dropped
  keyboard focus and closed open tooltips and menus on each check.
- Tables with a pinned column on the page background (protected objects among them) no longer
  look two-toned: the pinned name column was white while the other cells let the page show
  through. The table takes the pinned column's surface.

### Security

- zod 4.6.7 (from 3.25) validates the requests of the api and the web UI. It resolves
  GHSA-mrhx-c7xc-m3w5 (memory use when validating a large array) for Restow's own code too, so
  the audit of CI no longer ignores any advisory: `pnpm.auditConfig` and the zod override are
  gone from the root `package.json`.

### Upgrade Notes

New images and two database migrations; no new required environment variable, and the
`docker-compose.yml` of 0.4.0 stays.

- Two database migrations run at the api's start; neither rewrites a table:
  - 0070 adds six columns to `protected_objects` (`login_failed_runs`, default 0, and five
    nullable timestamps) and three check constraints (among them the one that allows the reason
    `login_refused` only for an IMAP account an admin confirmed as shut down, orphaned and with
    a next probe date), widens the reason check of 0069 by `login_refused` and replaces the
    trigger function of 0069. The checks are validated against every row of `protected_objects`,
    which reads the table a few times under its lock on a large installation; nothing is
    rewritten.
  - 0071 adds the column `tenants.pricing` (`jsonb`, default `{}`: no price of its own); every
    tenant keeps the installation's prices until the owner sets its own.
- Nothing is asked right after the update, and refusals from before it are not counted: an IMAP
  account asks whether it was shut down after 3 counted login refusals over at least 24 hours,
  so on the third night of failing logins with a nightly job, about a day after the first one
  with a job that runs several times a day. Expect one `object.inactive` notice per account (or
  one `object.inactive_many` warning for many) for accounts whose password has really stopped
  working, and answer them under protected objects. Webhooks and recipients get these notices
  only where the events are ticked in the notification matrix, as in 0.4.7.
- Mailboxes, OneDrives, sites, groups and IMAP accounts that no enabled job covers any more
  (taken out of a job that names its objects, or named only by a disabled job) and that keep a
  backup read "In no backup job" instead of red "The latest backup is too old" from the update
  on. They are rated by whether their newest backup restores (green or red), never by its age;
  one whose newest backup was never checked reads "unverified" until a restore check runs
  (Changed). The tenant stays yellow while any of them keeps a backup. To clear it, put the
  object back into an enabled job, enable its job, or exclude it. `withoutJob` of the readiness
  summary grows by these objects (Breaking Changes).
- New optional environment variables `RESTOW_DB_POOL_MAX`, `RESTOW_DB_PROVIDER_POOL_MAX` and
  `RESTOW_DB_BOSS_POOL_MAX` (default 10, as before; a whole number from 1 to 500). Raise them
  only together with Postgres' `max_connections` (docs/SIZING.md); a value out of range stops
  the process at start with a message naming it. The worker warns at start when
  `RESTOW_DB_POOL_MAX` is smaller than `WORKER_CONCURRENCY` + 2.
- Integrations: the contract moves from 1.7.0 to 1.9.0 (Breaking Changes). The weekly login
  probe of a shut-down IMAP account, and "Back up now" while its login is still refused, appear
  in `GET /api/v1/jobs` as `failed` with `failure.code` `config.object_inactive` (the object's
  `statusReason` is `login_refused`); they raise no `backup.failed` alert and no `job.failed`
  webhook. Treat them like the object's state, not as a failure.
- Providers: the provider view can show two new tenant alerts without any action:
  `objects_without_job` at once for each tenant with objects in no enabled job, and
  `login_question` while IMAP login questions wait for an answer.
- Prices per tenant need the Service Provider edition (`tenants.additional`); without it the
  dialog is not offered and the installation's prices apply everywhere.
- restow-pve and the agents need no update in this release (no change to the agents or the
  Proxmox VE plugin).
- Rollback to 0.4.7 after the migrations was not tested: take a database backup before the
  update and restore it to go back.

### Known Issues

- docs/SIZING.md was not load-tested: its figures come from the code's limits and from
  estimates, and it says which is which.
- "Running now" names as the next planned start the earliest start of any enabled job, a copy
  job's included, so it can name a copy job instead of a backup.
- For a provider admin on an installation with a price, the status row of the start page grows
  from two cards to three on the first load of a session once the prices are read. A later
  switch of tenant keeps the row, except where the installation has no price and only some
  tenants have their own: then the price card comes and goes with the tenant.
- Protected objects on a phone: the "Backup" column is reached by scrolling the table sideways,
  and at the very end of the page the bar for checked objects stops a little above the bottom
  edge.
- The question "Was this account shut down?" was tested against a test IMAP server, not against
  the login refusals of real mail providers: a refusal a server words as a temporary error is
  not counted. OAuth2 IMAP sources are never asked.
- The rating of objects in no backup job also applies to earlier days: only the current job
  coverage is stored, so the readiness history rates such an object as "In no backup job" for
  days when a job still covered it. On the Recovery readiness reports list a filter on the
  rating matches the stored rating, which counted the backup's age, so a report of such an
  object can be listed under red while it reads green (as in 0.4.7 for objects removed from
  their source).
- The known issues of 0.4.7 still apply.

### Verification

Before the tag, on the release branch (0.4.7 plus the 0.4.8 work): lint and typecheck of all
workspaces, the unit and Postgres suites of every package on Postgres 16 (with the Postgres
guard), among them migrations 0070 and 0071, the login-refusal counting, question, probe and
resume of IMAP accounts, the readiness of objects in no job, the running widget's api and live
channel, the price estimate and the prices per tenant with their audit, owner and edition rules;
restic-backed tests with restic 0.19, the web DOM tests, the v1 OpenAPI test (the document
generated under zod 4 was also compared once with the one before it: identical), the tests of
the CI scripts and the third-party notices. The start page widgets, the price cards and the
protected objects were checked in a browser against mocked answers (light and dark, desktop and
phone). The IMAP question was not run against a real mail provider before the tag, and the
sizing guide was not load-tested.

## [0.4.7] - 2026-10-29

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.7 makes Microsoft 365 backups steadier. Mailboxes of disabled or unlicensed accounts
and OneDrives and sites that Microsoft locked are marked "Not backed up" with the reason instead
of failing every night, and every object Restow stops backing up waits amber for an admin's
confirmation. Backups that Microsoft Graph or the storage held back no longer count as failed, a
permission granted to the app takes effect without a new client secret, and one queued backup
can no longer block the backup queue of every tenant. Reminders go out before the client secret
or certificate of an app registration expires, and many errors of mailbox, OneDrive,
SharePoint and IMAP backups and restores now cost an area or an item instead of the whole run.
Proxmox VE VMs and containers can be excluded from backup on purpose, and the inventory shows
what a guest's first and follow-up backups store as text (#58). The recommended job can switch
the mail archive on, and the owner of the installation can enter monthly prices that each
tenant's overview turns into an estimate for the provider. Four database migrations (Upgrade
Notes).

### Breaking Changes

`status: "orphaned"` now also covers objects that are still at the source but are no longer
backed up (account disabled, no licence, or locked by Microsoft): before, it meant removed from
the source. This applies in `GET /api/v1/objects`, `GET /api/v1/users`, the `object.status` of
`GET /api/v1/jobs` and `objects.orphaned` of `GET /api/v1/status`. The new `statusReason`
(`account_disabled`, `no_license`, `locked`, null for an object removed from the source) of
`GET /api/v1/objects`, of the `object` of `GET /api/v1/jobs` and of the objects of
`GET /api/v1/users` tells them apart. An integration that treats `orphaned` as a deleted
account should check `statusReason` before it acts.

Nothing else changes in a breaking way. The integration API contract moves to 1.7.0, additively.
In `GET /api/v1/users` the objects also carry `inactiveSince` and `statusConfirmedAt`, and a
user's `recoveryReadiness` reads at least yellow (never green) while one of its objects waits
for a confirmation (yellow instead of null when such an object has no backup to rate). The
readiness summary of `GET /api/v1/status` and `GET /api/v1/verify/latest` reports `toConfirm`;
`GET /api/v1/status` leaves excluded Proxmox VE guests out of `guests.total` and
`guests.withoutJob` and reports them as `guests.excluded`. `POST /api/v1/jobs/backup` can skip
an object with the reason `inactive`, the `job.completed` and `job.failed` webhooks of a
completed restore carry `data.job.result`, and alerts (`report.alert`) can name the new events
`object.inactive`, `object.inactive_many`, `source.app_secret_expiring` and
`installation.app_secret_expiring`; clients that handle skip reasons or event names exhaustively
should accept the new values. Some values follow new rules: backups held back by a service and
objects no longer backed up raise no `job.failed`, objects removed from their source are rated
without the age of their last backup, and `objects.failed` of `GET /api/v1/status` leaves out
objects whose latest backup was held back by a service or ended neutral for an object no longer
backed up; the run before it counts instead (Changed, Fixed, Upgrade Notes).

### Added

- Microsoft 365: objects that are no longer backed up because the source says they are gone,
  disabled, unlicensed or locked first read amber "Not backed up any more, please confirm" with
  reason and date (docs/MICROSOFT.md "Nicht mehr gesichert: Bestätigung"). No failure, no red,
  not overdue, but they keep the warnings, the dashboard and the tenant's readiness at least at
  yellow (never green), are counted in the integration API's `readiness.toConfirm`, and
  providers see `inactive_to_confirm` among a tenant's alerts, until an admin confirms "Yes,
  intended": per object, or for several in the list by selection or by the list's filter (at
  most 1000). Through the API (`POST /api/v1/directory/objects/:id/inactive/confirm`,
  `POST /api/v1/directory/objects/inactive/confirm`) a confirmation can carry an optional note
  (up to 1000 characters) for the audit log; the interface does not ask for one. Tenant
  administrators and provider teams with configure rights may confirm; each
  confirmation is audited (`directory.inactive.confirmed`, `directory.inactive.bulk_confirmed`).
  Confirmed objects read grey "Intentionally no longer backed up", with who confirmed it and
  when. When the object becomes active again, the confirmation is dropped and backups resume;
  if it stops again later, Restow asks again. An excluded object that disappears from the
  source was never backed up and counts as confirmed. The list of protected objects filters by
  `to_confirm` and `confirmed`. Migration 0069 stores the state.
- Notification events `object.inactive` (a notice, once per object and transition, in the bell
  by default) and `object.inactive_many` (one warning per tenant and day instead of the
  notices, when more than 10 objects, or more than 20% of the tenant's objects backed up before
  and at least two, stop being backed up within a day; part of the "Errors and warnings"
  choice). Both link to the protected objects waiting for a confirmation. Neither has an event
  of its own in the webhook stream (`job.*`); a webhook gets them as `report.alert` once they
  are ticked in the matrix.
- Microsoft 365: reminders before the client secret or certificate of the central app
  registration expires (docs/ENTRA-SETUP.md, Teil 3, "Ablauf und Erinnerungen"): 30 days
  before, again 7 days before and once it has expired, each stage once per expiry date. A new
  date or another registration starts over; a date first seen late raises only the stage it is
  in, not the earlier ones. The api checks every 15 minutes (the first time two minutes after it
  starts; not in the public demo) and raises the new installation event
  `installation.app_secret_expiring` (a warning, an error once expired) for the provider
  administrators: in the bell, and in the mails and webhooks of every rule that lists it. The
  date is the one entered under Installation › Microsoft multi-tenant app,
  `ENTRA_CLIENT_SECRET_EXPIRES_AT` for a secret from the environment, or the certificate's own
  end (`notAfter`). Restow does not read it from Microsoft Graph, which would need
  `Application.Read.All`. The last reminder is kept in `settings.app_secret_alerts` (migration
  0068) and claimed under a row lock, so neither a restart nor a second api replica repeats it.
- Microsoft 365: the same reminders for a source connected through its own app registration
  (docs/ENTRA-SETUP.md "Alternative: eine eigene App pro Quelle"), as the new event
  `source.app_secret_expiring` among the job events, so tenant administrators can choose it as
  well. The worker checks every Microsoft 365 source of an active tenant that is not disabled
  (also one in error) every five minutes; a certificate counts by its own end, a client secret
  by the date noted for it. "Own Graph app" takes the secret's expiry date ("Secret expires
  on", optional, as Entra shows it under Certificates & secrets), and the source's connection
  card shows "Expires" with the expiry badge and, within 30 days or once expired, what to do.
  For a secret the date can be noted, changed or removed there without entering the secret
  again ("Note expiry date", "Change expiry date"; `PATCH /api/v1/sources/:id/own-app/expiry`,
  audited as `source.own_app.expiry_updated`, for tenant administrators and provider roles that
  may configure). A new secret, a new certificate or a changed date starts the reminders over;
  saving the same date again does not.
- Both expiry events name their stage in the bell ("expires in 5 days", "Renew it now", "has
  expired") and lead to the source's page or to Installation › Microsoft multi-tenant app. The
  alert mail lists the expiry date, the days left, the kind of credential, the application
  (client) ID and how to renew it without a gap (create the new secret, enter it with its new
  date, only then delete the old one in Entra); chat webhooks of `source.app_secret_expiring`
  link to the source's page. Both events are part of the "Errors and warnings" choice and of
  the bell's default, and each stage passes a rule's throttle on its own.
- Restores that did not restore anything: a completed restore with failed items and none
  restored reads "Nothing restored" (red) and raises `restore.failed` and the `job.failed`
  webhook, with "Nothing was restored: N items failed." as its error; one that skipped every
  item reads "Everything skipped" (amber) and stays `restore.completed`, saying so instead of
  claiming it restored something (info, not success, in chat channels). The `job.completed`
  and `job.failed` webhooks of a completed restore carry its counters in `data.job.result`
  (`restored`, `skipped`, `failures`, `unverified`).
- Proxmox VE: an admin can exclude a VM or container from backup on purpose (docs/PVE.md
  "Excluding a guest"), for test VMs or guests backed up elsewhere: "Exclude from backup" on
  the guest's page, or for a selection of a node's guests in the inventory; "Include again" on
  the page and in the guest's inventory row takes it back. Tenant administrators and the
  administrators of the provider team may do so. No job backs an excluded guest up, not even
  the job for all guests, and the recommended job leaves it out; its own job stays recorded,
  so including it again restores what it had. Excluding withdraws its queued backups (one
  already handed to the node gets a cancel request, a running one ends as it would); a backup
  queued in the same moment is withdrawn at the node's next heartbeat, before the node gets it,
  and shows in History as a cancelled run with "The guest was excluded from backup before it
  started." "Back up now" and putting the guest into a job are refused (409
  `urn:restow:problem:pve-guest-excluded`) until it is included again; taking it out of its
  job stays possible. Its restore points stay restorable, retention treats them as before and
  the weekly restore check of its newest restore point goes on; the job's monthly restore test
  and boot tests no longer cover it. New route `PUT /api/v1/pve/guests/:id/excluded`
  (`{ "excluded": true }` or `false`), audited as `pve.guest.excluded` with the number of queued
  backups withdrawn before reaching the node (one already handed to the node is not counted);
  excluding a guest twice changes nothing. `GET /api/v1/pve` reports `excludedAt` and
  `excludedBy` per guest (migration 0066).
- Proxmox VE: excluded guests count nowhere as unprotected: not in the overviews, the recovery
  readiness, the warnings, `backup.overdue`, the statistics, the job counts of the all-tenants
  view or the provider view, and they never keep a tenant from green. The guest counts report
  them as `excluded`; their restore points stay in the count of restore points and their
  earlier runs in the history. In VMs & containers an excluded guest reads "Excluded" (grey,
  never a problem, whatever its earlier runs said), matches only the new state filter
  "Excluded" and sorts after every problem. The inventory shows "Excluded: N" per node, the
  guest's detail panel says "Excluded from backup" under its job, which cannot be changed
  there, and the job dialog no longer offers excluded guests.
- Recommended job with the mail archive (docs/ARCHIVE.md "Archiv im Mail-Job"): while the
  installation offers capture from the mailbox (`archive.mailboxCapture`) and the tenant has
  mailboxes or accounts an archive can capture, "Create recommended job" and "Protect
  everything without a job" make the new mail job over all objects back up and archive. A mail
  job over all objects that exists and does not archive yet is switched to archiving instead
  ("Switch archiving on in …"); its schedules stay, and the change is audited as
  `backup_job.updated` with `changes.archive`, like an edit in the job editor. The click uses
  the default capture ways, which need nothing set up in the tenant: Microsoft Graph for
  Microsoft 365 mailboxes, IMAP sync for the other accounts. Journaling and forwarding stay a
  choice in the editor. Without the capture the recommended job is made as before.
- The recommended job never changes a mail job over selected objects; its preview names them
  ("Archiving stays as it is in …"). A mail job over all objects whose capture ways were
  chosen by hand (Microsoft Graph or the IMAP sync switched off, for example journaling only)
  is left as it is, and the preview says so. A new job over all objects is made only when it
  covers something that is in no job yet. The dialog says when the job over all objects archives
  already, the confirmation names the jobs in which archiving was switched on apart from the
  jobs set up, and the preview of a paused job names no schedule.
- The list of mail jobs shows "Switch archiving on" while the installation offers the capture
  and the recommendation would switch an archive on in the mail job over all objects (not for
  tenants with only OneDrives, SharePoint sites or groups, nor for jobs whose capture ways were
  chosen by hand).
- Installation › Prices: a monthly price per mailbox and per GB or TB of stored backups, in
  EUR, CHF, USD or GBP (docs/ARCHITECTURE.md "Mandantenmodell"). Mailboxes are counted as in
  the mailbox usage (a OneDrive does not count twice); storage is the tenant's stored backups,
  deduplicated and compressed, in decimal units (1 GB = 10^9 bytes, 1 TB = 10^12 bytes). Prices
  take at most four decimals; a price left empty is not shown. Provider admins with every
  tenant read them, only the owner changes them, audited as `settings.pricing.updated` with the
  values before and after (`GET` and `PUT /api/v1/settings/pricing`). Tenant users never see
  them.
- Each tenant's overview shows provider admins with every tenant a card "Price per month": what
  the tenant comes to at these prices, one line for the mailboxes and one for the storage, with
  a link to the prices. It appears once a price is set. Restow bills nothing and limits nothing.

### Changed

- Backups that Microsoft Graph or the storage held back no longer count as failed. A Mail &
  SaaS backup that ends, after all its retries, with `graph.throttled`,
  `graph.service_unavailable` or `storage.rate_limited` reads "Held back by the service,
  retried" in amber instead of "Failed" in red (in the objects list "Held back by the service")
  in every view: History, the all-tenants job
  overview, the objects list, the runs of a job, the job page, the recent jobs on the dashboard
  and the run details. It is left out of the failed counts of the statistics and the
  dashboard, does not make the job failing (the run before it stands), does not make a warning
  red or end its acknowledgement, and raises no `backup.failed` alert and no `job.failed`
  webhook. The next scheduled run tries again; an object held back for longer is caught by the
  overdue and readiness rules, which look at the age of the newest backup. A restore, export,
  import or check that a service held back has no next run and stays a failure, with
  `restore.failed` and the like.
- Microsoft Graph: a background job honours a Retry-After of up to 5 minutes (before, waits
  were capped at about a minute, and Exchange refuses a retry before its mailbox concurrency
  penalty is over); a cancelled or expired job still stops at once. Requests from the
  interface keep the one-minute cap.
- Overdue backups (`backup.overdue`): a mailbox member with a schedule of its own is judged by
  that schedule or by the tenant's mail jobs (the most relaxed one), whichever allows longer,
  for that member only; a weekly member
  of a daily job is no longer overdue two days after its backup. An object whose backup has
  started and is still running (up to 21 days, a large first backup) is not overdue; a backup
  that only waits in the queue does not hold the alert back.
- The expiry badge of the central app (Installation › Microsoft multi-tenant app) turns amber
  30 days before the end instead of 60 and red from 7 days, counted in whole calendar days
  (UTC); a source's own app shows the same badge. For a secret from the environment without
  `ENTRA_CLIENT_SECRET_EXPIRES_AT` the page says how to set it. The setup texts and
  docs/MICROSOFT.md say 30 days, 7 days and expired instead of 60 days.
- The job page names the phases of a SharePoint site backup ("Reading the site", "Lists") and
  of the discovery of sites and group mailboxes. The retention notes read "the newest restore
  point of each object is always kept" in the singular.
- Proxmox VE inventory (#58): the size of a guest's first backup ("First backup on <date>:
  <size> stored") and what a follow-up backup adds on average ("Average per follow-up backup:
  +<size> (last N backups)") are shown as text in the guest's row, not only in its tooltip, so
  they can be read and copied.
- Dependencies: better-auth 1.7.14, mailparser 3.14.1, nodemailer 10.3.1, smtp-server 3.21.3,
  msgreader 1.29.0, Biome 2.6.4, Vitest 5.0.5, Vite 8.3.5, React 19.3.1 and, in the release
  pipelines, docker/login-action 4.7.0 (Dependabot #82 to #85). pg-boss 10.4.2 carries a patch
  of Restow's (Fixed, Upgrade Notes). zod 4 (Dependabot #86) is not part of this release.

### Fixed

- Microsoft 365: a mailbox whose account is disabled or has no Exchange Online licence
  (mailbox not provisioned, licence removed, inactive mailbox) no longer fails its backup until
  the next directory sync ("Microsoft rejected the request"). The backup confirms with
  Microsoft that the user exists but has no mailbox, marks the mailbox "Not backed up: account
  disabled" or "Not backed up: no licence" and ends neutral (`graph.mailbox_inactive`): no
  failed count, no red readiness because of age, not overdue, no `backup.failed` alert or
  `job.failed` webhook, existing backups kept. The directory sync sets the same state from its
  mailbox probe. Only Exchange's answer counts: a disabled account whose mailbox Microsoft
  still serves (a shared mailbox, a former employee) is backed up as before. A 401 or 403 is
  never read this way; those stay permission failures. Backups resume right after the
  directory sync that finds the account enabled or licensed again, and the mailbox is not
  reported overdue because of its old backup. A restore into the original mailbox is refused
  with the reason (docs/MICROSOFT.md "Deaktivierte und unlizenzierte Konten").
- Microsoft 365: a OneDrive or SharePoint site that Microsoft locked (HTTP 423
  `resourceLocked`, "Access to this site has been blocked"; Microsoft does this to the OneDrive
  of an unlicensed account) no longer fails every night as "Microsoft rejected the request".
  The backup confirms the lock with one cheap read, marks the object "Not backed up: locked"
  (`graph.object_locked`, neutral, no retries) and the scheduler stops planning it. The
  directory sync's drive probe recognises the same lock and marks a known OneDrive "Not backed
  up: locked" at once, before a backup meets it. A 423 that
  this read does not confirm stays a counted failure with its `backup.failed` alert. A site
  whose libraries all answer 423 ends without a restore point instead of carrying old copies
  forward. The directory sync never turns a locked object active again just because it is
  still listed: it reads each locked drive or site once more and resumes the backup only when
  that read succeeds; otherwise it keeps the lock and reports that the check failed. A 423 on a
  single file stays an item problem (docs/MICROSOFT.md "OneDrive: Sichern und
  Wiederherstellen").
- Job queue: one queued backup of an object whose backup was still running (the next
  scheduled run, "Back up now") blocked the backup queue of every tenant until that backup
  ended, because pg-boss kept offering it first and handed out nothing. Such a job now waits
  for its object's running backup and lets every other backup pass (pg-boss 10.4.2 with
  patches/pg-boss@10.4.2.patch).
- Microsoft 365: a permission an administrator grants to the app after Restow fetched its
  token now takes effect without a new client secret. A token carries the app's permissions as
  they were when it was issued, and Restow kept it until shortly before it expired (up to about
  an hour), so a permission granted in between was refused until then or until a new secret
  was entered. When Graph answers 401 or 403, Restow now fetches a new token once and sends the
  request again, at most once a minute per tenant or source, so a run of refusals (an item the
  app may not read) does not fetch a token each time. Every request refused with the same old
  token is sent again with the new one, not only the first, and refused sub-requests of a
  `$batch` are sent again once as well; a wall clock that stepped back (NTP, VM resume) no
  longer holds back the refresh. A request refused again with the new token fails as before.
  This applies to backups, restores, the directory sync, the archive capture, the group search,
  the connection test and the consent check. A token endpoint that cannot be reached is asked
  twice more (after 1 and 4 seconds, 60 seconds per request) and then fails the run, which
  resumes from its checkpoint, instead of recording every item as failed; the test of an app
  registration still reports it at once.
- Microsoft 365: every `$batch` now sends an identical read only once and gives the answer to
  every caller, also in the retries after 429 and a new token, on top of the unique request
  ids of 0.3.2, so a delta page or a retry that names the same message twice can never repeat
  an id ("Request Id ... has to be unique in a batch"). Writes are never merged.
- Microsoft Graph: a connection broken before Graph answered (reset, refused, a temporary DNS
  failure, a timeout) is retried with backoff for requests that only read, `$batch` of reads
  included, and is not reported as throttling.
- Mailbox backup: a 403 for calendars or contacts (permission missing, an access policy that
  covers mail only) fails that area and keeps the mail of the run, instead of discarding the
  snapshot. A 401 in the middle of a run checkpoints and resumes, instead of abandoning a
  partial first backup. A well-known folder Graph refuses to resolve (400, 403) is treated as
  absent and logged, instead of failing the mailbox before a single folder was read. A stored
  delta link Graph rejects as an invalid sync state (400) leads to a full resync, instead of
  failing on every run. A message Exchange cannot convert to MIME (conversion error, or a
  plain 500 after one more try) is stored as JSON with its attachments, like an oversized one.
  A subfolder deleted while its parent was listed no longer fails the run; it is recorded as a
  failure of the parent, and what the snapshot holds below the parent stays until the parent
  is gone.
- SharePoint: a library or list Graph will not give (400, 501, or a lasting 500 for a list
  template or a library's permissions) is reported as an item failure and keeps its last copy;
  the rest of the site gets its snapshot, instead of the whole site failing; a 500 or 502 for
  a library's contents still fails the job, which resumes from its checkpoint. A resumed site
  counts the item failures of the libraries an earlier attempt finished. A library that is
  gone no longer reads "this user has no OneDrive".
- OneDrive and SharePoint: an item that failed and came through later in the same run (listed
  twice in a delta feed, retried) no longer stays among the failures. Files a host sends
  compressed are no longer taken for truncated downloads. A OneDrive whose drive Graph no
  longer finds (user deleted, retention over) fails as "OneDrive unavailable"
  (`graph.onedrive_unavailable`), permanent and not retried, instead of as an item. Cancelling
  a job during a throttling wait no longer records items as failed.
- Recovery readiness: an object removed from its source (a mailbox deleted in Microsoft 365,
  for example) no longer turns red because its last backup grows old. Nothing backs it up any
  more, and retention always keeps its newest restore point, so it is rated by whether that
  backup restores, without the age reasons ("The latest backup is N days old"), and is never
  overdue. A kept backup that does not restore stays red. The same rating applies in the
  statistics, the objects list, the tenant's overall readiness, the integration API
  (`GET /api/v1/status`, `/objects`, `/users`, `/verify/latest`, where `report.reasons` leaves
  the age out), the `verify.completed` notification and the rating a new check stores. The
  table says "Removed from source, backups kept" instead of "Removed from source"; the report
  page opens with a note "Removed from the source" and lists the age of the kept backup as "Not
  counted: ..." instead of among the findings. An object whose newest backup was never checked
  gets one more check from the weekly verify planner and from a job's verify; after that
  nothing is planned for it.
- IMAP backup: a login the server refuses for now (too many connections for the account, an
  authentication backend that is down, [UNAVAILABLE], [INUSE] or [LIMIT]) is the new transient
  cause `imap.server_limit`, retried by itself, instead of a wrong password; the connection
  test of an IMAP source says "The server temporarily refused the login". [LIMIT], [OVERQUOTA]
  or a quota text on a read is no longer reported as a full mailbox but as `imap.server_limit`
  too: such a download cap fails the folder as a whole and the next run resumes, instead of one
  failure per message (a cap the server reports on a read without such a code or text still
  costs one failure per message). Messages deleted or moved during the backup are not counted as
  failures. A run whose connection dropped too often fails as `imap.connection_lost`
  (transient) instead of "cause not identified".
- IMAP archive capture: a message the server refuses or does not deliver no longer holds back
  its folder or the whole pass; the other messages are captured, and after three passes the
  capture gives up on it. A refused folder costs only that folder for this pass. Folders a
  pass did not reach keep their state, so older mail is no longer skipped after an interrupted
  pass. A limit of the account stops the pass with its state kept. A watch refused with a NO
  on EXAMINE or IDLE is retried after minutes (doubling up to an hour), instead of being taken
  for a server without IDLE for a day.
- Restore: an IMAP restore whose connection drops fails and is retried on a fresh connection,
  where the Message-ID check skips what was already appended, instead of ending "completed"
  with every remaining item failed. A retried SharePoint list restore in "keep both" mode no
  longer adds the items the interrupted attempt added, and a retried contacts restore in that
  mode no longer creates contacts twice. A restore into a mailbox given by address resolves
  the same mailbox the API accepted (through the directory user's address, never an orphaned
  or imported mailbox), so a duplicate address no longer picks another one.
- Jobs: the time limit of a job counts from when the queue handed it out, also while it waits
  for a free slot of its tenant; a job that waited out its time stops before it starts, so no
  retry runs beside a late attempt. A cancel that lands while the attempt starts or fails is
  kept (it was overwritten by "active" or "failed" and retried). A job the reconciler ends for
  good raises the `job.failed` webhook, the bell and the notification rules like any other,
  and its checkpoint is cleared.
- Public demo: the seed no longer fails when Restow queued an object's first backup itself
  after the seed had listed the objects. "Back up now" then answered `already_queued`, the
  seed counted the object as failed, the nightly reset left `web` down and the demo kept
  showing its "being reset" page. The seed now waits for the backup that is already queued.
- "Remove from Restow" no longer says file restore stops offering the backups of a removed
  machine: since 0.4.6 its page offers their restore until they are deleted.
- The licence page no longer lists sign-in with Microsoft among what Business unlocks; it is
  still experimental and off by default.

### Security

- ip-address 10.7.5 (from 10.7.2), a transitive dependency through socks, resolves a moderate
  advisory reported by Dependabot. socks comes with the IMAP library imapflow and is used only
  for connections through a SOCKS proxy, which Restow does not configure.
- seroval 1.7.5 (from 1.6.7, through the TanStack router) resolves GHSA-7rv5-mrxv-xcr9,
  GHSA-wp97-x4hv-qvhp and further advisories of its deserializer; zod 4.6.7 (from 4.6.5, an
  override for the copy better-auth uses) resolves GHSA-mrhx-c7xc-m3w5 there.
- GHSA-mrhx-c7xc-m3w5 (memory use when validating a large array) also names zod 3, which
  Restow's own request validation uses and for which no fixed 3.x exists. The audit of CI
  ignores this one advisory (`pnpm.auditConfig` in package.json) until 0.4.8 moves Restow to
  zod 4. The request body limit of the api (1 MB on most routes,
  `apps/api/src/middleware/body-limit.ts`) bounds it: a 1 MB array that fails element by
  element costs about 150 MB and a second of the api for that request.

### Upgrade Notes

New images and four database migrations; no new required environment variable, and the
`docker-compose.yml` of 0.4.0 stays.

- Four database migrations run at the api's start; none of them rewrites a table:
  - 0066 adds two nullable columns to `pve_guests` (`excluded_at`, `excluded_by`).
  - 0067 adds the column `settings.pricing` (`jsonb`, default `{}`, no price set).
  - 0068 adds the column `settings.app_secret_alerts` (`jsonb`, default `{}`).
  - 0069 adds five nullable columns to `protected_objects` (`status_reason`, `inactive_since`,
    `inactive_notified_at`, `status_confirmed_at`, `status_confirmed_by`), two check
    constraints and a trigger that keeps them in step with the object's status; it updates
    only the orphaned rows.
- New optional environment variable `ENTRA_CLIENT_SECRET_EXPIRES_AT` (`YYYY-MM-DD`, as Entra
  shows it): a central app whose secret comes from the environment gets expiry reminders only
  with it in `.env` and the api restarted. A certificate needs none; an unreadable value counts
  as unknown.
- Sources connected through their own app before 0.4.7 have no expiry date, so no reminder:
  for a client secret, note the date on the source's page under "Expires"; a certificate gets
  its date when it is entered again.
- Webhooks and notification recipients get the new events (`object.inactive`,
  `object.inactive_many`, `source.app_secret_expiring`, `installation.app_secret_expiring`)
  only once they are ticked in the notification matrix (docs/ARCHITECTURE.md
  "Benachrichtigungsmatrix: welcher Kanal welches Ereignis bekommt"); a bell column that was
  never changed shows them.
- Objects already orphaned before the update count as confirmed (`migration`) and raise no
  notice, so no long amber list appears. Disabled and unlicensed mailboxes, and OneDrives and
  sites that Microsoft locked, that failed every night are recognised by the first directory
  sync or backup after the update (a locked site by its first backup): expect one
  `object.inactive` notice for each object (an unlicensed user often has two, mailbox and
  OneDrive), or one `object.inactive_many` warning for a tenant with many, and confirm them
  under protected objects once they are intended.
- Webhooks and alerts: a backup that Graph or the storage held back (`graph.throttled`,
  `graph.service_unavailable`, `storage.rate_limited`) and a backup that ends neutral for an
  object no longer backed up (`graph.mailbox_inactive`, `graph.object_locked`,
  `config.object_inactive`) raise no `backup.failed` alert and no `job.failed` webhook; the
  overdue rules speak up when no backup gets through. A restore that completed without
  restoring anything while items failed now raises `restore.failed` and `job.failed`, with
  `data.job.status` still `completed`. A job the reconciler ends for good raises `job.failed`.
- Integrations: `GET /api/v1/jobs` keeps the status `failed` for these held-back and neutral
  backups; read `failure.code` (and the object's `statusReason`) and treat them like the
  object's state, not as a failure.
- The counting reads the cause stored with each run, so earlier runs that ended with
  `graph.throttled`, `graph.service_unavailable` or `storage.rate_limited` also read "Held back
  by the service, retried" after the update and leave the failed counts of past periods in the
  statistics and the dashboard. Objects removed from their source are rated without the age of
  their last backup from the update on, without a new check; those whose newest backup was
  never checked are checked once by the next planned check.
- Proxmox VE: no guest is excluded by the update; guests in no job keep counting as "in no
  backup job" until an admin excludes them. restow-pve needs no update in this release (no
  change to the agents or the Proxmox VE plugin); the server withdraws the backups of an
  excluded guest before a node gets them.
- Prices are empty after the update; the price card appears only once the owner enters a price
  under Installation › Prices. Existing mail jobs change only when an administrator applies
  the recommended job, and only where the installation offers `archive.mailboxCapture`.
- Building from source: pg-boss 10.4.2 is patched through `pnpm.patchedDependencies`
  (patches/pg-boss@10.4.2.patch), which `pnpm install` applies; keep the `patches` folder. The
  images carry the patch.
- Rollback to 0.4.6 after the migrations was not tested: take a database backup before the
  update and restore it to go back.

### Known Issues

- The detection of disabled, unlicensed and locked objects was tested against a simulated
  Graph API. An answer of Microsoft that Restow does not recognise as "no mailbox" or as a lock
  stays a counted failure, as before.
- `GET /api/v1/jobs` has no field that sets a held-back or neutral backup apart from a failed
  one; integrations that open tickets from it can read `failure.code`.
- Notification mail sent through a Microsoft 365 app registration does not fetch a new token
  after a refusal: a `Mail.Send` permission granted later takes effect once the cached token
  expires.
- The expiry date of a client secret is not read from Microsoft: without a date entered (under
  Installation, in `ENTRA_CLIENT_SECRET_EXPIRES_AT` or on the source) there is no reminder.
  Sources with an older own secret without an own app (shared client ID) have no date in
  Restow; switch them to an own app or the central app (docs/ENTRA-SETUP.md "Alternative: eine
  eigene App pro Quelle").
- On the Recovery readiness reports list, a filter on the rating matches the stored rating. A
  report stored before the update, or while the object was still at its source, counts the
  backup's age, so such a report of an object removed from its source can be listed under red
  while it reads green. Checks from 0.4.7 on store the rating without the age. The readiness
  history of earlier days does not show the yellow of unconfirmed objects: only the current
  confirmation is stored, not when it was given.
- A message the IMAP archive capture gives up on (after three passes), messages the backfill
  could not read and a well-known mail folder Graph refused to resolve are named in the worker
  log only, not in the interface.
- Excluding a selection of Proxmox VE guests in the inventory sends one request per guest
  (there is no bulk route); when one fails, the guests before it stay excluded and the list
  refreshes.
- Group calendars and conversations were tested against a simulated Graph API, never against a
  real Microsoft 365 tenant (as in 0.4.5).
- IMAP sources with OAuth2 still cannot be created in the API or the interface.
- The known issues of 0.4.4 still apply.

### Verification

Before the tag, on the release branch (0.4.6 plus the 0.4.7 work): lint and typecheck of all
workspaces, the unit and Postgres suites of every package on Postgres 16 (with the Postgres
guard), among them migrations 0066 to 0069 with the trigger and backfill of 0069, the directory
sync and backup tests of disabled, unlicensed and locked objects, the `$batch` and token tests,
the job queue with the pg-boss patch, the guest exclusion, the prices and the recommended job
with the archive; restic-backed tests with restic 0.19, the web DOM tests, the v1 OpenAPI test,
the tests of the CI scripts and the third-party notices. The handling of locked OneDrives and
sites and of disabled and unlicensed accounts was not run against a real Microsoft 365 tenant
before the tag, beyond the production error data that led to it; the guest exclusion was not
run against a real Proxmox VE node.

## [0.4.6] - 2026-10-23

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.6 fixes restoring Proxmox VE containers, which failed on current Proxmox VE for
every restore and every boot test of a container, and stops a new backup chain from being
flagged as a ransomware attack. Removed machines keep their backups browsable until they are
deleted, a requested restore check says it is queued until its result is in, and error texts
open in a card that can be copied. No database migration.

### Breaking Changes

None. The integration API contract stays at 1.6.0.

### Added

- Removed machines (#65): until their backups are deleted, the page of a removed machine offers
  their restore (and nothing else), and the restore points, browsing, the ZIP download and the
  repository key keep working for them, audited as before. The list of removed machines links
  "Restore files". Restoring onto the machine and every other action stay refused (404); once
  the backups are deleted the machine is gone for every reader (docs/AGENT.md).

### Changed

- Error texts behind a badge or a cut-off line (the boot test, the restore check of a VM or
  container on its page and in the recovery readiness table) open on hover or keyboard focus in
  a card with the whole text, selectable and with a Copy button, instead of a browser tooltip.
- A boot test that did not boot shows the node's message under its badge, on the guest's page
  and in the recovery readiness table.
- "Check now" of a VM or container: the row says "Check queued" under the last check, and the
  guest's page above the earlier result, until the result is in; both refresh every few seconds
  meanwhile.
- Dependencies: happy-dom 21.0.4 (tests of the web interface only; Dependabot #78).

### Fixed

- Proxmox VE: restoring a container from Restow failed with `Can't use string ("restow") as a
  HASH ref` on current Proxmox VE, which passes the storage ID to the backup provider's
  container restore before the info hash. Boot tests of containers ("Did not boot") and
  "Restore as a new guest" of containers were affected; VMs were not. The plugin of restow-pve
  accepts both forms; it is installed with the restow-pve update, which reloads the PVE daemons.
- Ransomware detection: the first backup of a container's new backup chain (its repository was
  missing, or reset) was judged against the old chain and flagged as suspicious, since every
  file is new in an empty repository. The baseline now begins with the newest chain. A restore
  point flagged that way before the update stays flagged; mark it as a false alarm.
- The first backup of a container's new backup chain is called "First backup", not
  "Incremental".

### Security

None.

### Upgrade Notes

- No database migration and no new setting.
- Update restow-pve on every Proxmox VE node (the server offers it after its own update; nodes
  update themselves when idle) before relying on container restores or boot tests. Until then,
  container restores keep failing as before; VMs are not affected.
- Container restore points whose boot test reads "Did not boot" from before 0.4.6, or whose
  restore check failed before 0.4.3: run "Boot test now" or "Check now" once the node is
  updated.

### Known Issues

- Group calendars and conversations were tested against a simulated Graph API, never against a
  real Microsoft 365 tenant (as in 0.4.5).
- IMAP sources with OAuth2 still cannot be created in the API or the interface.
- The known issues of 0.4.4 still apply. Restoring from machines removed from Restow, a known
  issue of 0.4.5, is fixed in this release.

### Verification

Before the tag, on the release branch (0.4.5 plus the 0.4.6 fixes): lint and typecheck of all
workspaces, the unit and Postgres suites of every package on Postgres 16 (with the Postgres
guard), restic-backed tests with restic 0.19, the web DOM tests, the Perl tests of the Proxmox VE
plugin (the container restore with and without the storage ID) and the third-party notices.
The release smoke runs in the release pipeline; the container restore fix was not run against
a real Proxmox VE node before the tag.

## [0.4.5] - 2026-10-23

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.5 prepares the licence for paid update periods: keys can carry an update period
and a series, the image knows its release date, and an installation is offered, told about and
allowed to install only the releases its Business or Service Provider key covers. Every key
issued so far is a beta licence and keeps covering every 0.x and 1.x release. Revoked machines
can be removed from Restow, with or without their backups; Microsoft 365 group calendars and
conversations are backed up as protected objects of their own (opt-in); both job lists can
start and stop every job and open a detail panel like VMs & containers. The public demo resets
from a saved template in about a minute. Three database migrations (Upgrade Notes).

### Breaking Changes

None. The integration API contract moves to 1.6.0, additively: `ObjectKind` includes
`group` and the status reports `lastSuccess.groups`; clients that handle object kinds
exhaustively should accept the new value. Licence keys with the new optional members verify
only on 0.4.5 and later (ee/licensing/KEY-FORMAT.md).

### Added

- Licence keys carry update terms (docs/LICENSING.md). The key format `restow-license-v1`
  accepts the optional members `series`, `updates_until` and `kid` and ignores members it does
  not know, so keys the licence server issues later keep verifying; the six members of today
  stay required and keep their rules (`mailbox_limit` unchanged). Every key issued so far is a
  beta licence: it covers every 0.x and 1.x release. A key with `updates_until` covers every
  release made up to the end of that day (UTC). `kid` names the vendor signing key, for a
  rotation without breaking issued keys. The contract for the issuer, with examples, is
  ee/licensing/KEY-FORMAT.md.
- The image carries its release date (`RESTOW_RELEASED_AT`, from the build argument
  `RESTOW_CREATED`, the commit date of the release tag); `GET /api/v1/status` reports it as
  `releasedAt`. Release notes publish the same date in a `released:` line next to the digests.
- The update check marks releases the installed Business or Service Provider key does not
  cover, says so calmly on the Updates page (the installed version keeps working; the newest
  covered version installs as usual) and refuses to install or plan them (409
  `urn:restow:problem:update-not-covered`). The bell and the `update.available` alert rules
  announce only the newest covered release.
- Started by hand, a release the installed Business or Service Provider key does not cover
  stops before its database migrations, with a log line naming the version, the end of the
  update period and the last covered release date; nothing needs to be restored to go back.
  With `RESTOW_RUN_AS_COMMUNITY=1` it starts as Community instead (the modules stay off, no
  data is changed). Never for beta licences, development builds, installations without a key
  or the demo.
- The licence page shows which updates the key includes ("all 1.x (beta license)" or the end of
  the update period) and, from 30 days before the end, a short notice on the same page. A new
  key replaces the active one even while it is in force, of the same edition (a renewal) or
  another; earlier keys stay in the history, and every installation or replacement is audited
  with the key's update terms and whether they cover the running version. A key that does not
  cover the running version is refused (`outside_update_period`).
- Public demo, fast nightly reset (deploy/demo/README.md "Fast reset"): after a full seed
  `deploy/demo/reset.sh` saves a template (a `pg_dump` of the demo database, its roles and a tar
  of every volume the seed writes) keyed by the release, the image ids and `.env`, and restores
  it the following nights instead of seeding: the database is restored next to the running one
  and swapped in, so the demo is offline for about 15 to 25 seconds instead of many minutes. The
  restore moves every system time forward by the template's age (`deploy/demo/seed/sql/
  shift-time.sql`), so the history still ends today and "last backup 12 minutes ago" stays true;
  the audit log, the mail archive and restic's own snapshot times keep their real times, sign-ins
  are removed. A template older than `RESTOW_DEMO_TEMPLATE_MAX_AGE_DAYS` (default 7), a new
  release, new images, a changed `.env` or a failed restore lead to a full seed. Two templates are
  kept, with a free-space check before saving (`RESTOW_DEMO_TEMPLATE_*` settings,
  `RESTOW_DEMO_TEMPLATES=false` switches it off).
- Machines: a revoked machine can be removed from Restow (#65). "Remove from Restow" in its
  danger zone offers "Remove from the list, keep the backups until they expire" (the newest
  backup plus the longest rule of the machine's retention, read as time) or "Delete the machine
  and its backups", with the hostname typed and a recent sign-in. The machine leaves every list,
  picker, dashboard and count and its backup job; its runs, reports and audit entries stay. The
  worker deletes its restic repository (`endpoints/<id>/`) on every target that holds files of it:
  the primary, its copies and retired primaries. Deleting now is refused while a legal hold over
  the tenant or an unresolved suspicious restore point holds the backups, and the worker waits
  for such a hold when the backups expire. Objects the storage still locks (S3 Object Lock, a
  directory's deletion delay) are deferred until their lock runs out, recorded like a refused
  prune and left out of the lock renewal. The machines page lists the removals still pending,
  with the date, the hold or the lock. Every step is audited. Database migration 0064 adds the
  removal state to `endpoints`.
- Machines: an uninstall that waits for a machine that is off now offers "Revoke now", and a
  machine without contact for longer than a configurable number of days (default 30, under Alerts
  of the machine) suggests revoking it, on its page and among what needs attention (#65). The
  machine's detail panel on Inventory shows the suggestion as a state and offers "Revoke now" and,
  once the machine is revoked, "Remove from Restow" as well.
- Repositories: a warning when a directory repository lies on the system disk of the Restow
  server, the disk under the operating system, Docker and the database (a full system disk stops
  everything, as on 16 October 2026). The api recognises it from inside its container by device
  and block device of the path, the installation default and the mounter's shares included; it
  is shown on the Repositories page, in the "Backups land in" line of the job editors and on the
  dashboard's storage tile, where provider admins also see the free space, its trend over the last
  week and when the disk would be full. The api now also watches the system disk for low disk
  space. Nothing is blocked.
- Microsoft 365 group mailboxes as protected objects of their own kind `group` (docs/MICROSOFT.md
  "Gruppenpostfächer"): the calendar and the conversations of Microsoft 365 groups and of the
  groups behind Teams. The directory sync reads `groups/delta` as a second delta stream next to
  the users (a full enumeration on the first and every full sync, only changes in between, its
  delta link stored with the rows), keeps only Microsoft 365 groups and orphans removed ones.
  Group mailboxes are opt-in: the protection rules get a switch "Protect all Microsoft 365
  groups" (`groups`: `selected` by default, or `all`), and single groups can be included in the
  list of protected objects. A mail job with scope "all" covers every protected group, like
  sites. Group mailboxes never count as protected mailboxes.
- Group mailbox backup: the group calendar through the same calendar code as a user's (series
  masters with their exceptions), falling back to the group's `calendarView` and one read per
  series master when Graph refuses the event listing to the app; a calendar Graph refuses
  entirely is a warning on the run, not a failure. Every post of every conversation is stored as
  an RFC 5322 message under `mail/Conversations` (with its file attachments when Graph hands them
  out, otherwise their absence is recorded); only threads with new posts are read again. A group
  that no longer exists fails with the new cause `graph.group_unavailable`. Migration
  `0065_group_mailboxes` (an enum value only).
- Group mailbox restore: the restore explorer lists groups in the "SharePoint & Teams" section
  with the areas "Group calendar" and "Conversations"; download (EML, JSON) and export (EML,
  MBOX, PST) work as for mailboxes. A restore into a user's mailbox brings back events and
  conversations; a restore into the group brings back calendar events only, because Microsoft
  Graph lets no app post into a group conversation (each post is reported as not restorable,
  with the ways that work). Restoring a group is no impersonation. The integration API reports
  `lastSuccess.groups` and `ObjectKind` includes `group` (integration API contract 1.6.0,
  additive; clients that handle object kinds exhaustively should accept the new value), and the
  dashboard lists group calendars and conversations among the last backups. No new Microsoft permission is needed:
  `Group.Read.All` and `Calendars.ReadWrite` were always required.
- Start now and Stop on every row of both job lists (Servers & clients and Mail & SaaS) and in
  the row's "…" menu: one button of a fixed size that says "Start now", "Stop" while the
  job's backups run or wait, and "Stopping…" once asked. Stopping asks first and says what it
  means for the kind of job. New API routes: `POST /api/v1/backup-jobs/:id/cancel` (every
  queued or running backup of a mail, machine, share or copy job in one set-based request;
  audited as `backup_job.run_cancelled` on the job and per machine),
  `POST /api/v1/pve/jobs/:id/run` (a backup of every guest a Proxmox VE job covers, like its
  schedule would, without moving the schedule; `pve.job.run_requested`) and
  `POST /api/v1/pve/jobs/:id/cancel` (`pve.job.cancelled`). For tenant administrators and
  provider roles that may operate, closed in the public demo.
- Detail panels on Inventory and on the job lists, like the one of VMs & containers: a click on
  a row, its name or its state opens it (`?machine=<id>` on Inventory, `?job=<id>` on the job
  lists, so a link opens it). It lists every state, the full error and warning texts of the
  newest backup or failed run in a copyable monospace block (for a machine also the end of the
  log), what needs attention, the restore checks, the key facts, the newest runs and the
  actions.

### Changed

- Dependencies: major update of the translation libraries, i18next 26 and react-i18next
  17 (updated together). Texts, plurals and number and date formats read exactly as
  before in English and German.
- `@azure/msal-node` is no longer a dependency: nothing used it. The Microsoft 365 app
  tokens, the admin consent and the IMAP OAuth2 sign-in use Restow's own token client,
  unchanged.
- Public demo: the health checks of postgres, Dovecot and the api run every 2 to 5 seconds
  instead of every 10 to 15 (with the same grace period), and the full reset stops the old
  project with a 10 second timeout, so a reset waits less for services that are already ready
  or about to be discarded.
- Inventory and the job lists keep their layout like VMs & containers: fixed column widths,
  one row height (loading rows included), one compact state badge per row (the most urgent of
  what applies; green only for a passed restore check), the progress of a running backup beside
  it, one-line cells without tooltips, and action buttons of one size. Columns that do not fit
  a screen give way from the right; the panel has everything.
- "Run now" of a job is called "Start now".

### Fixed

- Public demo: `reset.sh` now reads `RESTOW_DEMO_COMPOSE_FILES` from `deploy/demo/.env` as the
  README always said, not only from its environment, and logs which compose files a run uses.
  A list from `.env` that would publish `web` on every interface (the own-VM override with
  80/443) is used only together with the new `RESTOW_DEMO_PUBLISH_PUBLIC=true`, so a co-hosted
  host whose `.env` carries that line keeps running as before; entries that are not compose
  files in `deploy/demo/` are refused before anything is stopped.
- Restore explorer: a mail message stored as JSON (too large for a plain message) no longer
  shows an empty `<subject>.attachments` folder next to it. Its attachments are restored with
  the message and were never listed; the folder row the backup records for them is now hidden
  from the listing, the folder tree and search as well.
- The job dialog of Proxmox VE: on a phone (390 px) the three restore-point fields stack, so
  "Monatliche Sicherungsstände" no longer runs over the dialog's edge.

### Security

- The setup wizard accepts the Entra tenant for Graph mail only as a tenant id (GUID) or a
  verified domain, as Settings already did; anything else is refused (422) before it can reach
  the token URL. The URL was never open to another host (the value is URL-encoded, the login
  host is fixed), but a value such as `..` changed its path.
- An IMAP OAuth2 secret is refused unless its `tenantId` is a tenant id, a verified domain,
  `common`, `organizations` or `consumers`, and its `tokenEndpoint` is an https URL. Neither the
  API nor the UI creates such secrets yet; the token request will also need the address policy
  of IMAP connections before XOAUTH2 is offered.

### Upgrade Notes

New images and three database migrations; no new required environment variable, and the
`docker-compose.yml` of 0.4.0 stays.

- Three database migrations run at the api's start: 0063 adds three nullable columns to the
  `license` table, 0064 the removal state of a machine to `endpoints` (three nullable columns
  and a partial index over the removals that are due), 0065 the protected object kind `group`
  (an enum value only). None of them rewrites a table.
- Installed licence keys keep working unchanged: every key issued before 0.4.5 is a beta
  licence and covers every 0.x and 1.x release. From now on, an image started with a key that
  does not cover it stops before the migrations and says so in the log;
  `RESTOW_RUN_AS_COMMUNITY=1` starts it as Community instead (docs/LICENSING.md).
- Group mailboxes are opt-in: after the update no group is backed up until the protection
  rules switch "Protect all Microsoft 365 groups" on or single groups are included. The first
  directory sync after the update reads the groups of every Microsoft 365 source once in full.
- Rollback to 0.4.4 after the migrations was not tested: take a database backup before the
  update and restore it to go back.

### Known Issues

- Group calendars and conversations were tested against a simulated Graph API, never against a
  real Microsoft 365 tenant; which calendar reads Graph allows an app on a group can differ by
  tenant (the backup falls back to `calendarView` and reports what it could not read).
- Machines removed from Restow cannot be restored from in the interface while their backups
  are kept until expiry.
- IMAP sources with OAuth2 still cannot be created in the API or the interface.
- The known issues of 0.4.4 still apply.

### Verification

Before the tag, on the release branch (0.4.4 plus the 0.4.5 workstreams): lint and typecheck
of all workspaces, the unit and Postgres suites of every package on Postgres 16 (with the
Postgres guard), the web DOM tests, the v1 OpenAPI test, drizzle-kit without drift, the Go
tests of the agents, the server installer and demo reset tests and the third-party notices.
The release smoke ran on the release branch; no real Microsoft 365 tenant was used before the
tag.

## [0.4.4] - 2026-10-22

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.4 archives mail beyond Exchange journaling (Business): Microsoft 365 mailboxes by
Graph change notifications, IMAP and Google Workspace accounts by IMAP sync with IDLE, and the
copies a mail provider forwards, each with a one-time takeover of the mail already there and
one archived item per mail however many ways captured it. The job editor offers only the
capture ways that fit each kind of mailbox, the archive page shows the capture, the hold
confirmation, ready-made Exchange Online PowerShell commands and the forwarding addresses, and
alerts say when capture stops. The restore explorer opens large mailboxes and OneDrives in
milliseconds instead of seconds to minutes; four database migrations (Upgrade Notes). Mail jobs
that archived before keep doing exactly that after the update: nothing new starts by itself.

### Breaking Changes

None. The integration API contract stays at 1.5.0: its archive status and report count
forwarded copies in their totals, but do not list them as a channel of their own yet. In the
session API, mail jobs carry `archiveCapture` and their members `captureKind`, and the archive
search hides captures a stronger one superseded unless `includeSuperseded=true`; a job that
archives without any capture way for a kind of its mailboxes is refused with 422
`archive_capture_no_way`, which the defaults never cause. The IMAP and Google ways of a job
from before the update may carry `pending: true` (no way chosen yet): the API accepts such a
job until a way is chosen, keeps the marker only where the job had it, and never sets it.

### Added

- Archive capture foundation for mail beyond Exchange journaling (docs/ARCHIVE.md
  "Erfassungswege"). A mail job's archive keeps its capture ways per kind of mail object
  (`archiveCapture` on create, change and read of a mail job: Microsoft 365 by Graph and/or
  journaling, IMAP and Google Workspace by IMAP sync and/or a forwarded copy; the defaults of a
  new job are Graph and IMAP sync, jobs that archived before keep journaling only, see Upgrade
  Notes). A job that archives needs at least one way for every kind of mailbox it
  covers (422 `archive_capture_no_way`). Members and candidates carry `captureKind` (`m365`,
  `google`, `imap`, `imap_microsoft`), and `GET /api/v1/backup-jobs/defaults?kind=mail` names
  the tenant's `mailSourceKinds`.
- Archive page (Business): a notice that can be put away names the mail jobs where Graph or
  IMAP archiving could be switched on, each with a link to the job, and the capture status
  lists the jobs whose IMAP or Google Workspace accounts wait for a capture way
  (`GET /api/v1/archive/capture` returns them as `jobs`).
- Worker: a capture service keeps one stream per archived mailbox and mailbox way, claimed
  across worker processes with `FOR UPDATE SKIP LOCKED` and a lease, reconciled from the mail
  jobs every two minutes without a job row per mail. Pausing a job stops its scheduled backups only;
  capture goes on until archiving or the way is switched off in the job. It idles while the edition does not include
  capture from the mailbox, stops on shutdown and update drain, and pauses a tenant while its
  storage switches targets. New settings `ARCHIVE_CAPTURE_CONCURRENCY` (16),
  `ARCHIVE_CAPTURE_TENANT_CONCURRENCY` (4) and `ARCHIVE_BACKFILL_CONCURRENCY` (4). The `archive`
  queue has a handler: the one-time takeover of a mailbox's existing mail once its stream is live
  (marked as captured late), and archive schedules of older releases make the named mailboxes
  due. The Graph and IMAP ways plug into this framework.
- `GET /api/v1/archive/capture` (state per capture way: availability, streams, how mail is
  noticed, counts of 24 hours and 7 days, takeover progress), `GET /archive/capture/mailboxes`,
  `POST /archive/capture/mailboxes/:objectId/resync` (audited as
  `archive.capture.resync_requested`) and `GET`/`PUT /archive/capture/holds/:sourceId`, the
  confirmation that a retention policy or litigation hold keeps deleted mail in a Microsoft 365
  tenant (audited as `archive.hold.confirmed` and `archive.hold.unconfirmed`).
- Business: new capability `archive.mailboxCapture`; the gated features
  `archive.mailboxCapture` and `archive.smtpCapture` (API `/me` and the worker's new `features`
  extension point). `archive.journalReceiver` also covers forwarded copies.
- Archive capture of Microsoft 365 mailboxes by Graph (docs/MICROSOFT.md "Archiv-Erfassung per
  Graph"): one change notification subscription per archived mailbox (created and renewed in
  `$batch`, at most 20 per request and one request per second and Microsoft tenant; renewed with
  less than a day left; reauthorized, recreated after removal, after expiry and when the Entra app
  changes), immutable message ids, notified mail fetched within minutes (drafts skipped), a delta
  catch-up over every folder and the recoverable deletions with its own state (every
  `ARCHIVE_GRAPH_CATCHUP_MINUTES`, default 360, and at once after a missed notification), and the
  one-time takeover of the existing mail in resumable pages. No new Microsoft permission is
  needed. Without a public HTTPS URL the mailboxes are polled every `ARCHIVE_GRAPH_POLL_MINUTES`
  (default 15) and the capture status names the reason (`graph.notification_url_unavailable`);
  a subscription Microsoft refuses is retried hourly meanwhile (`graph.subscription_failed`).
- Public hooks `POST /api/v1/hooks/graph/notifications` and `/lifecycle` for Graph: the
  validation token is echoed, everything else answered 202; only notifications whose
  `clientState` matches the subscription's stored SHA-256 count, and they only queue a fetch.
  Bodies are limited to 1 MiB, and the hooks answer 404 while the edition does not include
  capture from the mailbox.
- `GET /api/v1/archive/capture/holds` also returns `checks`: read-only Exchange Online and
  Security & Compliance PowerShell commands to check litigation holds and retention policies
  before confirming a hold. Graph v1.0 offers no way to read them (spike result in
  docs/MICROSOFT.md).
- IMAP archiving (Business; docs/IMAP.md "Archivierung"): the capture way `imap_sync` archives an
  IMAP account continuously. Activation records where every folder stands, the one-time takeover
  brings in the mail that was there (resumable, flagged captured late), and every pass reads only
  new mail: STATUS per folder, metadata first, sources only of mail the archive does not hold for
  the account yet. All folders but Drafts; on Gmail and Google Workspace only All Mail, Spam and
  Trash. A changed UIDVALIDITY reads the folder again without archiving anything twice. Up to
  `ARCHIVE_IMAP_IDLE_MAX` (300) accounts per worker are watched with IMAP IDLE, shared between
  worker processes through Postgres locks, with a STATUS round over the other folders every
  `ARCHIVE_IMAP_POLL_MINUTES` (5); other accounts are polled every
  `ARCHIVE_IMAP_LOGIN_POLL_MINUTES` (10). New source setting `archiveIdle` (`auto`, `off`) for
  providers with a tight connection limit. Why an account is polled is shown as
  `imap.idle_unsupported`, `imap.idle_disabled` or `imap.idle_budget`.
- Forwarded copies into the archive (Business; docs/IMAP.md "Weiterleitung"): the receiver takes
  plain copies a provider forwards (Postfix BCC maps, mailcow, Sieve `redirect :copy`, Google
  Workspace routing) as source `smtp_forward`, next to Exchange journal reports. Every IMAP
  account can have its own archive address `archive+<token>@<journal host>`; a copy to it belongs
  to exactly that account, a copy to the tenant's journal address is assigned by its headers and
  `MAIL FROM`. New routes `GET /api/v1/archive/forwarding` (accounts, addresses, copies of the
  last 7 days; issues nothing), `POST /api/v1/archive/forwarding/:objectId/address` (issued once,
  audited `archive.forward.address_created`) and `POST /api/v1/archive/forwarding/:objectId/rotate`
  (audited `archive.forward.address_rotated`, fingerprints only).
- `GET /api/v1/archive/journal` names `firstReportAt`, the first journal report that arrived.
- Release smoke check 13: IMAP archiving with backfill and IDLE, forwarded copies and their
  dedupe against the synced mail, against the Dovecot of check 5.
- Job editor: the archive's capture ways per kind of mailbox in the job (Microsoft 365: Graph and
  Exchange journaling; IMAP and Google Workspace: IMAP archiving and forwarding), each labelled
  as captured at transport or near-time, locked with the edition that has it, at least one per
  kind; IMAP accounts on a Microsoft host get the hint to connect a Microsoft 365 source instead.
- Archive page: capture from the mailboxes (Graph and IMAP archiving: streams, how mail is
  noticed and why a mailbox is checked at intervals, counts, takeover of existing mail), the
  capture per mailbox with a catch-up, and the hold confirmation of each Microsoft 365 source
  with the Exchange Online PowerShell commands that check it. Search and detail name forwarded
  copies, mail captured afterwards and the other ways that captured the same mail again; a
  capture replaced by a stronger one is hidden unless asked for (`includeSuperseded` on
  `GET /api/v1/archive/search`), and the detail links both (`supersededBy`, `captures`).
- Business: Exchange journaling as ready-made Exchange Online PowerShell commands (connector,
  mailbox for undeliverable journal reports, journal rule) and a wait for the first report that
  checks every 5 seconds. Forwarding to the archive: an address per IMAP account (created,
  copied, renewed after a question), its status, and instructions for Postfix and mailcow BCC
  maps, Sieve `redirect :copy` and Google Workspace routing to the tenant's journal address.
- IMAP source page: the archive setting `archiveIdle`, IMAP IDLE (automatic) or checks at
  intervals only, saved at once and locked without the edition that archives from the mailbox.
- Exporting the current archive search leaves out the captures a stronger one superseded, as
  the search does, so the export holds what the search counted; with superseded captures shown,
  the export includes them (`includeSuperseded` in the export's search filter).
- Alerts of the archive capture as `archive.failed` (bell, rules, mail): a mailbox whose capture
  has been in error for more than an hour, an IMAP account whose forwarded copies stopped for
  24 hours while its job wants them, and a journal address without reports for 24 hours, each
  after it received before and once per stretch. The bell and the mail say which of these it
  is and lead to its section of the archive page.

### Changed

- Every archive writer (journal receiver, file import, capture ways) appends through one shared
  path. The original is uploaded before the tenant's chain lock is taken, so a large report no
  longer holds up the other deliveries of the tenant. Mail captured more than once is recognised
  by Message-ID and content: a capture not stronger than what the archive holds becomes a capture
  row on that item instead of a second item, a stronger one names the item it supersedes, and the
  same Message-ID with another body is kept and flagged `message-id-conflict`. Journal reports and
  imported messages are still stored as items of their own.
- The archive record format gains the optional `bodyHash` and `supersedesItemId` and the source
  `smtp_forward` (packages/core archive/FORMAT.md); records written before stay as they are.
- Journal receiver: one SMTP transaction delivers into one tenant's archive; a recipient of a
  second tenant is answered 452 and delivered by the sender separately. The limit per sending IP
  rises from 60 to 600 connections per minute (`JOURNAL_RATE_PER_IP`), and a new limit per
  archive address (`JOURNAL_RATE_PER_ADDRESS`, 300 per minute) answers 451. Mail to the journal
  address that is not a journal report (no `X-MS-Journal-Report` header and not built like one)
  is archived as a forwarded copy with its own headers' envelope instead of as an incomplete
  report.
- Pausing a mail job stops only its scheduled backups; archiving goes on, and the pause
  question says so. The forwarding page counts the accounts of a paused job as wanting their
  forwarded copy. Switching archiving or a capture way off in the editor asks first: new mail
  of these mailboxes is no longer archived from then on, the archive kept so far stays.
- docs/ARCHIVE.md describes the capture ways of 0.4.4; docs/ARCHITECTURE.md describes the
  Graph throttling as it is built (no shared token bucket per source).
- Restore explorer: the restore points of an account load alongside its owner's entry
  instead of after it, one round trip less before a mailbox or OneDrive shows its folders.
- The Proxmox VE job dialog is twice as wide and lays its settings out in two columns from
  tablet width on (name and schedule with the next runs on the left; scope, restore points,
  restore check, boot test and guests on the right), so a job's settings fit on a desktop screen
  without scrolling; on a phone it stays one column at full width.

### Fixed

- Opening the job editor of a job with only IMAP accounts no longer creates the tenant's
  journal address: it is requested only while Exchange journaling is chosen for Microsoft 365
  mailboxes.
- The archive chain could fork when two writers of one tenant stamped their items with the same
  time: the predecessor was taken by time alone. Writers now take the last item in the order the
  chain check walks (time, then id) and stamp their item strictly later.
- Restore explorer: opening a large mailbox or OneDrive no longer takes seconds to minutes
  before its folders show. Every folder listing read all entries of the restore point (every
  message of the mailbox, every file of the OneDrive, with their metadata), twice per request,
  and matched the folders below against them without an index; a folder whose subfolders
  have no entry of their own (the mailbox root with `mail` and `calendar`, a OneDrive root)
  grew with the square of the entries and could time out. The listing now reads the folder's
  children and the folders below it from two new indexes (migration
  `0061_explorer_parent_index`; on a large `manifest_versions` table the update takes longer,
  docs/UPDATING.md): with 120 000 messages and 200 000 files, the mail folder list went from
  2.5 s to 15 ms, the root of the mailbox and of the OneDrive from over a minute to 15 ms,
  and every OneDrive folder from 1.5–2.5 s to about 10 ms. A folder of 50 000 messages lists
  its first page in about 0.5 s (was 1.9 s). Restore points of 0.3.4 and earlier that the
  worker has not converted yet are listed as before.
- Restore explorer: the versions OneDrive kept of a file and the calendar's month view read
  the same indexes instead of every entry of the restore point (130 ms and 260 ms to under
  50 ms for the sizes above).
- Mail preview, attachment download and calendar series: each chunk of the message is read
  from storage with a byte-range request for exactly its bytes instead of downloading its
  whole pack (up to 64 MiB) for every preview; a chunk damaged on every target is still read
  through its whole pack as before. The archive's content check reads the same way.

### Security

None.

### Upgrade Notes

New images and four database migrations; no new required environment variable, and the
`docker-compose.yml` of 0.4.0 stays.

- Migrations 0059 to 0062 run at the api's start: the capture tables, new columns and five
  indexes on `archive_items` and `backup_jobs`, two indexes on `manifest_versions` for the
  restore explorer, and the capture ways of the mail jobs that already archive (below). The indexes are built inside the migration, where writes to the table
  wait; expect about a minute per ten million rows on SSD storage. Count
  `archive_items` and `manifest_versions` beforehand and plan a large installation's update
  outside the backup window (docs/UPDATING.md).
- Capture from the mailbox needs the capability `archive.mailboxCapture`. Capabilities follow
  the license's edition (ee/licensing), so every Business and Service Provider license
  includes it without a new key; the Community build keeps the capture service idle.
- Mail jobs that archive keep doing exactly what they did before the update: migration 0062
  gives each of them Exchange journaling only for Microsoft 365 mailboxes and no capture way
  yet for IMAP and Google Workspace accounts (marked as waiting for a choice), so no capture
  and no takeover of existing mail starts by itself. An administrator switches Graph or IMAP
  archiving on in the job; the job editor says at the IMAP card that no way is chosen yet, the
  archive page names the jobs where a way could be switched on (with a notice that can be put
  away, Business only), and the capture status lists the jobs waiting for a choice. Edits that
  do not touch the ways (name, schedule) save as before. Jobs created after the update, and a
  job that switches archiving on, start with the defaults: Graph for Microsoft 365 mailboxes,
  IMAP sync for IMAP and Google Workspace accounts, each with a one-time takeover of the mail
  already in the mailbox (marked as captured late).
- Graph capture is notified of new mail only when the installation's public URL is `https://`
  on port 443 and reachable from Microsoft (`/api/v1/hooks/graph/*`; a reverse proxy of your
  own must pass it through, with at most 1 MiB per request). Otherwise every mailbox is polled
  every `ARCHIVE_GRAPH_POLL_MINUTES` (15) and the capture status says why. No new Microsoft
  permission is needed.
- IMAP archiving keeps one connection per account open (IDLE) where the server offers it.
  For providers with a tight connection limit, set the source to "Check at intervals only"
  (`archiveIdle: "off"`).
- New optional settings: the journal receiver's `JOURNAL_RATE_PER_IP` (now 600 per minute,
  was a fixed 60) and `JOURNAL_RATE_PER_ADDRESS` (300), and the capture's
  `ARCHIVE_CAPTURE_CONCURRENCY`, `ARCHIVE_CAPTURE_TENANT_CONCURRENCY`,
  `ARCHIVE_BACKFILL_CONCURRENCY`, `ARCHIVE_GRAPH_CATCHUP_MINUTES`,
  `ARCHIVE_GRAPH_POLL_MINUTES`, `ARCHIVE_IMAP_IDLE_MAX`, `ARCHIVE_IMAP_POLL_MINUTES` and
  `ARCHIVE_IMAP_LOGIN_POLL_MINUTES` (`.env.example`).
- Rollback to 0.4.3 after the migrations was not tested: take a database backup before the
  update and restore it to go back.

### Known Issues

- Graph capture was tested against a simulated Graph API, IMAP archiving against a simulated
  IMAP server and the Dovecot of the release smoke, forwarding against the receiver itself;
  never against a real Microsoft 365 or Google Workspace tenant, Postfix, mailcow or hoster.
- Holds in a Microsoft 365 tenant are not detected: Graph v1.0 offers no way to read them, so
  an administrator confirms them per source. Of the Recoverable Items only the deletions
  folder is read; mail purged before Restow fetched it can be missing. Graph cannot export
  mail over about 150 MB; such mail is logged, not archived.
- The receiver does not check the sender (SPF), and its limits count per api process.
- IMAP sources with OAuth2 still cannot be created in the API or the interface, so a Google
  Workspace account is recognised by its host or folder list only.
- The integration API's archive status and report do not list forwarded copies as a channel
  of their own (see Breaking Changes).
- The known issues of 0.4.3 still apply.

### Verification

Before the tag, on the release branch (0.4.3 plus the 0.4.4 workstreams): lint and typecheck
of all workspaces, the unit and Postgres suites of every package on Postgres 16 (with the
Postgres guard), the web DOM tests on happy-dom including the layout-width and green-is-proof
checks, the v1 OpenAPI test, drizzle-kit without drift, gofmt, go vet and the Go tests of the
agents, the Perl tests of the Proxmox VE plugin, the server installer and demo reset tests,
shellcheck, the CI script tests, the smoke runner's unit tests and the third-party notices.
The release smoke, including the new check of the archive capture against Dovecot, runs in
the release pipeline; no real Microsoft 365 tenant, Google Workspace or mail provider was used
before the tag.

## [0.4.3] - 2026-10-22

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.3 stops a locked repository from failing a Proxmox VE restore check (it is
postponed and, if the lock stays, reads "Could not check" in amber with who holds the lock)
and tidies VMs & containers up into tabs with search, filters, a detail panel and tables
that no longer jump while backups run. Proxmox VE nodes and agents follow a server update
even when its announcement went unanswered, "Update nodes and agents now" starts that step
by hand, and restow-pve restarts the PVE daemons after it updates itself. No database
migration; nodes still on restow-pve 0.4.1 need one update by hand (Upgrade Notes).

### Breaking Changes

None. The integration API contract stays at 1.5.0. In the session API, a Proxmox VE guest's
`lastVerify.state` can be `yellow` (with `notChecked`) and a node carries `offeredVersion`
and `outdated`; both are additive.

### Added

- Updates tab: **Update nodes and agents now** on the card of nodes and agents. When the
  server runs a newer release than its Proxmox VE nodes and agents but no update led into the
  step where they follow it (an update by hand, or one whose announcement went unanswered),
  an administrator with every tenant starts that step: new runs pause for at most 15 minutes,
  reachable nodes and agents install the release when idle, and the pause ends once they are
  done (`POST /api/v1/updates/fleet/update-now`, audited as `update.fleet_started` with
  `manual: true`). Outside an update, nodes and agents that are behind show as "Update
  available".
- Proxmox VE inventory (`GET /api/v1/pve`): every node carries `offeredVersion` (the
  restow-pve release the server offers) and `outdated` next to its `helperVersion`.
- Releases publish the two images of the public demo as well (`restow-demo-seed` and
  `restow-demo-dovecot`, amd64 and arm64, signed, with SBOMs and the release's tags), and
  `deploy/demo/reset.sh` can follow a channel or a fixed version (`RESTOW_DEMO_FOLLOW` in
  `deploy/demo/.env`): the nightly reset pulls the images of one release and stops before it
  changes anything when they do not match or a pull fails (deploy/demo/README.md).

### Changed

- **VMs & containers** is tidied up into three tabs with counts: Guests (the default), Backup
  jobs and Nodes. The note that the Proxmox VE host itself is not backed up is one line on the
  Nodes tab and can be hidden. The Nodes tab shows each node's heartbeat, its restow-pve
  version with "Update to …" when the server offers a newer release (`outdated`), its Proxmox VE version, how many
  guests it has, its queue and its problems; queue control and revoking are in the row menu.
- The guests table has a search over ID and name, filters by node, kind (VM or container),
  backup job (also "No backup job") and state, a "Problems only" button (failed, warnings or
  gaps, a restore check that failed or could not run, waiting for a disconnected or paused
  node, not backed up), sortable columns (ID, name, node, last backup, backup size, state), pages of
  25 to 250 guests and the count of what the filters leave. Tab, search, filters, order,
  page and the open guest live in the address, so a link opens the same view.
- A guest's row shows one state badge, chosen by priority, with a small progress bar while
  its backup runs or "+N" for further problems. Clicking the row (or its name) opens a detail
  panel with every state, the complete error and warnings of the last run in a scrollable,
  copyable block, the restore check with what it found (or, when a locked repository kept it
  out, who holds the lock, amber), the backup sizes, the backup job, the
  newest runs and the actions (back up now, stop, withdraw, check now, open the guest page).
- The Backup column says how large a guest's first (full) backup was and what the last
  follow-up added, for example "First: 32 GB on Oct 3 · Last: +210 MB"; the detail panel
  shows the new data of each of the last 30 backups as small bars (#58).
- The README screenshots show 0.4.2, with two new views (the mail archive and a server).
- Development: the web tests run on happy-dom 21.

### Fixed

- Proxmox VE: right after a container backup, the new restore check often failed with
  `restic check failed (exit code 11) the "unlock" command can be used to remove stale locks`
  and the guest showed a red "Restore check failed", although the check never ran: another
  run (usually the guest's own backup, whose lock a cancel or an API restart had left behind)
  held the repository's lock. A check a lock keeps out is no longer a failed check: it is
  tried again ten minutes later, the previous result standing, and after two hours the
  restore point reads "Could not check: repository locked" (yellow, attention, never red or
  green) with restic's report of who holds the lock. The worker removes stale restic locks
  before the check and before retention, restic waits up to two minutes for a lock during the
  check and up to 15 minutes during the container backup (restow-pve), a guest is not checked
  while a run of it is going or its node took on a backup of it, and a new restore point is
  checked two minutes after its commit at the earliest. A cancelled or ended run may still
  delete its own restic lock (every other request of it is refused and audited). A failed
  check keeps restic's explaining lines, not only its last one. No database migration.
- Updates: announcing an update could report "The updater is not running" although the
  updater accepted it a few seconds later. The api waited 5 seconds for an answer while the
  updater checks Docker, the Compose configuration, the disk space and the running version
  first (5 to 12 seconds on real installations). The update then ran without the pause of new
  runs, without the `update.scheduled` audit entry and without the step in which Proxmox VE
  nodes and agents follow the server, so they stayed on the old release. The api now waits up
  to a minute for the announcement (30 seconds for cancelling, dismissing, restarts and
  deleting a dump); when the answer is still lost it reads the updater's state again and
  treats the update as accepted when the updater shows it. The pause is lifted only on a
  clear refusal or an idle updater, and "Start now" after waiting for runs no longer sends a
  false failure notification. The updater answers faster: it checks once per announcement
  and reuses the measured database and image sizes of the last ten minutes (the run's first
  step measures again). The Updates tab reads the state again after a failed announcement
  and says it is checking whether the update was accepted instead of "not running".
- Updates: the Updates tab could say "The updater is not running" for a few seconds every now
  and then. When the updater's check of the last 30 seconds had expired, it checked again
  before it answered (several short-lived helper containers), which could take longer than
  the 5 seconds the api waits for the state, and the api then remembered "no updater" for
  8 seconds. The updater now answers at once with its last check and checks again in the
  background (an update still checks anew before it starts), and a plain state read that
  times out keeps the updater's last state for up to 30 seconds after its last answer.
- Proxmox VE: after a self-update (automatic, "update now" or `restow-pve update`) the PVE
  daemons kept the old storage plugin loaded until they restarted. restow-pve now restarts
  pvedaemon, pveproxy, pvestatd and pvescheduler like the installer does (`systemctl
  reload-or-restart` on the running ones; a failure is logged and does not undo the update).
  `restow-pve update` also restarts the running restow-pve service, so the node reports the
  new release with its next heartbeat. A node that an older restow-pve updated restarts the
  daemons once by itself (it remembers the plugin files it restarted them for).
- VMs & containers no longer jumps while backups run: the guest and job tables keep fixed
  column widths and one row height (loading rows included), long texts are cut to one line
  instead of wrapping, the progress has a reserved slot, and "Back up now", "Stop",
  "Withdraw" and "Stopping…" share one button size. Error texts no longer appear in red under
  a guest's row, and warnings no longer only in a tooltip.
- Demo: during the nightly reset the demo shows a short page in English and German that
  reloads every minute, instead of a 502. After signing in, the overview opens on a customer
  tenant instead of the empty provider organization, and the simulated machines report the
  running release as their agent version instead of 0.2.1.

### Security

None.

### Upgrade Notes

New image, no database migration, no new required environment variables, and the
`docker-compose.yml` of 0.4.0 stays.

- Proxmox VE nodes should run restow-pve 0.4.3: it waits for the server's repository lock
  during a container backup and restarts the PVE daemons after it updates itself. Nodes on
  restow-pve 0.4.2 install it with the step after the server update (or "Update nodes and
  agents now"). Nodes on restow-pve 0.4.1 ignore "update now" and that step; they update with
  their own check (two minutes after the service starts, then every six hours), or by hand
  once no backup or restore runs on the node:
  `/opt/restow-pve/bin/restow-pve update`, then
  `systemctl restart restow-pve pvedaemon pvestatd pveproxy pvescheduler`. From 0.4.3 on
  restow-pve restarts the daemons itself; a node that an older release updated does it once
  after the new release starts.
- Restore checks that a locked repository failed before the update stay red until the next
  check of the guest ("Check now" on the guest or VMs & containers).
- Demo hosts: the demo images are now published with every release; to let the demo follow
  them, set `RESTOW_DEMO_FOLLOW` as deploy/demo/README.md describes.
- Rollback: 0.4.2 starts on the same database. It shows a restore point that could not be
  checked as unchecked.

### Known Issues

- The new parts were tested against a simulated Proxmox VE API and S3 store only, never
  against a real Proxmox VE cluster or S3 provider.
- The redesigned VMs & containers page was tested with DOM tests, not visually in a browser
  with thousands of guests.
- The known issues of 0.4.2 still apply, except the file share repository healing, which
  comes later.

### Verification

Before the tag, on the release branch (main plus the 0.4.3 workstreams): lint and typecheck
of all workspaces, the unit and Postgres suites of every package on Postgres 16 (with the
Postgres guard), the web DOM tests on happy-dom 21 including the layout-width and
green-is-proof checks, the v1 OpenAPI test, gofmt, go vet and the Go tests of the agents,
the Perl tests of the Proxmox VE plugin, the server installer and demo reset tests, and
shellcheck. The release smoke runs in the release pipeline; no real Proxmox VE cluster or S3
provider was used before the tag.

## [0.4.2] - 2026-10-21

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.2 stops a running backup from the web app (Proxmox VE, servers and clients,
file shares) and lets Proxmox VE nodes and agents follow a server update before new runs
start. A container whose repository went missing after a storage change begins a new
backup chain instead of failing, and a storage "move" now copies the restic repositories
of containers, machines and file shares. Every new Proxmox VE restore point is checked
within minutes of its backup. The storage check tells a pack it could not read for the
moment (a transfer or permission error) from a damaged one. The restore explorer lists one
entry per person and shows a mailbox's calendar by month; the mail job editor asks first
whether a job backs up, archives or both. The installation has a time zone of its own, and
`restow-agent update` installs the offered agent release at once. Six database migrations.

### Breaking Changes

None. The public API's `storageIntegrity.state` has the new value `unreadable` (integration
API contract 1.5.0, additive); clients that handle its values exhaustively should accept
it. "Keep existing backups where they are" is refused while containers or file shares have
restic repositories (see Fixed and Upgrade Notes).

### Added

- Proxmox VE: "Reset repository" for a container (guest page, danger zone): the guest's name
  typed, a recent sign-in, audited (`pve.repository.reset`). Its restore points become
  unavailable at once and the next backup begins a new chain
  (`POST /api/v1/pve/guests/:id/repository/reset`).
- Where backups land: `GET /api/v1/storage/destination` names the tenant's effective primary
  repository. The guest page and its new "Back up now" dialog, the PVE job and connect dialogs,
  a machine's and a file share's page and the job editors show it; the installation default on
  the server's local disk is highlighted. The Repositories section and the dialogs that add PVE
  nodes, machines and file shares warn "Backups land on the server's own disk" when the primary
  is a directory on a disk of the server itself (not a network share).
- Proxmox VE: every new restore point is checked within minutes of its backup, a bounded
  number per pass, besides the weekly check of every guest. Installation › Proxmox VE has the
  setting "Check every new restore point right after the backup" (on by default;
  `GET/PUT /api/v1/settings/pve`). One database migration.
- Proxmox VE in Recovery readiness: "Check now" per guest and "Check all unverified"
  (`POST /api/v1/pve/guests/:id/verify`, `POST /api/v1/pve/verify-unverified`); the footer
  names the Microsoft 365 schedule as such and says how VMs and containers are checked.
- Proxmox VE backup jobs take the cadences of a mail job: every few hours, daily, on chosen
  weekdays, monthly or a cron expression (not more often than hourly).
- The Restow server's own VM: found by its SMBIOS UUID (restow-pve 0.4.2 reports it with the
  inventory) or marked by an admin on the guest's page. It is marked in the lists and the job
  editor, no job backs it up, and "Back up now" and putting it into a job need a confirmation
  that names the self-backup risk (docs/PVE.md, "The Restow server's own VM").
- Stop a backup from the web app, without SSH on the node. Proxmox VE: **Stop** in the VMs &
  containers table, on the guest's page and in the run drawer withdraws a queued backup at once
  and stops a running one: restow-pve now keeps its heartbeat going while a backup runs, gets
  the cancel order with it and stops the vzdump task through the PVE API (a backup started in
  PVE: its provider). The run ends **cancelled**, not failed, and shows "Cancelled by <user>".
  Per node: **Pause queue** (no new backup starts until resumed) and **Cancel all queued**,
  also for the whole tenant. Servers and clients: **Stop backup** on the machine's page and in
  the run drawer; the agent stops restic cleanly with its next heartbeat (every minute while
  it backs up). Runs of file shares can now be cancelled from the run drawer as well (Microsoft
  365 and IMAP runs already could). Every stop asks first and is audited.
- Nodes and agents follow a server update: after the server runs the new release, new runs
  stay paused while Proxmox VE nodes and agents install it (they are idle then), until every
  reachable one reports it or 15 minutes have passed. The Updates tab shows their progress and,
  for the ones not reached, the command for an update by hand. **Update to <version>** on a
  node and on a machine asks for the update at any time.
- Updates can be planned for a chosen date and time (in the installation's time zone) besides
  the lead times from now; nothing pauses before, and everyone sees a notice from a day before.
- `restow-agent update` on a machine, like `restow-pve update` on a node: it installs the
  release the server offers right away, through the same signed download as the automatic
  self-update, restarts the service and says what it did; while a backup runs it refuses and the
  agent updates itself once idle. The Updates tab names it for agents that were not reached
  (and the service restart for agents before 0.4.2).
- The installation has a time zone of its own: chosen in the setup wizard (the browser's zone
  preselected) and changed by an owner under Installation › Server & operation › Server, with
  a searchable list of zones. Planned updates are read in it and a new tenant starts with it.
  Without a choice, `RESTOW_TIME_ZONE`, then `TZ`, then Europe/Berlin apply as before.
- When an update is available, the version in the sidebar becomes a highlighted, gently
  pulsing **Update to <version> available** that leads to Installation › Updates (for those
  who may install updates; no animation with reduced motion).
- Restore explorer: a mailbox's calendar has a month view, day by day across all its calendars
  or one, and a series in the list opens onto its occurrences, derived from the stored pattern
  with the changed occurrences in place (new `GET /api/v1/snapshots/:id/calendar`, audited as
  `snapshot.calendar.read`).
- Restore explorer: one entry per person. A person's mailbox, OneDrive and IMAP account are
  grouped; the second column shows Mail, Calendar, Contacts and OneDrive, each with its own
  restore points. SharePoint and Teams sites have a section of their own, an orphaned OneDrive
  is listed under its owner's name as "Account deleted". The list comes a page at a time from
  the new `GET /api/v1/snapshots/people` (keyset paging, search over names, addresses and
  account ids, type filter, all in the database), so tenants with 10,000+ people never load
  everyone at once. The snapshot objects carry `ownerKey` and `ownerName`.
- Mail job editor: the first question is what the job should do, back up, archive or both
  (both is the default for a new job). While it archives, the editor names the capture
  (Exchange journaling) with the way to its setup and suggests backing up every 8 hours;
  backing up alone names the gap between two runs.

### Changed

- A red restore check of a guest shows the error it found (for example restic's) in the guest
  list, Recovery readiness and on the guest page, instead of only "blocks did not match or
  could not be read".
- /virtualization: the State column keeps its width and height while a backup reports
  progress; long messages are cut, with the whole text in the tooltip.
- Storage integrity: a pack the storage check could not read (a download cut off
  mid-transfer, a reset connection, a timeout, S3 asking to slow down, or denied access) is
  no longer shown or rated as damaged. Recovery readiness › Storage integrity lists it as
  "temporarily unreadable" with the error, how many consecutive checks could not read it,
  and when first and last; every later check reads it first, and "Re-check these packs"
  reads only the flagged packs again. Objects using it are rated "Attention"; they become
  "Not restorable" only when a pack is proven damaged (missing, wrong size or checksum) or
  could not be read in 3 consecutive checks over at least 24 hours. When the packs read
  intact again, the storage finding ends and the object's restore checks rate it again. The
  public API's `storageIntegrity.state` has a new value, `unreadable`.
- A run that was stopped on request is `cancelled` (machines: a new run and task status);
  it raises no failure alert and does not count as the last backup.
- Database: index `protected_objects (tenant_id, user_id)` for a person's objects.
- Restore explorer: calendar events sort by when they start (newest first, or upcoming first)
  instead of by subject, with When, Location and Organizer columns.
- Exchange backup: an event's metadata records its location and the end of a series range.

### Fixed

- Proxmox VE: after the primary repository changed with "keep existing backups where they
  are", every container with an existing repository failed with `repository does not exist`
  (exit 10): the server trusted `repository_ready_at` and never checked the repository was on
  the new primary. Before a backup gets its restic credential the server now checks it (once
  per run). Missing everywhere, a new repository and a new backup chain begin, visible on the
  guest page ("New backup chain started on …: the previous repository was not found at …") and
  in its history, audited as `pve.repository.reinitialized`; the earlier restore points become
  unavailable (no restore, no check, not counted for readiness, skipped by retention). Still on
  a retired target, the backup is refused with a clear message instead. Restores read the
  repository from whichever target holds it. One database migration.
- Storage: "Keep existing backups where they are" and promoting a copy are refused
  (`storage-switch-blocked-by-repositories`; the dialog offers "keep" disabled) while
  containers or file shares have restic repositories, which only "move" takes along.
- Storage: a "move" now copies the restic repositories of containers, machines and file shares
  (from the target that holds each one), verified by size and by SHA-256 like packs, waits for
  running container backups and file share runs before it switches, and retention of
  containers and file shares waits for it. It also copies the manifests of VM and container
  restore points, which it treated as pruned before. A retired location is no longer removable
  while it alone holds a container's or file share's repository.
- Proxmox VE backups ended with "TASK WARNINGS: 1" and restow-pve reported them as failed
  although the restore point was committed: restow-pve asks vzdump for no notes any more, the
  storage plugin takes a notes update as a no-op, and a backup vzdump ends with warnings after
  its restore point was committed counts as "Succeeded with warnings".
- restow-pve's late task result was refused with "404 Task not found" once the server had
  closed the task (by the run's own end, the worker, or its expiry during an outage): the
  server takes it and settles the run (a committed restore point always counts as succeeded),
  a task whose run is still open no longer expires, and restow-pve keeps a result the server
  could not take and sends it again with the next heartbeat instead of losing it.
- The storage check read each pack once: a download that broke off mid-transfer (Node's
  "aborted", which the S3 client does not retry) made a ~65 MB pack "unreadable", the page
  said "2 packs are damaged … No intact copy exists in any repository", and the mailbox was
  rated "Not restorable" although a restore check read 20 of 20 items back byte-exact. The
  check now reads a pack again after a transfer error, whole, up to 3 times (2 s and 8 s
  apart), hashing as it streams into a buffer of the pack's recorded size. Reads from S3
  (restores and restore checks included) resume a body that breaks off from the first
  missing byte, pinned to the object's ETag.
- The maintenance and update banner covered the top of pages that size themselves to the
  window: the layout now accounts for the banner's height, also when it wraps to several
  lines.
- The update progress said "Downloading {image}" (and "{file}", "{services}"): those steps
  now name the version instead of a placeholder the updater never fills.
- Switching the tenant on a job's page opens the jobs of that kind in the new tenant instead of
  saying that the job does not exist; any detail page gives way to its list.

### Security

None.

### Upgrade Notes

New image and six database migrations, which run in seconds whatever the size of the
installation:

- `0053_pve_repository_chains`: a container's new backup chains
  (`pve_guests.repository_chains`) and `pve_snapshots.unavailable_at`.
- `0054_pve_runs_042`: the Restow server's own VM (`pve_guests.restow_server_detected`,
  `restow_server_flagged`, `self_backup_confirmed_at`), `pve_snapshots.verify_requested_at`
  and the installation's Proxmox VE settings (`settings.pve_settings`).
- `0055_pack_read_failures`: a new, empty table. Packs an earlier storage check reported
  unreadable count as temporarily unreadable after the update and are read again first by
  the next check; no full check is needed.
- `0056_cancel_and_fleet_update`: cancel requests and `cancelled` states for tasks and runs, a
  node's paused queue, "update now" for nodes and machines, the phase `fleet` of the job-start
  pause, `settings.planned_update`.
- `0057_explorer_people`: an index on the protected objects of a person in a tenant, for the
  restore explorer's list of people.
- `0058_installation_time_zone`: `settings.time_zone`. An existing installation has no time
  zone of its own after the update: `RESTOW_TIME_ZONE`, else `TZ`, else Europe/Berlin applies
  until an owner chooses one under Installation › Server & operation › Server
  (docs/UPDATING.md, "The installation's time zone").

No new required environment variables, and the `docker-compose.yml` of 0.4.0 stays.

- Proxmox VE nodes should run restow-pve 0.4.2: it reports the Restow server's own VM, keeps
  its heartbeat going while a backup runs (for Stop and the progress) and no longer reports
  backups with "TASK WARNINGS" as failed. The fleet update after the server update installs
  it on every reachable node; the Updates tab names the command for the others.
- Stopping a running backup needs restow-pve 0.4.2 on the node and agent 0.4.2 on the machine;
  an older node ends a cancelled backup at its next upload (the server refuses it), an older
  agent finishes it. Both update themselves with this release.
- "Keep existing backups where they are" (and promoting a copy) is refused while containers
  or file shares have restic repositories; change the primary repository with "move", which
  now takes them along.
- Storage check reports from before 0.4.2 are read again: packs they listed as unreadable
  count as temporarily unreadable, not damaged, and the next check reads them first. An
  object rated "Not restorable" only because of such a pack is rated "Attention" until that
  check.
- Integration API contract 1.5.0 (additive): `storageIntegrity.state` can be `unreadable`.
- Rollback: the migrations only add a table, columns, indexes and enum values and widen a
  check; 0.4.1 starts with them, but runs and tasks in the state `cancelled` are unknown to
  it.

### Known Issues

- A file share whose repository went missing after a storage change is not yet healed the
  way a container's is (a new backup chain); this comes in 0.4.3.
- The fix for the maintenance and update banner covering the top of window-sized pages was
  not verified visually in a browser.
- The new parts were tested against a simulated Proxmox VE API, S3 store and Microsoft
  Graph API only, never against a real Proxmox VE cluster, S3 provider or Microsoft 365
  tenant.
- The restore explorer's list of people groups the tenant's protected objects in the
  database for every page it serves; that is fine up to about 10,000 people per tenant and
  slower beyond.
- The known issues of 0.4.1 still apply.

### Verification

Before the tag, on the release branch (main plus the 0.4.2 workstreams): lint and typecheck
of all workspaces, the i18n tests, the server installer tests, the v1 OpenAPI test, gofmt, go
vet and the Go tests of the agents, the Perl tests of the Proxmox VE plugin, and the unit and
Postgres suites of every changed package on Postgres 16. The release smoke runs in the
release pipeline; no real Proxmox VE cluster, S3 provider or Microsoft 365 tenant was used
before the tag.

## [0.4.1] - 2026-10-16

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.1 counts the restic repositories of machines, file shares and Proxmox VE
containers in the stored bytes, instead of the chunk store alone, and says when a running
container backup shows no progress because its node runs an older restow-pve. One database
migration.

### Breaking Changes

None. `physicalBytes` of `GET /status` and of `usage` in `GET /storage` now include the
restic repositories (see Fixed); the fields and their types stay.

### Added

None.

### Changed

- Repositories › Usage: the chart is called "Chunk store per day", and its note says that
  the restic repositories keep no history and are not part of the growth.

### Fixed

- Repositories › Usage, the Stored tile of the dashboard, the statistics and `GET /status`
  and `GET /storage` of the API counted only the packs of the chunk store: a tenant with
  10 GB of container backups saw "Stored 10.9 kB" and "0 B backed up". Stored now adds the
  restic repositories of machines, file shares and Proxmox VE containers, and the usage card
  shows how much of it is in the chunk store and how much in restic repositories. The
  deduplication saving, the growth and the chart stay figures of the chunk store, and say
  so; "Protected data" names the sources it does not include instead of "No completed
  backup yet". The dashboard tile lists the repositories on a line of their own instead of
  "0 B backed up".
- The size of a container's restic repository was not recorded. The restic route now
  measures it once at the first upload after the update, then counts every upload and
  deletion, and the worker measures it again after a prune. A view never lists a
  repository (it may live on NFS).
- A running container backup on a node with restow-pve before 0.4.0 showed "No progress
  reported yet" for its whole run. It now says that progress needs restow-pve 0.4.0 on that
  node, which version the node runs, and to update the node.
- restow-pve asked for an update only six hours after it started, so a restarted node kept
  an old version for hours. It now asks two minutes after the start, then every six hours;
  the update still waits until no backup or restore runs.

### Security

None.

### Upgrade Notes

New image and one database migration, `0052_pve_guest_repository_bytes`
(`pve_guests.repository_bytes` and `repository_measured_at`), which runs in seconds. No new
required environment variables, and the `docker-compose.yml` of 0.4.0 stays.

- The repository of a container counts under Stored from its next backup on, of a machine
  or file share as before (from its next backup or retention run); until then it counts as
  zero.
- Nodes pick up restow-pve 0.4.1 by themselves, within two minutes of their next start or
  within six hours, while no backup runs.
- Rollback: the migration only adds two columns; 0.4.0 runs with them.

### Known Issues

- A repository's size has no history: the statistics count the current size of a restic
  repository at every moment of a period since its machine, share or container was added,
  so the growth of Stored there comes from the chunk store only.
- Uploads that finish while the first measurement of a repository lists it may be left out
  until the next prune or retention run measures it again.
- "Protected data" still counts the chunk store's sources only; the logical size of
  restic backups is not added up.
- The known issues of 0.4.0 still apply.

### Verification

Before the tag, on the release branch (main plus the 0.4.1 fixes): lint and typecheck of
all workspaces, the server installer tests (679), gofmt, go vet and the Go tests of the
agents, and the full unit and Postgres suites on Postgres 16: packages/db 195, packages/i18n
273, packages/core 2311 (6 skipped), apps/scheduler 73, apps/api 3816 (5 skipped), apps/web
4124, apps/worker 529, ee/api 247, ee/licensing 59, ee/web 176, ee/worker 5, packages/cli
34, the demo seed 208; 141 Postgres test files, none skipped. A container backup with the
real restic binary checked the size the restic route counted against the repository. The
re-measurement after a prune ran in no test with a real repository. The release smoke runs
in the release pipeline; no Microsoft 365 tenant was used before the tag.

## [0.4.0] - 2026-10-15

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.4.0 backs up SMB and NFS file shares from the server, without an agent on the
file server, and restores them with their permissions. It adds a notification matrix per
channel and event, shows the progress of running Proxmox VE backups, lets an update wait
for or cleanly stop the backups in progress, and moves the database to another disk from
the web interface. It adds immutable backups (S3 Object Lock per repository, a deletion
delay for directories), ransomware detection on every new restore point with a retention
hold while a finding is unresolved, boot tests and file restore (Preview) of Proxmox VE VM
restore points, backup and restore of SharePoint Online sites, agent policies, and file
restore for the restore role. S3 endpoints saved from now on must use HTTPS. Seventeen
database migrations run at start; file share backup and the database move need the 0.4.0
`docker-compose.yml` (run the 0.4.0 installer again after the update, see Upgrade Notes).
SharePoint needs an added permission and a new admin consent per tenant.

### Breaking Changes

Nothing stops working on update: existing compose files, webhooks, notification
recipients, API clients and agents keep working as before. What behaves differently:

- **Notifications follow the matrix.** Every channel (the bell, each webhook, each
  notification recipient) now keeps the events it gets, and an alert rule no longer sends
  an event to a channel whose column has it off. Migration 0038 fills every column with
  exactly what the channel received before, so nothing changes on update. Afterwards:
  - The webhook dialog no longer has an event picker. Choose a webhook's events under
    Integrations › Notifications.
  - A webhook created after the update (in the interface, or through the API without
    `events`) starts with the defaults of its format: a Discord, Slack or Teams webhook
    gets errors and warnings, a signed JSON (`restow`) webhook everything. A rule that
    sends other events to it delivers them only once they are switched on in the matrix.
  - The webhook stream keeps its event names (`job.failed`, `job.completed`,
    `verify.completed`) and payloads. `backup.succeeded` is the matrix's name for what the
    stream calls `job.completed` (an alias, not a rename); a webhook subscribed to
    `job.completed` keeps getting it. `events` on create and update still means the
    subscribed stream events; the session API also returns the webhook's column as
    `notifyEvents`.
  - The four flags of a tenant's notification recipients (`notify_job_failures`,
    `notify_weekly_report`, `notify_readiness_red`, `notify_license_updates`) are replaced
    by an event list. The tenant API still accepts and returns `categories`; a recipient
    now also carries `events`. "Licence and update notices" never sent anything and is no
    longer returned. Only scripts that read these columns from the database directly need
    a change.
- **New installations start the mounter.** `install.sh` now starts the mounter (compose
  profile `mounts`, it holds the Docker socket) by default, because file share backup runs
  through it. Scripted installations that do not want it pass `--no-mounter` (or
  `--without-mounter`). Running the installer again on an existing installation keeps that
  installation's choice.
- **Installer guard.** Once the database was moved to another disk, `install.sh` refuses
  (exit code 8, nothing changed) to put in place or start a `docker-compose.yml` that does
  not read `RESTOW_POSTGRES_DATA` from `.env`, so an older release file cannot start the
  stack without its database.
- **Building from source needs Node.js 22.12 or newer** (`engines` in `package.json`;
  commander 15 requires it). The Docker images run on `node:22-slim` as before; nothing
  changes for Docker installations.

### Added

Unless marked otherwise, everything below is part of every edition (the Community core).

#### File shares (SMB and NFS)

- **File share backup**, in the menu next to VMs & containers. Restow mounts an SMB share
  (Windows Server, Samba, a NAS) or an NFS export read-only for the length of one run, in
  a short-lived runner container started by the mounter, and backs it up with restic into
  a repository of its own (`file-shares/<share id>/` on the tenant's primary repository).
  No agent on the file server, and the api and the worker are never restarted. NTFS
  permissions (and NFSv4 or POSIX ACLs, best effort) are kept in each restore point. Open,
  unreadable and offline files are skipped and listed in the run, which then ends "with
  warnings". SMB 2.1 to 3.1.1; SMB1 and NTLMv1 are refused. Requirements (the mounter, the
  `cifs` module or the NFS client on the Docker host, the ports, the account) are in
  docs/FILESHARES.md.
- **Add file share** tests the connection and whether permissions are readable; the
  password is sealed with the tenant key and never shown again. Backup jobs of the kind
  **File shares**: schedule (at most hourly), folders, file types to skip, retention
  (daily, weekly, monthly). Tenant admins manage their own shares; a share on a private or
  loopback address needs a provider admin's approval or the installation switch **Tenants
  may use private networks**.
- **Restore** from a restore point (browse, search, versions): download as ZIP, restore to
  a new folder, to the original location (overwrite, keep both, skip) or into another
  share, with permissions where the target allows it. Restores into a share need **Allow
  restore to this share** on it (off by default).
- **Restore checks**: every new restore point is checked by reading up to 20 sampled
  files back and comparing them, and the repository gets a weekly `restic check` of 5 % of
  its data; Recovery readiness rates a share by its newest restore point. A restore check
  of a restore point without samples (every file changed in the hour before the run) rates
  yellow and says why.
- **Copy jobs**: on a schedule, the newest restore point of share A that passed its restore
  check is written into a folder of share B, in mode `overwrite` or `mirror` (mirror
  deletes only inside that folder; refused into a share root or the source share, and
  stopped when the restore point has fewer than half the files of the last copy). A copy
  job keeps no versions and is labelled as not being a backup.
- **Budgets** per share, per tenant and as a default (off by default; provider admins): a
  warning at 80 %, no new backups at 100 %.
- File shares count in the status tab, the start page, Recovery readiness, warnings,
  History, the statistics and the provider view, with the alerts
  `file_share_backup_failed` and `file_shares_without_job`.
- **Enable network shares** (Installation › Default repository & network shares, and the
  notice on the File shares pages) starts the mounter of an existing installation through
  the opt-in updater, for the provider owner, with a recent sign-in and an audit entry.
  File share runners, on the same page, sets how many runs go at a time and the memory per
  run.

#### Immutable backups

- **Immutability per repository**, on each repository's card (Repositories › **Change
  immutability**), off until an administrator turns it on. What is locked: packs,
  committed manifests and wrapped keys of the chunk store (Microsoft 365, IMAP, Proxmox VE
  disks) and the `data/`, `snapshots/`, `keys/` and `config` objects of every restic
  repository (machines, file shares, Proxmox VE containers). Not locked: checkpoints,
  staging, exports, downloads, restic `locks/` and `index/` files (`restic repair index`
  rebuilds the index from the locked packs). See docs/STORAGE.md, "Immutable backups".
- **S3 Object Lock** (`compliance` or `governance`, 1 to 3650 days): turning it on checks
  the bucket's Object Lock configuration and refuses a bucket without it. Every locked
  object is written with a retain-until date of the period plus 7 days; the daily retention
  job **renews** the lock of every object still in use once the last complete renewal is 6
  days old, so data that new restore points reuse stays locked for at least the period.
  A renewal that was interrupted continues where it stopped. Retention, garbage collection
  and restic prune treat a deletion the storage refuses as "not yet": the restore point
  stays visible and restorable, and space comes back once the lock has run out (up to the
  period plus 7 days later). Restow never sends the governance bypass header.
- **Deletion delay** for directories (the Docker volume, an NFS share): Restow's own code
  refuses to delete or overwrite a locked file until the period has passed since it was
  written. It protects against misuse of Restow (a stolen administrator account, a
  retention policy shortened to delete restore points), not against someone with access to
  the server or the share, and the interface says that it is not immutability.
- **Verification**: the daily retention job and **Verify now** ask the storage for the
  retention of a sample of recent objects; objects without a lock or in a weaker mode, a
  renewal that is overdue or failed and deletions waiting for their lock are shown on the
  repository card, the dashboard's storage tile and, as `immutability_warning`, in the
  provider view. Restore points of the restore explorer and of a machine show "Immutable
  until <date>", green only for a COMPLIANCE retention the storage itself reported.
- **Who may change it**: raising the protection is open to whoever may configure the
  repository; lowering it (fewer days, a weaker mode, off) is for the provider owner with a
  sign-in from the last ten minutes and applies only to data written from then on. Every
  change and verification is audited (`storage.target.immutability_changed`).
- What it protects against: an attacker on the Restow server, someone holding Restow's
  storage key, a stolen administrator account, a shortened retention policy. What not:
  someone who controls Restow can stop new locks and the renewal (what is locked stays
  locked until its date); a GOVERNANCE lock is lifted by any account with
  `s3:BypassGovernanceRetention`; delete markers and newer versions can hide locked data
  (the locked versions stay and can be brought back); the master key is not in the bucket.

#### Ransomware detection

- **Every new restore point is judged** for signs of ransomware from data the backup
  already has, every two minutes, for runs of the last 72 hours: the amount of change
  (new and changed files, bytes added) against the object's own history, mass deletions,
  renamed extensions, known ransomware extensions and ransom notes (versioned lists,
  matched on the server), the entropy of sampled new files, and the compression and
  deduplication ratio of the run's new data. The signals apply per kind of object:
  machines, file shares, Proxmox VE containers and VMs, mailboxes, OneDrives, SharePoint
  sites and IMAP accounts (deletions, renames, names and entropy exist only for machines,
  file shares and OneDrives). A signal without data says "not
  available", never clean. It never reads the data a second time, never blocks a backup
  and is no virus scanner. See docs/RANSOMWARE.md.
- **Suspicious** badge (red) on the restore point and the object in every restore view;
  when the newest restore point is suspicious, the restore views offer the newest one
  without findings. A click shows each finding with its numbers and the state of every
  signal.
- **False alarm**: technicians and administrators mark a finding as a false alarm with a
  note, or take it back (audited, `suspicion.false_alarm`, `suspicion.false_alarm_revoked`);
  the restore point then counts as clean and joins the baseline.
- **Retention hold**: while an object has a suspicious restore point nobody resolved,
  retention, `restic forget` and prune delete no restore point of that object, so clean
  older restore points are not pruned while encrypted ones pile up. Backups go on and
  quotas still apply. Only an administrator ends a hold, never a later clean restore point:
  **Mark as false alarm**, or **Release hold** (administrators, recent sign-in, audited
  `suspicion.hold_released`). The object shows "Retention paused" until then.
- **Notifications**: `backup.suspicious` (error, once per attack episode, says that
  retention is paused) and `backup.suspicious_hold` (warning, when a hold is still open
  after 14 days and every 14 days after), in the bell, the rules and the webhooks.
- **Installation › Ransomware detection**: the thresholds of every signal, each signal's
  switch, the retention hold's switch and its reminder days (`settings.ransomware.updated`;
  the provider owner changes them, every provider admin reads them).
- The activity report (deletions, renames, names, entropy) needs the endpoint agent 0.4.0
  on machines; the compression signal needs the agent 0.4.0 on machines and restow-pve
  0.4.0 for containers. File shares get it with the 0.4.0 runner, VMs and Microsoft 365
  objects with the server.

#### Notifications

- **Notification matrix** under Integrations › Notifications (#76): the events as rows,
  grouped and marked by severity; the bell, every webhook and every notification recipient
  as columns, each with the quick choices "Errors only", "Errors and warnings" and "All".
  Saving is written to the audit log (`report.matrix_updated`). Installation events (an
  update is available, low disk space) are rows for provider admins only.
- New events `backup.succeeded` and `verify.completed` for mail and the bell (off in the
  bell by default), and `installation.disk_low` (see Updates and the database).

#### Proxmox VE

- **Progress of a running backup** (#51): VMs & containers, the inventory and the guest's
  page show a progress bar ("34% · 3.2 GB of 9.4 GB · 85 MB/s"). Needs restow-pve 0.4.0 on
  the node; a backup of an older helper shows "No progress reported yet".
- **The helper's own lines in the run's log** (#61): the run id, what restic added, what it
  could not read and the commit of the restore point now reach the log Restow keeps for the
  run. A backup that succeeded with gaps names the items restic could not read (the first
  20).
- **Proxmox VE jobs in Servers & clients › Jobs** (#53), next to the machine jobs with a
  Type column: guests per job, schedule, last and next run, "2 of 5 guests done" while a
  round runs, and a backup started by hand as a row "Manual backup · <guest>" until it
  ends. **New job** is a menu with one entry per type; the Proxmox VE job form lists the
  VMs and containers to put into the job.
- **Create recommended job** (#52) next to every "no job" notice (jobs, inventory,
  sources, directory, VMs & containers) and "Protect everything without a job" on the
  dashboard's readiness card: a preview of what the click creates or adds to, then one
  job per kind (mail every 8 hours; machines per system and profile; one Proxmox VE job,
  daily at 22:00 in snapshot mode). A second click adds to the same job instead of making
  another. Admins only; recorded in the audit log.
- **Files of a container in Servers & clients › File restore** (#62): every container with
  a restore point is listed in the group "Proxmox VE containers"; browse a restore point
  and download files and folders as one ZIP, read by the server from the container's
  repository. The guest page links each container restore point there (**Browse files**).
  Reads and downloads are in the audit log.
- **Files of a VM in Servers & clients › File restore** (Preview): VMs with a restore
  point are listed in their own group "Proxmox VE VMs", marked **Preview**, and the guest
  page links them (**Browse files**). Each readable file system of the VM's disks is a
  folder (`scsi0-p2`, `vg0-root`): partitions of GPT and MBR disks and linear LVM logical
  volumes with ext2, ext3, ext4 (the journal replayed in memory), XFS, NTFS or FAT12/16/32.
  Browse and download files and folders as one ZIP; files that cannot be read are named in
  `_not-restored.txt` inside it. The server reads the disks from the tenant's chunk store
  with its own user-space readers in a short-lived, restricted child process; nothing is
  mounted, on the server or on the node. Not readable: btrfs, ZFS, ReFS, LVM thin, RAID,
  BitLocker and LUKS, NTFS-compressed and EFS files; the XFS log and NTFS's `$LogFile` are
  not replayed. Same routes, roles and audit actions as for containers (with `kind: "vm"`).
  The volume list asks to compare an important restored file with the original before
  relying on it. See docs/PVE.md, "Files of a VM".
- **Boot tests** of restore points: a Proxmox VE job can boot the newest restore point of
  each guest weekly or after every backup (off by default; a memory limit, default 8 GiB,
  and a wait for the guest agent, default five minutes), and **Boot test now** on a restore
  point asks for one by hand. The guest's node restores it as a new guest in the pool
  `restow-restore`, isolates it before the start (every NIC `link_down=1` or an isolated
  bridge, passthrough devices, serial ports, bind mounts and the hook script removed),
  starts it, waits for the QEMU guest agent (a container: its init) and destroys it in
  every case; leftovers are removed when the service starts. One test per node at a time,
  never beside a backup, and only with enough memory and storage. Green when the guest
  agent answered, yellow when the VM only started, red when the restore, the start or the
  boot failed. Readiness rates the newest restore point by its boot test where there is
  one. New events `boot_test.failed` and `boot_test.unproven`. Needs restow-pve 0.4.0 on
  the node (`restow-pve config --boot-tests`, `--boot-test-storage`, `--boot-test-bridge`);
  the guest's page says when its node cannot. Requesting one is audited
  (`pve.boot_test.requested`). See docs/PVE.md, "Boot test".
- A guest shows the average a follow-up backup adds (over the newest 10 restore points
  after the first backup) (#58).

#### Servers and clients

- **Data folders a job misses** (#59): the endpoint agent 0.4.0 reports which of a fixed
  list of Linux data folders (`/opt`, `/usr/local`, `/srv`, `/var/www`, Docker and Podman
  volumes, the PostgreSQL, MySQL and MongoDB folders under `/var/lib`) exist and hold
  files, names only. The job editor names the folders the job's machines really have and
  leaves out, and a machine's page offers **Add this folder to the job**. With older agents
  the notice of 0.3.5 stays.
- A machine's page says what it runs as (container, virtual machine, physical, with or
  without a desktop) (#59).
- The file browser of a restore point says which folders it contains, with a link to the
  job's folders (#59). A machine's restore points say what they contain and what they
  added, like Proxmox VE guests (#58).
- **Agent policies** for servers and clients, on three levels: the installation
  (Installation › Agent policy), the tenant (tenant page › Agents) and the backup job (the
  job editor). Each level may override a setting unless the installation locks it; every
  view says where a value comes from and whether it is locked. The settings: a **backup
  window** (weekdays and a time range, also across midnight, in the zone of the job's
  schedule) in which scheduled backups, catch-ups and retries may start (a running backup
  continues, **Back up now** ignores it); **catch up missed backups** as soon as the
  machine is on again or in the next backup window, optionally only up to a maximum age;
  the **upload limit** of a job without its own (a job can also choose **Unlimited**,
  which sets a policy's limit aside unless the installation locks it; a job whose limit is
  empty keeps inheriting); **only on AC power**; and the number of **automatic retries**
  (0 to 10). Without a policy agents behave exactly as before. The server writes the
  effective policy into each machine's configuration (a new configuration version) and
  audits every change (`settings.agent_policy.updated`, `tenant.agent_policy.updated`,
  `endpoint.config.changed`). The page of a server or client shows the policy that applies
  to it, each setting with its source (default, installation, tenant, backup job or the
  machine itself) and whether it is locked, read-only (restore operators see it too), and
  why a due backup waits next to the next planned start: for the backup window, for an
  update to finish, for AC power, or to catch up in the next window. The agent 0.4.0 sends
  that reason with its heartbeat (`waiting`); for an older agent the page shows none.
  Window, catch-up, retries and the waiting reason need the agent 0.4.0; the upload limit
  and AC power reach older agents too.
- **Agents respect the update pause** (#46): while an update pauses new runs, the agent
  0.4.0 starts no scheduled backup, retry or catch-up and waits for the pause to end (the
  configuration and the heartbeat say `startsPaused`); the wait does not count as a missed
  or failed backup. A **Back up now** request stays queued on the server until the pause
  is over, also for older agents, and `restow-agent backup-now` on the machine waits with
  a message. `restow-agent status` shows the policy and why a due backup waits.
- **File restore for the restore role**: restore operators (membership role "restore",
  `tenant_restore`) now open Servers & clients › File restore. They list the machines, read
  a machine's restore points and their immutability, browse them, download files as a ZIP
  and restore files onto the machine; for Proxmox VE they read the overview and a guest's
  restore points and browse and download files of container and VM restore points. Settings,
  tokens, jobs, backing up, verify and boot tests, restoring a whole guest, revoking or
  deleting and the repository password stay with the administrators (backing up answers
  403), and the web app leaves out the links to pages they may not open. Every read,
  download and restore is audited with the operator as actor.

#### Jobs, live view and dashboard

- **Running backups in the sidebar** (#57): the Jobs entries and VMs & containers show a
  spinner with the number of running backups and the waiting ones beside it; the tooltip
  lists them, a click opens the run.
- **Live run drawer** (#54): the charts move with time between measurements, the numbers
  count up, the time left counts down, and a line says when the run last reported (or that
  Microsoft Graph throttles it). The browser tab's title shows the percent while the drawer
  is open.
- **All tenants in Jobs** (#63, Service Provider): under "All tenants", Jobs of Mail & SaaS
  and of Servers & clients list every tenant with its jobs per kind, what runs and waits,
  how the newest backups ended and the next run, with filters and sorting; a row opens the
  tenant's jobs read-only.
- **Storage growth** on the dashboard (#64): 1 week, 1 month, 3 months or 1 year, from 3
  months on with the estimate as a band between the slowest and fastest growth, and when
  the repository runs full at this growth where its free space is known.

#### Microsoft 365

- The first backup of a large mailbox shows "First backup: X of Y items" over all
  attempts, with an estimated time left (#47). A OneDrive shows "X items so far" until it
  is fully listed.
- **SharePoint Online sites**: every directory sync finds the tenant's sites
  (`/sites/getAllSites`; sites of Microsoft 365 groups and Teams included, personal sites
  left to their owner's OneDrive), and each site is a protected object of its own, in the
  mail jobs like mailboxes and OneDrives. The protection rules have a sites mode: all sites
  (the default) or only the selected ones. A backup holds every document library (with the
  OneDrive engine: delta per library, optional versions, checkpoints), every list with its
  columns and each list item's field values as JSON, and the site's description; a library
  or list Graph refuses is reported and keeps its last copy. New sites get their first
  backup at once; a deleted site fails with `graph.site_unavailable`.
- **Restore of SharePoint sites** in the explorer (libraries, folders, files, lists, items):
  download as ZIP; files and folders into the original library or another library of a
  backed-up site of the same source ("Keep both", "Overwrite" with SharePoint keeping the old
  file as a version, "Skip existing"); list items into their original list as new items,
  writable fields only. Restore checks sample library files like a OneDrive. Sites appear in
  the status, count as no protected mailbox, and are seen by restore operators and
  administrators only. Not backed up: Teams chats, attachments of list items, site design,
  navigation and workflows; permissions are kept as information and never restored. See
  docs/MICROSOFT.md, "SharePoint Online".

#### Updates and the database

- **Runs in progress during an update** (#46): the install dialog counts what runs and
  waits in every tenant and asks: **Stop them cleanly** (the default: Microsoft 365 and
  mail runs save a checkpoint and stop, runs on agents and of file shares are waited for,
  30 minutes at most), **Wait until they finish** (two hours at most) or **Do not wait**
  (as before). From the confirmation until the update is over no new run starts;
  schedules that fall due meanwhile run afterwards. Everyone signed in sees a banner; the
  Updates tab shows what still runs, **Start now** and **Cancel**.
- **Installation › Database** (#73): where the database keeps its data, its size, the
  free space under it and under the local default repository, and what the next update
  needs. With the opt-in updater, the provider owner moves the database to a directory on
  another disk: checked first (another local file system, ext4, XFS, Btrfs or ZFS, room
  for the data), then copied, compared file by file, test-started and switched, with
  automatic rollback on any failure. The old copy is kept and blocked from starting until
  it is removed. See docs/DATABASE.md.
- **Low disk space warning** (#73): every 15 minutes the api checks the disk under the
  database (through the updater) and under the local default repository; below a tenth
  free, and always below 5 GiB, the provider admins get a notice in the bell, and rules
  that list "Low disk space" send it, once per episode.
- **Kept database dumps** (#73): the Updates tab lists the updater's pre-update dumps; the
  provider owner can download one (one-time link, recent sign-in, audit log) or delete it.

#### API

- Integration API contract 1.4.0 (additive): `GET /api/v1/status` has `fileShares`
  (counts of file shares) and the readiness summary `sharesWithoutJob`, and `events` is
  optional when a webhook is created. Nothing was removed or renamed.

### Changed

- Updates: the updater's preflight now adds up what an update writes (the dump, the
  images, room for the migrations, plus `RESTOW_UPDATER_MIN_FREE_MB` as a margin) and
  refuses an update that does not fit (blocker `disk_space`, with the numbers), instead of
  requiring a fixed 1 GB (#73).
- A Linux machine enrolled with a client token whose agent (0.4.0) reports a container or
  a virtual machine without a desktop gets the server profile, because it runs services;
  the machine's page says why (#59). Existing machines keep their profile.
- Adding a folder to a machine job narrows an exclusion of a parent folder: adding
  Docker's volumes turns `/var/lib/docker` into `/var/lib/docker/*` and
  `!/var/lib/docker/volumes` (#59).
- Notification recipients: the categories in the tenant wizard and on the tenant page add
  or remove their events and leave everything else chosen in the matrix alone.
- The live channel stays open while the tab is in the background (closed after ten
  minutes, or when the browser freezes the tab), so a page no longer reloads when you come
  back (#54).
- Mailboxes and OneDrives are named by their person (display name, else address), not by
  their technical id, which moves to a tooltip (#55).
- The sidebar's Installation section folds away to its header; the choice is remembered in
  the browser (#56).
- A machine's danger zone reads "Stop backing up this machine" and says that nothing is
  deleted; revoked machines are hidden in the inventory until "Show revoked machines" and
  have their own group in File restore (#65).
- The machine job editor says that Proxmox VE VMs and containers are backed up by Proxmox
  VE jobs, with links (#53).
- Proxmox VE: sizes are named ("9 GB allocated"); "Waiting for the node" says since when,
  and turns amber while the node is disconnected.
- Container backups on Proxmox VE (restow-pve 0.4.0) let restic scan before it backs up
  (no more `--no-scan`), so there is a total to show progress against.
- docs/ARCHIVE.md explains what journaling captures and misses compared with the mailbox
  backup, and when to use which (#48).
- Dependencies: major updates of the build and test tooling and of two libraries: vite 8,
  @vitejs/plugin-react 6, vitest 5, lucide-react 1.x, commander 15, archiver 8,
  @biomejs/biome 2.5.
- Performance on large installations: the "All tenants" view of Jobs looks up each
  object's newest backup through an index, reads four tenants at a time and keeps each
  tenant's figures for 30 seconds for every viewer (the page refreshes every 15 seconds
  while something runs, else every minute); the sidebar's Proxmox VE badge asks a slim
  endpoint instead of the whole VMs and containers overview; the ransomware judgement
  reads new restore points through partial indexes, judges batch after batch for up to a
  minute per pass and logs restore points that leave its 72-hour window unjudged; the
  reconciler of left-behind jobs runs in one worker at a time; a heartbeat no longer
  rewrites the machine's settings when its facts did not change.
- The file share search needs at least three characters of the name.
- Performance with the largest workloads; memory now stays bounded whatever the size:
  - File share catalog: the first catalog of a share (or one after a gap) streams
    `restic ls` into the database in batches of 5,000 instead of holding every file in
    memory and writing it in one transaction. An interrupted pass stays pending and
    continues without duplicates.
  - SMB file share runner: the permission reuse streams the previous sidecar into a
    compact index (about 50 bytes per file instead of about 190), so incremental runs of
    shares with millions of files no longer run out of memory. Above a third of the
    runner's memory limit the run reads all permissions instead
    (`RESTOW_SHARE_REUSE_MAX_ENTRIES` overrides the limit).
  - SharePoint: a site run indexes the previous restore point once instead of scanning it
    for every list and library, so sites with thousands of lists and a million items no
    longer take quadratic time.
  - Proxmox VE: the block maps of VM disks being browsed or restored are cached by size
    (256 MiB by default, `PVE_BLOCK_MAP_CACHE_MB`) instead of by count.
  - Object Lock renewal sends 32 requests at a time instead of 8
    (`IMMUTABILITY_RENEWAL_CONCURRENCY`) and continues an interrupted pass where it
    stopped instead of starting over.

### Fixed

- A Proxmox VE backup running while Restow was updated failed: the node helper gave up
  after about 30 seconds, while an update restarts the api and runs migrations. The node
  (restow-pve 0.4.0) now keeps trying for five minutes (#46).
- A Proxmox VE backup run whose end never reached the server stayed "running" for 48 hours.
  It is now closed once the node (restow-pve 0.4.0) no longer lists it in its heartbeat
  (#46).
- restow-pve's own lines never reached the run's log in Restow: vzdump writes a backup
  provider's lines to the PVE task log only, not to the guest's log file (#61).
- Jobs of a worker that was killed (not stopped) stayed "running" until they expired, 23
  hours for a backup, because nothing gave them back. The next worker now returns them to
  the queue two minutes after its start (#46).
- A job stopped by a restart or an update before its first checkpoint used up one of its
  attempts, and on its last attempt the explanation said it would continue although its
  checkpoint was discarded (#46).
- An update could fill the disk with its database dump and stop PostgreSQL midway, because
  the preflight only checked for 1 GB free (#73).
- Adding `/var/lib` to a machine job, as the 0.3.5 notice offered, still left Docker's
  named volumes out, because the default exclusion `/var/lib/docker` covers them (#59).
- The live run drawer's charts shrank to the last 80 seconds and grew back every ten
  seconds, because each live event replaced the run's measurements instead of adding to
  them (#54).
- Notification mail through the backup's app registration from a tenant that never
  consented to it reported "app not found" and asked to check IDs that were right. It now
  says that consent is missing in the sender's tenant and links the admin consent.
- The update dialog's confirm button was enabled while the runs in progress were still
  being read, so a quick click announced the update before the admin saw them. It now
  stays disabled until they were read (or reading them failed).

### Security

No vulnerability was fixed. Security-relevant changes:

- Database dumps can be downloaded from the Updates tab. A dump holds the whole database,
  the encrypted secrets included: provider owner only, with a recent sign-in, through a
  one-time link, recorded in the audit log. Keep a downloaded dump as carefully as the
  master key.
- New installations start the mounter by default, which mounts the Docker socket (root on
  the host); read docs/MOUNTS.md, or install with `--no-mounter`. File share runners have
  no network but an internal one to the api, and write with a credential that is valid for
  one run and append-only.
- Tenant admins can add file shares themselves; shares on private or loopback addresses
  need a provider admin's approval or the installation switch.
- Browsing and downloading files of a Proxmox VE container are recorded in the audit log
  (`pve.snapshot.browsed`, `pve.snapshot.downloaded`); a prepared download can be started
  once, within ten minutes, by the admin who prepared it. The same holds for files of a
  VM (`kind: "vm"`), which a reader in a restricted child process reads without mounting
  anything (threat model in docs/PVE.md).
- **S3 endpoints need HTTPS.** A new or changed S3 endpoint over plain `http://` is refused
  (`endpoint_insecure`), for provider admins and the installation default too, except to
  `localhost`, `127.0.0.1` and `[::1]`. Endpoints saved before and `S3_ENDPOINT` keep
  working; their card, Installation › Default repository and every test say in red that they
  should move to HTTPS. `S3_ALLOW_INSECURE=true` accepts plain HTTP for test and
  development setups only.
- Restore operators can now browse, download and restore files of machines and of Proxmox
  VE guests (see Servers and clients); every read, download and restore is audited.
- Lowering a repository's immutability and releasing a retention hold need a recent
  sign-in and are audited; lowering is for the provider owner only.

### Upgrade Notes

New image, seventeen database migrations (0035 to 0051), and a new `docker-compose.yml` for
file shares and the database move.

1. Update as usual (the opt-in updater, or `docker compose pull && docker compose up -d`).
   The api applies the migrations as it starts. With the updater, the install dialog now
   asks what to do with runs in progress; the default stops them cleanly.
2. Run the 0.4.0 `install.sh` again in the installation directory (README.md). It replaces
   `docker-compose.yml` with the 0.4.0 file (checked against the signed SHA256SUMS), keeps
   the previous one as `docker-compose.yml.bak-<timestamp>` and leaves `.env` as it is.
   Without it everything else works, but file share runs cannot start (the mounter reports
   `runner_network_missing`) and Installation › Database cannot move the database. A
   compose file kept by hand needs the changes of the release file: the database volume
   read from `.env`, the internal `runners` network on the api, and `RESTOW_MOUNTER_URL`,
   the runner limits and the `restow-mounter-shared` volume on the worker.
3. For file shares, start the mounter if it is not running: **Enable network shares** in
   the web interface (with the opt-in updater) or
   `docker compose --profile mounts up -d mounter`. The Docker host needs the `cifs` module
   for SMB and the NFS client for NFS.
4. Proxmox VE nodes: restow-pve 0.4.0 updates itself (it checks every six hours and updates
   while idle), or run `restow-pve update` on the node. Older helpers keep working without
   progress, without the five-minute retry window and without the list of active runs.
5. Servers and clients: the endpoint agent 0.4.0 updates itself unless the tenant paused
   agent updates. Older agents keep working without data folders, machine facts, the
   backup window, catch-up rules and retry count of an agent policy, and do not hold their
   own schedules during an update pause.
6. Plain-HTTP S3 endpoints: a repository or default repository that uses `http://` to a
   host other than the machine itself keeps working, but its card asks in red to move it to
   HTTPS, and changing its location needs `https://` (docs/UPDATING.md). Test setups with
   an object store on the compose network set `S3_ALLOW_INSECURE=true` in `.env` (api and
   worker).
7. SharePoint Online: the backup's app registration needs the application permission
   `Sites.ReadWrite.All` (`Sites.Read.All` is enough to back up, not to restore). Add it to
   the app registration, then the customer's admin opens the source's consent link again
   (docs/ENTRA-SETUP.md). Until then mail and OneDrive keep working, and the directory sync
   warns that sites are neither found nor backed up (`sites_unavailable`).
8. Immutable backups with S3 Object Lock need a bucket created with Object Lock (and
   versioning); it cannot be added to an existing bucket. The access key needs
   `s3:GetBucketObjectLockConfiguration`, `s3:PutObjectRetention`, `s3:GetObjectRetention`,
   `s3:ListBucketVersions` and `s3:DeleteObjectVersion`, and should not have
   `s3:BypassGovernanceRetention`, `s3:PutBucketObjectLockConfiguration` or
   `s3:PutBucketVersioning`. Nothing is locked until an administrator turns it on.
9. Ransomware detection is on after the update and judges backups of the last 72 hours; its
   retention hold is on as well, so a suspicious restore point pauses retention of its
   object until an administrator resolves it. Thresholds and both switches are under
   Installation › Ransomware detection.

- Database migrations, in this order: `0035_file_shares`,
  `0036_backup_job_kinds_share_copy`, `0037_backup_job_file_shares` (file shares),
  `0038_notification_matrix` (it translates the recipient flags and webhook event lists of
  every tenant and drops the four flag columns), `0039_pve_run_progress`,
  `0040_recommended_jobs`, `0041_pve_downloads` (container downloads),
  `0042_job_start_pause` (the update pause), `0043_disk_alerts` (the disk warning state),
  `0044_pve_boot_tests`, `0045_ransomware_detection`, `0046_sharepoint_sites`,
  `0047_immutable_backups`, `0048_suspicion_retention_hold` (the release of a retention
  hold and its reminders, five columns on `restore_point_suspicions`), `0049_perf_indexes`
  `0050_agent_policies` (the installation's and each tenant's agent policy,
  `settings.agent_policy` and `tenants.agent_policy`, both `{}`, which changes no machine's
  configuration) and `0051_agent_waiting` (`endpoints.agent_waiting`, what a due backup
  waits for as the agent reports it; empty until an agent 0.4.0 reports). They change the schema and backfill only the notification recipients and
  webhooks, a few rows per tenant, so they should take seconds on any installation, except
  `0049_perf_indexes` below. They ran on a 0.3.6 schema in the Postgres test suites; they
  were not timed on a production-size database.
- `0049_perf_indexes` adds six partial indexes (`jobs`, `endpoint_runs`,
  `file_share_runs`, `pve_runs`, `pve_tasks`). Each build reads its table once while writes
  to it wait (the migrator cannot build them concurrently): seconds on most installations,
  about a minute per ten million rows on large ones (docs/UPDATING.md).
- 0035 creates the `pg_trgm` extension for the file share search when the database role
  may; an external PostgreSQL without it searches more slowly, with the same results.
- New optional environment variables: `RESTOW_POSTGRES_DATA_TYPE` and
  `RESTOW_POSTGRES_DATA` (where the database lives; empty means the volume `pgdata`; the
  updater writes them when it moves the database), `RESTOW_MOUNTER_MAX_RUNNERS` (hard cap
  of file share runners, default 8) and `RESTOW_MOUNTER_RUNNER_MAX_MEMORY_MIB` (default
  16384). No new required variables.
- Downtime: the containers restart and the migrations run, as for 0.3.6.
- Rollback: the migrations are not reversible; go back to 0.3.6 only with the database dump
  taken before the update. After a database move, keep a compose file that reads
  `RESTOW_POSTGRES_DATA`: the 0.3.6 file does not, and PostgreSQL then refuses to start on
  the old copy.

### Known Issues

- Not tested against real systems before the tag: a Proxmox VE node (progress, the
  helper's log lines, the five-minute retry window and the closing of dropped runs were
  tested against the simulated node of the test suites), the database move and the
  **Enable network shares** button through a real updater and its Docker helper container,
  and the new pages in a browser by hand (they are covered by component tests).
- File shares were tested against Samba in the release smoke tooling, not against Windows
  Server (NTFS permissions, Backup Operators, a file kept open in Excel), a Synology or
  TrueNAS share, real NFS exports (NFS is not in the smoke check) or a host with SELinux
  enforcing.
- File shares have no VSS over SMB (files open with an exclusive lock are skipped), no
  alternate data streams, DFS namespaces, Kerberos or SMB1; repositories live on the
  primary repository only; tenant users have no self-service restore of shares; scheduled
  reports have no file share block yet.
- While an update waits or runs, agents older than 0.4.0 do not hold their own schedules:
  a backup such a machine starts by itself during that time runs, and may fail if the api
  restarts under it.
- Files of Proxmox VE containers and VMs are downloaded as a ZIP; restoring single files
  into the running guest is not built. VM file restore is a **Preview**: btrfs, ZFS, ReFS,
  LVM thin, RAID, BitLocker and LUKS are not readable, and the XFS and NTFS logs are not
  replayed, so a crash-consistent restore point can lack the last writes; compare an
  important file with the original before relying on it.
- Immutable backups, SharePoint Online, boot tests, VM file restore
  and agent policies were tested against simulated services only (a fake S3 with Object
  Lock, a simulated Microsoft Graph, a simulated Proxmox VE node), not yet against a real
  S3 service with Object Lock, a real Microsoft 365 tenant or a real Proxmox VE cluster.
  The ransomware signals were tested with simulated attacks, not with live ransomware.
- Immutable backups: the installation default repository cannot be made immutable (give
  the tenant a repository of its own or an immutable copy); restic index files are not
  locked; a tenant whose retention schedule was deleted is not renewed; space of deleted
  data comes back only once its lock has run out; a file share whose repository is still
  locked cannot be purged before then.
- SharePoint: attachments of list items, site design, navigation, workflows and
  permissions are not restored; a deleted site or library is not recreated; list items go
  back only into their original list.
- In "This restore point contains", Windows paths are listed but do not open.
- Deleting a revoked machine together with its restore points is not possible yet.
- The known issues of 0.3.6 still apply.

### Verification

Before the tag, on 2026-10-15, on the release branch (main plus the 0.4.0 branches):
lint and typecheck of all workspaces, the build, every unit suite, the Postgres suites on
Postgres 16 (129 test files, 1505 tests), the Go agent tests, the Perl plugin tests of the
Proxmox VE integration, the server installer tests (679) and the CI and smoke tooling
tests (241). Smoke check 12 (file shares: back up, browse, search, ZIP download, restore
with permissions, copy job against Samba) passed in CI on the 040-fileshares branch (run
38668096804). The release smoke runs in the release pipeline; no Microsoft 365 tenant was
used before the tag.

## [0.3.6] - 2026-10-15

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.3.6 lets you protect Proxmox VE guests straight from the inventory, gives the
disk space of the old backup index back without an api restart, shows a notice with a
button when a service needs a restart, and updates the compose file of older
installations when the installer runs again. One database migration.

### Breaking Changes

None. `docker-compose.yml` and `.env.example` of the release now carry almost no comments;
the reference moved to https://docs.restowbackup.com. Nothing in them changed otherwise.

### Added

- Inventory › Proxmox VE: every VM and container has its backup job as a choice (an
  existing job, none, or a new one) and Back up now. Guests can be ticked one by one, all
  of a node, or all without a job in one click, and then added to a job or backed up
  together; New job opens the job dialog and puts the selection into the new job.
- Installation › Updates: a "Restart required" notice when a service needs a restart, with
  the reason, a Restart now button (through the updater; api, worker or scheduler only,
  never while an update runs, and only after a confirmation) and the command to copy, in
  the installation's directory. Provider admins see a notice on every page. Nothing
  restarts without a click.
- Running `install.sh` again on an existing installation updates `docker-compose.yml` to
  the release in `.env` (checked against the signed SHA256SUMS) and keeps the previous
  file as `docker-compose.yml.bak-<timestamp>`. `.env` stays as it is.

### Changed

- After the 0.3.5 conversion of the backup index has finished, the api gives the old
  table's disk space back by itself within about 15 minutes; the api restart is no longer
  needed.
- Installation › Updates: an available update stands next to the running version, in the
  same size and highlighted, instead of only in the status line.
- Mounts: when the mounter is not running, the command starts with the installation's
  directory; a compose file from before the mounter is named as such, with the installer
  command that updates it.
- Repositories › Add a server path: the dialog is wider and no longer scrolls sideways.
- The inventory's protection column is called Protection (it shared the heading Backup with
  the size column).
- `docker-compose.yml` and `.env.example` keep only the comments a reader must not miss.
- Dependencies: patch and minor updates (among them better-auth 1.7.8, drizzle-orm 0.45.4,
  hono 4.13.13, pg 8.23.1, nodemailer 10.1.1, radix-ui 1.8.1, vite 6.4.4) and the pinned
  GitHub Actions setup-node, upload-artifact and download-artifact.

### Fixed

- Mounting an NFS export that does not exist on the server ended with a bare "no such file
  or directory". The message now names the export path and how to find the right one
  (`showmount -e`, Synology paths start with `/volume1/`, NFSv3).

### Security

None.

### Upgrade Notes

New image and one database migration (0034, a small table for restart notices), which runs
in seconds. No new required environment variables.

- The Restart now button needs the updater of 0.3.6. An updater from before 0.3.6 shows the
  command instead until it runs the 0.3.6 image.
- Installations from before 0.3.0 whose compose file lacks the `mounter` service: run the
  0.3.6 installer again to update it (see docs/MOUNTS.md).
- Still converting the 0.3.5 backup index: nothing to do; the space comes back by itself
  once the conversion has finished. On a production installation with 14 million index
  rows the conversion ran at about 6,000 rows per second after a slow first minutes.
- Rollback: the migration is not reversible; go back to 0.3.5 only with the database dump
  taken before the update.

### Known Issues

- No part of Restow records a restart request yet; the notice and the button are in place
  for updates that need them.
- The Docker error text for a missing NFS export was taken from Docker's documentation, not
  from a real failed mount.
- The known issues of 0.3.5 still apply.

### Verification

Before the tag, on the release branch (main plus the five 0.3.6 branches): lint and
typecheck of all workspaces, the server installer tests (642), the CI and smoke tooling
tests (208), and the full unit and Postgres suites on Postgres 16: packages/db 177,
packages/i18n 259, packages/core 1981, apps/scheduler 65, apps/api 3279 (1 skipped),
apps/web 3839, apps/worker 444, ee/api 243, ee/licensing 59, ee/web 176, ee/worker 5,
packages/cli 34, the demo seed 208; 114 Postgres test files, none skipped. The release
smoke runs in the release pipeline; no Microsoft 365 tenant was used before the tag.

## [0.3.5] - 2026-10-14

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.3.5 makes long first backups of large mailboxes finish instead of running out
of retries, says plainly how big a Proxmox VE guest's backups are and when a container
backup is incomplete, warns when a machine job leaves out the folders where Linux
services keep their data, and adds a restore operator role. It also stores the backup
index (which items each backup contains) as item versions instead of a full copy per
backup, which shrinks the database of large installations by an order of magnitude, and
gives sign-in a database role of its own. One database migration, run automatically at
start.

### Breaking Changes

None. A Compose file you keep yourself should get `stop_grace_period: 60s` on the
`worker` service (see Changed); without it, Docker stops the worker after 10 seconds as
before.

The first start after the upgrade converts the existing backup index in the background
(see Changed). Backups, browsing and restores keep working meanwhile. Once the worker log
says `manifest index conversion finished`, restart the `api` once
(`cd /opt/restow && docker compose restart api`): only then is the space of the old
index handed back to the file system.

### Added

- A **restore operator** role per tenant: sees and restores every backup of the tenant,
  without administering it (jobs, storage, users). Creating a user or an invitation now
  always needs a role to be chosen; there is no preselected one any more.
- Proxmox VE › VMs & containers and the inventory: a **Backup** column with what the
  newest restore point contains and what its run added ("9.4 GB in the backup, +2.5 MB
  new"), with the first backup on hover. The former "Size" column is now called "Disk".
- Proxmox VE guest page: restore points show their type (first backup, incremental, full
  read), what they contain and what they added. A container backup that restic could not
  read completely shows as "Last backup incomplete" / "Succeeded with gaps" with the
  number of unreadable items, and counts as "Incomplete" in the inventory.
- Machine jobs and File restore (Linux): a notice names the usual data folders (`/opt`,
  `/srv`, `/var/lib`, `/home`, …) that the job's paths leave out, with a button to add
  them.

### Changed

- Installation: "Default repository" and "Network shares" are one page again. Old links
  to the network shares open it.
- A backup that is interrupted by its time limit (23 hours) or by a worker restart, after
  it saved a checkpoint, continues without using up one of its retries, for up to 21
  days after it first started. The run view shows such an interruption as information,
  not as an error.
- Microsoft 365: a Graph request that gets no answer within 5 minutes is retried, instead
  of hanging until the job's time limit. Requests and throttling waits end with the job.
- The worker gets 60 seconds to save checkpoints when it stops (`stop_grace_period` in
  the Compose files, drain time 50 seconds, `WORKER_SHUTDOWN_TIMEOUT_MS`).
- Proxmox VE: "Back up now" and restore say that the node starts the task at its next
  check-in, a second click says a backup is already waiting, and the pages refresh every
  5 seconds while a guest waits for its node or backs up.
- Backup index: a backup no longer copies every item of a mailbox or OneDrive into the
  database. Restow keeps one row per version of an item, so an unchanged item costs
  nothing on later backups. On an installation with 14 million index rows (25 GB), the
  index needs about 0.5 to 1.5 GB afterwards. The worker converts existing backups one at
  a time after the upgrade.
- Database roles: sign-in (sessions, passwords, passkeys, two-factor secrets) runs on a
  third database role of its own, created and kept up to date by the migration. The
  application role keeps to tenant data under Row Level Security and may only add jobs
  to the queue. No `.env` change is needed; `DATABASE_AUTH_URL` is optional for
  installations that manage their database roles themselves (see SECURITY.md).
- File restore: the file list has a fixed height and scrolls inside, so the path bar and
  the actions stay in place.

### Fixed

- A first backup of a large mailbox that needed several days ended as failed after five
  interruptions, and the next run started over.
- "The run was interrupted" said nothing was lost also after the last attempt, when the
  checkpoint is discarded.
- Archive: header, storage-protection notice, search and results had no space between
  them.
- The database of installations with many item backups (Microsoft 365) grew by the full
  item count with every backup, until the disk ran full.
- After an update, the maintenance page kept saying "Restow was updated, this page reloads
  now" whenever the application was down later (for example after a reboot with a full
  disk). After 10 minutes it now says the server is temporarily unavailable.
- The browser console warned on every page load that three preloaded fonts were not used
  within the first seconds. The fonts are no longer preloaded.
- Forms reported no error for a missing field inside a list (for example the role of a
  new user in the setup wizard).

### Security

- Database roles (hardening, no known exploit): up to 0.3.4 the application's database
  role could also read and write the tables outside Row Level Security, among them
  better-auth's sign-in tables, the installation settings, the license and the job
  queue. A flaw in tenant-scoped query code could therefore have reached data beyond
  its tenant. 0.3.5 moves sign-in to a role of its own and leaves the application role
  only tenant data and adding jobs. Affected: up to 0.3.4. Nothing to do beyond
  updating; the migration changes the grants of an existing installation.

### Upgrade Notes

New image and one database migration (0033), which only creates a table and drops two
indexes and takes seconds on any database size. After the start, the worker converts
the existing backup index in the background, one backup at a time (about 19,000 index
rows per second in testing, so roughly 15 minutes for 14 million rows); backups,
browsing and restores keep working meanwhile. When the worker log says
`manifest index conversion finished`, restart the api once
(`docker compose restart api`) to give the old table's space back.

- Free space: the conversion writes the new index before the old one is released, and
  the updater writes a database dump before it updates. On a nearly full disk, free
  space first (see docs/UPDATING.md).
- No new required environment variables. `DATABASE_AUTH_URL` is optional.
- Compose files kept by hand: add `stop_grace_period: 60s` to the `worker` service.
- Rollback: the migration is not reversible; go back to 0.3.4 only with the database
  dump taken before the update.

### Known Issues

- The background conversion of the backup index was tested on generated histories, not
  yet on a production database of 25 GB; how long it takes there is an estimate.
- The known issues of 0.3.4 still apply.

### Verification

Before the tag, on 2026-10-14, on the release branch (main plus #71 and #72): CI green
(lint, typecheck, build, Docker images, Go agent, licenses, secret scan, and the unit
and Postgres suites on Postgres 16 with password authentication). Locally on the
combined branch: packages/db 171, packages/core 1981, apps/worker 444,
apps/scheduler 65, apps/api 3250 (1 skipped), apps/web 3820, ee/api 243. The release
smoke runs in the release pipeline; no Microsoft 365 tenant was used before the tag.

## [0.3.4] - 2026-10-11

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.3.4 is a hotfix: Proxmox VE container backups no longer fail on the
`lost+found` folder of an unprivileged container, VMs & containers show when a backup
waits for its node or runs, and a short hiccup while the browser re-checks the sign-in
no longer replaces the whole interface with "Restow could not be loaded". No database
migration.

### Breaking Changes

None.

### Added

- Proxmox VE › VMs & containers: the state of a guest says "Waiting for the node" once
  a backup was handed out and "Backup running" while it runs; a container whose last
  backup succeeded says so (a VM says it with its incremental/full-read badge).

### Changed

- Proxmox VE container backups that restic could not read completely (exit code 3: the
  snapshot is written, some files are missing) keep their restore point instead of
  failing. The PVE task log names the unreadable items (the first 20) and the restore
  point records how many there were.

### Fixed

- Container backups of unprivileged containers on ext4 (LVM, LVM-thin, directory
  storage) failed with "open lost+found: permission denied": that folder belongs to the
  host's root, which the container's ID map does not include. The `lost+found` at the
  root of the container and of every mount point is left out, as vzdump does.
- A failed container backup with a long restic error could stay "running" forever: the
  server refused error texts over 4000 characters (422), and the node only logged that.
  The server now keeps the first 4000 characters.
- A backup whose own end the node could not report is closed when the node reports its
  task: succeeded with a restore point, failed without one. A task that failed closes
  every run it left open, not only one.
- A backup still running after 30 minutes was handed to its node a second time.
- The interface fell back to "Restow could not be loaded" whenever a single background
  re-check of the sign-in failed (when the window got the focus again, after the network
  came back, or while the API restarted), although the session was still valid. It now
  stays up and keeps the session; only a failed first load or a 401 changes the screen.
  Errors of the sign-in service name a server or connection problem instead of the
  generic "The action could not be completed".

### Security

None.

### Upgrade Notes

New image and a new `restow-pve` helper for the Proxmox VE nodes; no database
migration. After the server update, run `restow-pve update` on every node so the
container fix applies there; the server part works with older helpers too.

### Known Issues

- The inventory's node rows do not yet show "Waiting for the node" or "Backup running";
  VMs & containers does.
- The known issues of 0.3.3 still apply.

### Verification

Before the tag, on 2026-10-11, on the release candidate (main plus the 0.3.4 changes):
lint, typecheck, the Go tests of the agent and the PVE helper (including new tests for
the container backup's arguments, exit code 3 and other failures), apps/web 3803, and
the Proxmox VE suites of apps/api with Postgres 16 (pve 11, protection 6). The full
suites run in CI on the release pull request.

## [0.3.3] - 2026-10-10

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.3.3 shows the Proxmox VE nodes with their VMs and containers in the
inventory, mounts an NFS share straight from the path field of a repository, and calls
the place where backups are stored "repository" everywhere. No database migration.

### Breaking Changes

None.

### Added

- Servers & clients › Inventory (All and Servers): every Proxmox VE node as a row you
  can expand, with its online state and counts (protected, failed, no job, not backed
  up yet); expanded, each VM and container with its status, backup job and backup
  state, linked to its page. For administrators, once a cluster is connected.
- Repositories: the path field of a directory repository accepts an NFS address
  (`192.168.1.10:/export/backup`, `nas.local:/volume1/restow`, `nfs://…`). The
  provider owner can test and mount it right there; Restow fills in the path. When
  jobs are running, the mount waits until none runs (and can be cancelled).
- A menu entry "Repositories" under your organisation.

### Changed

- The interface says "repository" (German "Repository", plural "Repositories")
  instead of "storage location" / "Speicherort". The API and the setup notice keep
  their wording.
- Proxmox VE, Connect Proxmox VE: a command made with an existing PVE API token says
  so plainly, and "New command without this token" makes one that lets the installer
  create its own token.
- Proxmox VE: VMs & containers and the inventory show why the last backup of a guest
  failed, not only in a tooltip.

### Fixed

- The Proxmox VE node installer named only the missing privileges when an existing API
  token had privilege separation on (the default when a token is created in the PVE web
  interface); it now says so and shows the `pveum` command that turns it off.
- An agent test could fail when the run report reached the outbox a moment before the
  status recorded the interruption.

### Security

- The Dependabot alerts are cleared: uuid 11.1.1 (through `@azure/msal-node`, which
  only uses v4), esbuild 0.25 (development only) and vitest 4.1.11 (development only).
  None of the vulnerable code paths was reachable in Restow.

### Upgrade Notes

New image; no database migration. Coming from 0.3.0 or older, read the notes of
0.3.2 and 0.3.1 below.

### Known Issues

- Mounting an NFS share from the path field was tested against the mounter's
  stand-ins, not yet against a real NFS server. While a mount waits for running jobs,
  new jobs still start, so on a server that is never idle it keeps waiting.
- The known issues of 0.3.2 still apply.

### Verification

Before the tag, on 2026-10-10, on the release candidate (main plus the 0.3.3 changes):
lint, typecheck and the full test suites with Postgres 16 and restic 0.19.1 (apps/api
3235, apps/web 3794, apps/worker 435, packages/core 1978, packages/i18n 259,
packages/db 144, apps/scheduler 65, ee/api 243, ee/web 176, ee/licensing 59,
ee/worker 5, packages/cli 34), the PVE node installer test, the server installer
tests (624) and `pnpm audit` (no known vulnerabilities).

## [0.3.2] - 2026-10-09

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.3.2 connects a Proxmox VE node with one command and no input, and fixes
Microsoft 365 mailbox backups that stopped in the folders step with "Microsoft
refused the request" (HTTP 400). One database migration runs on update.

### Breaking Changes

None.

### Added

- Proxmox VE (preview): "Use an existing PVE API token instead" in Connect Proxmox VE.
  Restow keeps the token id and secret encrypted only until the node enrolled with
  them (or the enrollment token expires) and hands them to that node once.

### Changed

- Proxmox VE (preview), Connect Proxmox VE: one command per node, with the enrollment
  token in it. The node installer sets up the user `restow@pve`, the roles and the
  restore pool itself (again on a second run without errors), creates its own API
  token `restow@pve!<node>`, checks its privileges before it installs anything and
  picks the thin storage for fleecing by itself. No more pveum block to paste, no
  prompts. "Command for another node" adds the next node; the dialog is wider and
  no longer scrolls sideways.
- Proxmox VE: the storage plugin reports the storage API of the running PVE (8.4 up
  to 9.1), so PVE 9 no longer warns that it "is implementing an older storage API".
- Servers & endpoints › Inventory: the "Connect Proxmox (soon)" placeholder is now a
  "Proxmox VE" button that opens VMs & containers, for the roles that may open it.

### Fixed

- A Microsoft 365 mailbox backup could fail in the folders step with HTTP 400 "Request
  Id ... has to be unique in a batch": when Microsoft listed a folder twice while the
  folder list was read, Restow asked for that folder's subfolders twice in one batch
  under the same id, and Microsoft refused the whole batch. Every batch now uses ids of
  its own, and each folder is read once.

### Security

None.

### Upgrade Notes

New image; migrations run on start. One migration: `0032_pve_enrollment_pve_token`
(adds one column; instant). Coming from 0.2.x, read the notes of 0.3.1 below first
(six migrations, the new setup notice, the new compose file).

- Proxmox VE nodes connected with 0.3.1 keep working. To get the new storage plugin
  (no more warning on PVE 9), run `restow-pve update` on each node.

### Known Issues

- The new Proxmox VE onboarding was tested against stand-ins for `pveum` and `pvesm`,
  not yet on a Proxmox VE host.
- The known issues of 0.3.1 still apply.

### Verification

Before the tag, on 2026-10-09: the packages/core suite (1978 tests, with restic 0.19.1),
including new tests for repeated batch ids and a folder listed twice that fail without
the fix; apps/api (3220 tests) and apps/web (3726 tests) with Postgres 16, the worker's
PVE and failure tests, the Go agent and `restow-pve`, the Perl shim tests (49), the new
node installer test against stand-ins for pveum and pvesm, typecheck, lint, shellcheck
and the installer tests. The release pipeline adds the full CI, the image builds, the release
smoke checks and the scans below.

## [0.3.1] - 2026-10-08

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.3.1 backs up Proxmox VE virtual machines and containers (preview), mounts
NFS shares from the web interface, lets Community run several administrators, and
sends notifications to Discord, Slack and Teams and through Microsoft 365 or Google
Workspace. The overview, the backup jobs and the archive now say plainly what is and
is not protected. Six database migrations run on update; read the Upgrade Notes.
0.3.0 was tagged but never published: its release smoke checks found the first two
fixes below, so this is the first release of the 0.3 line.

### Breaking Changes

- Machines that are in no backup job no longer count as protected anywhere
  (overview, provider view, readiness, reports). Installations that relied on the
  old count will see more yellow; add the machines to a backup job.
- Overview › Statistics shows the active tenant only. The statistics of every tenant
  moved to their own page (Installation section of the menu, Service Provider); old
  links with `scope=provider` lead there.
- A provider member limited to some tenants can no longer read the statistics totals
  of all tenants (403).
- Integration API contract 1.3.0 (additive): webhooks carry `format`.

### Added

#### Proxmox VE (preview)

- Backup of VMs and containers on Proxmox VE 8.4 and newer through the Backup
  Provider API: VM disks over NBD with dirty bitmaps, only changed 4 MiB blocks are
  uploaded; containers through restic; restore as a new VMID into the pool
  `restow-restore`. Servers & clients › VMs & containers. See docs/PVE.md.
- Guests count in readiness, the Status tab, the provider view, statistics,
  warnings and `backup.overdue`.
- The node side is a storage plugin shim (a separate work under AGPL-3.0-or-later)
  and the helper `restow-pve` (Apache-2.0), installed with `/install/pve.sh`.

#### Storage

- Network shares (NFS) from the web interface (Installation › Network shares), through
  the opt-in mounter container (`docker compose --profile mounts up -d mounter`). The
  mounter checks a share before it writes `docker-compose.override.yml`, restarts api
  and worker and rolls back on failure. The updater moves it along with every signed
  update. Installer option `--with-mounter`. See docs/MOUNTS.md.

#### Administration

- Several provider administrators with roles in every edition (Members); limiting a
  member to chosen tenants stays Service Provider. Owners can reset a member's access.
- Before a change of the public URL or the operating mode makes passkeys unusable,
  the settings name the affected accounts and refuse a self-lockout. Moving the
  authenticator app to a new phone keeps the old one until the new one is confirmed.
- Your account: change your password, see and sign out your sessions. The login page
  offers "Lost access?": a reset link by mail when notification mail is set up (the
  second factor stays), and always the way back through an owner or
  `restow admin recover`.
- Notification mail through Microsoft 365 (own app with Mail.Send, or the backup app)
  or Google Workspace (service account with gmail.send), with guides and plain error
  messages.

#### Alerts and overview

- Webhook formats Discord, Slack and Microsoft Teams, chosen from the URL.
- New event `backup.overdue` for mailboxes, OneDrives, IMAP accounts, machines and
  Proxmox guests, aware of the job schedules; an alert rule can set its own deadline
  (24 to 720 hours).
- Warnings: the reasons why single items were not backed up (folder, subject, date,
  cause, what to do), and acknowledging warnings with a note (menu entry Warnings).
- The bell leads to the cause; a Notifications page keeps the history; under All
  tenants the bell and the alerts cover every tenant.
- Exports: audit log (CSV, JSON with hashes, Business), delivery logs (CSV).

#### Archive

- Archive per mail job, journal reports assigned to the mailboxes they name (#36).
- The chain check verifies every link, the daily anchors (now written every night)
  and optionally a sample of message contents. Archived messages can be read and
  downloaded as .eml; search with paging and sender, date and mailbox filters; a
  notice says how the storage protects archived mail.
- Legal holds: release with a required, audited reason; holds on a single mailbox.

### Changed

- The directory, backup jobs and machines say which job backs up an object, and name
  objects in paused or unscheduled jobs; job states storage error, overdue, manual.
- History "Run now" backs up only the run's own object and words waiting and running
  apart. New machine jobs start from the chosen machines' operating systems.
- Deleting a job or a storage location says what becomes of the backups and asks for
  the name; shortening the retention asks first.
- The guide for an own Graph app lists every permission with a copy button and says
  that no redirect URI is needed.
- Disabled controls say why. Locked features name their edition and link only where
  the viewer may go. German and English texts follow one glossary
  (docs/GLOSSARY.md): Speicherort, Lauf, Restore-Prüfung, Rechner, Mandant.
- Menu names: "Server & Clients" (was "Server & Endpunkte"), "Server & Betrieb" for
  the installation settings, "Ihre Organisation", "Benutzer" on the tenant page.
- Restore and export failures are explained in words, the raw text collapsed; the
  target folder of a machine restore is checked first; file restore gives the files
  half the width.

### Fixed

- After a few minutes of clicking, or with several administrators behind one address,
  the web interface showed "Restow could not be loaded": reading one's own session was
  rate-limited like a sign-in, and the counter only reset after 10 seconds without any
  page load. Reading the session is no longer limited; sign-in, second factor and
  password limits stay.
- Every Proxmox VE page asked the api under a doubled path (`/api/v1/api/v1/pve`)
  and got 404.
- `MAIL_TRANSPORT`, `SMTP_*` and `GRAPH_MAIL_*` from the environment were read but
  never used for sending; they apply again when nothing is saved in the web interface.
- The own-app guide named read-only permissions (Mail.Read, Files.Read.All), with which
  every restore fails.
- Discord answered 400 to webhooks in Restow's own format; chat services' 4xx answers
  now end a delivery at once instead of retrying.
- Webhook alerts were logged as sent when they were only queued.
- "Chain intact" checked only stored hashes, so deleting the newest entries passed.
- Overview › Statistics kept showing all tenants after switching into a tenant.
- Moving the authenticator app to a new phone switched the old one off before the new
  one was confirmed.

### Security

- A provider member limited to some tenants could read the statistics totals and the
  tenant table of all tenants (Service Provider with tenant-limited members, up to
  0.2.2). Fixed; nothing to do beyond updating.

### Upgrade Notes

New image; migrations run on start. Six migrations: `0026_webhook_format`,
`0027_job_archive`, `0028_pve`, `0029_warning_acknowledgements`,
`0030_mail_transport_google`, `0031_report_rule_overdue_deadline` (duration on the verification installation: to be
filled in).

- New optional environment variables: `RESTOW_MOUNTER_IMAGE` (the mounter pins it on
  its first start; leave empty) and `RESTOW_MOUNTER_URL` (default
  `http://mounter:8091`).
- The setup notice changed (storage location, restore check): every installation asks
  its provider admin once to accept it again.
- `docker-compose.yml` gains the `mounter` service in the profile `mounts`; replace
  your compose file with the one of this release (the updater does this for you).
- Rollback: restore the database dump taken before the update and start the 0.2.2
  images; migrations are not reversible.

### Known Issues

- Proxmox VE was tested against real qemu-nbd, qemu-img and restic, but not yet on a
  Proxmox VE host; treat it as a preview.
- NFS mounts, Microsoft 365 and Google notification mail and the chat webhooks were
  tested against fakes only.
- Archive immutability on local and NFS storage is enforced by the application only.

### Verification

Before the tag, on 2026-10-08: lint, typecheck and the full test suites with Postgres 16
and restic 0.19.1 (apps/api 3214, apps/web 3721, apps/worker 434, packages/core 1976,
ee/api 243, ee/web 176, packages/i18n 259, apps/scheduler 65, packages/db 144), the Go
agent and `restow-pve` with `go test -race`, the agent integration tests against real
restic and rest-server, the PVE helper end to end against qemu-nbd, qemu-img and restic,
the Perl shim tests, the installer tests (624) and shellcheck. The release pipeline adds
the image builds, the release smoke checks and the scans below. Not run against a real
Proxmox VE host, NFS server, Microsoft 365 or Google Workspace tenant (see Known Issues).

## [0.2.2] - 2026-10-06

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.2.2 lets every Microsoft 365 source connect either through the consent
invitation or through a Graph app of its own, connects the tenant the backup app lives
in without a consent link, fixes the Hetzner Object Storage preset and the Object Lock
detection, and adds an alpha channel for test builds to the updater tab. Updating needs
no migration and no manual step; read the Upgrade Notes if you want to test alpha builds.

### Breaking Changes

None.

### Added

#### Microsoft 365

- **A Graph app of your own for a source (all editions).** Besides the consent
  invitation with the shared backup app, a source can be connected through an app the
  customer created by hand in their own tenant (tenant ID, application ID, client secret
  or certificate). A token for exactly that tenant is the proof; the credential is sealed in the
  organisation's secret store and never shown again, and entering new values replaces it.
  The worker, the group picker of the directory and the permission check use the source's
  own app. Sources with their own app have no consent link. The connection card names the
  organisation the source belongs to before anything is connected.
  See docs/ENTRA-SETUP.md ("Alternative: eine eigene App pro Quelle").
- **The tenant the backup app lives in connects without a consent link.** "Connect own
  tenant directly" on the source page (provider owners only) uses a working app token
  for the home tenant as proof, so the consent round trip, which failed with
  AADSTS700016 there, is skipped. It needs the directory (tenant) ID (a GUID) of the app
  under Settings, Microsoft 365.

#### Updates

- **Alpha channel for test builds.** Builds of the `alpha/*` branches
  (`.github/workflows/alpha.yml`) push unsigned images to
  `ghcr.io/restow-backup/restow-alpha` and announce themselves as pre-releases of the alpha
  repository. On Installation, Updates, "Use the alpha channel" selects that source in one
  click. The tab warns while the alpha source is selected and while the updater does not
  verify signatures (the updater now reports this as `signatureChecks`).

### Changed

- The Installation section of the menu is pinned to the bottom, set apart and labelled as
  applying to every organisation of the installation, so installation-wide settings are
  told apart from those of the active organisation.
- The Hetzner Object Storage preset has a location selector (Falkenstein, Nuremberg,
  Helsinki) that sets endpoint and region together.

### Fixed

- A source for the tenant of the backup app could not be connected: the page only knew the
  consent link, which Entra refuses for an app that is not installed in that tenant (AADSTS700016).
- A bucket with a dot in its name could not be reached with the Hetzner preset, because the
  provider's wildcard certificate does not cover the extra label; such buckets are now always
  addressed by path.
- A bucket created with Object Lock was shown as "not active": S3-compatible services such as
  Hetzner answer in another case or send only the default rule, which the detection did not
  accept.

### Security

- The dependency audit failed on new advisories in the test tooling (`tinypool` below
  2.1.2 and `source-map-js` below 1.2.2, both reached only through `vitest`). Neither is part
  of a shipped image; both are overridden to the patched versions.
- The images apply the Debian security updates of the base image when they are built. The
  release smoke refused the first 0.2.2 build because the base image still carried
  `perl-base` 5.36.0-7+deb12u3, which has three critical vulnerabilities fixed in
  5.36.0-7+deb12u4. No release image ever contained the unpatched package.
- Connecting the tenant of the backup app without consent is restricted to provider owners,
  to the home tenant set by the provider (a GUID), and to a source that is not connected yet, so
  no organisation can bind a foreign tenant this way.
- The credentials of a source's own Graph app are sealed with the organisation's key, are never
  returned by the API and are not written to the audit log.

### Upgrade Notes

Kind of update: new image, no manual steps. Follow [Updating](docs/UPDATING.md): in the
updater tab, or `docker compose pull && docker compose up -d`.

- Database migrations: none.
- New or changed environment variables: none. To test alpha builds, set
  `RESTOW_UPDATER_IMAGE_REPOSITORY`, `RESTOW_UPDATER_WEB_IMAGE_REPOSITORY` and
  `RESTOW_UPDATER_VERIFY_SIGNATURES=false` once on a test installation (docs/UPDATING.md,
  "Alpha builds"). Do not do this on an installation with production data.
- Expected downtime: the containers restart once.
- Rollback: the previous tag plus `docker compose up -d`; no migration ran, so no database
  restore is needed.

### Known Issues

- Connecting through a Graph app of your own and connecting the home tenant directly were
  tested with unit tests and the CI suites only, not against a real Microsoft 365 tenant. The
  Postgres-backed paths of the new routes have no tests of their own yet.
- The Hetzner preset and the Object Lock detection were not tested against a real Hetzner bucket.
- A source connected by consent cannot be switched to a Graph app of its own in the interface.
- The alpha channel needs a repository secret (`ALPHA_RELEASE_TOKEN`) and a first commit in the
  alpha repository before builds are announced to the updater.
- A tag signature is reported by the release workflow but not required for this release.

### Verification

Verified by the continuous integration of the release commit: lint, type check, build of all
packages and of the web bundle, unit and Postgres test suites, installer tests, dependency
audit and licenses, secret scan, workflow lint, the Go agent, and the build of the full and
Community images.

Run locally before the release: unit tests of core (1930 tests), api (2150), worker (248) and
web (the storage, sources, updates and layout suites, all passing).

Not run: any check against a real Microsoft 365 or Hetzner account. The release smoke checks
of the pipeline are added below by the release workflow.

## [0.2.1] - 2026-10-03

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.2.1 backs up a machine only once it is in a backup job and shows every
machine without one, lets you assign a machine to a person of the directory, adds
context menus to the tables, puts machines and mailboxes on one restore-point
timeline, makes the installation's default storage configurable in the web
interface and lets the opt-in updater start with one command and update itself.
Updating runs one additive migration; read the Upgrade Notes if you enabled the
updater on 0.2.0 or run agents older than 0.2.1.

### Breaking Changes

- **A machine in no backup job is not backed up.** A newly enrolled machine gets
  the schedule `none` and starts backing up once it is a member of a job. A machine
  that leaves its job (removed as a member, left out of a replaced scope, or its job
  deleted) goes back to `none` with a new configuration version, and a backup
  request that has not started yet is dropped. Machines that are in no job at the
  time of the update keep running their own configuration; only newly enrolled
  machines and machines leaving a job wait. To keep a machine backed up, put it
  into a job (Servers & endpoints > Jobs, or "Create a job" / "Add to job..." in
  the machine table).
- **API: backups of a machine need a job.** `POST /api/v1/endpoints/:id/tasks`
  with `backup_now`, and `PATCH /api/v1/endpoints/:id` with a schedule other than
  `none`, answer 409 `urn:restow:problem:endpoint-no-job` for a machine in no job.
  The machine list marks such a machine with the attention reason `no_job`.
  Scripts that trigger machine backups must add the machine to a job first.

### Added

#### Machines and backup jobs

- **Machines without backup are visible** (all editions, Servers & endpoints >
  Machines). The inventory has a "Backup job" column with the job as a link or a
  "Without backup" warning badge, a filter "Without backup / In a job", and a
  banner counting the machines without backup. Job administrators get "Create a
  job" (the job editor with the machine preselected) and "Add to job..." (moves the
  machine after a confirmation when it is in another job) on each row and on the
  machine page. "Back up now" is disabled for a machine in no job, and the enroll
  dialog says that a new machine is backed up only in a job.
- **The 0.2.1 agent waits for a job.** Under the schedule `none` it starts no
  scheduled backup, ignores a backup request, and `restow-agent status` says it is
  waiting for a backup job.
- **Assign a machine to a person** (all editions). A machine can be assigned to a
  person of the tenant's protection directory (a user of the directory, not a login
  account): an "Assigned to" column in the machine table (sortable, filterable by
  person and by nobody, found by the search), an "Assign to..." dialog that
  searches the directory and removes an assignment, and the same on the machine's
  overview and General settings. The assignment is audited as `endpoint.assigned`
  and cleared when the person leaves the directory. API: `PATCH
  /api/v1/endpoints/:id` takes `assignedUserId` (422
  `endpoint-assignee-unknown` for anyone not in the tenant's directory), list and
  detail carry `assignedTo`, and `GET /api/v1/directory/people?search=` feeds the
  picker.
- **"Run now" on a machine job shows what happens.** The agent starts a requested
  backup at its next check-in (about every 5 minutes); until then the job and its
  members show "Queued" with the expected check-in, and the toasts say that the
  backup was requested or is already waiting.

#### Tables and restore

- **Context menus on table rows** (all editions). Right click, the context menu
  key, Shift+F10 or a long press on a touch screen open the row's actions in the
  machine, jobs, job members, protected objects (mailboxes) and the other tables
  with row actions; the "..." menu offers the same entries. Links, fields, selected
  text and Shift with a right click keep the browser's menu. Selectable tables get
  checkboxes, a selection bar and "New job from selection" on the context menu of a
  selected row. The jobs table gains Open and Open history; protected objects offer
  their restore points, a restore in the explorer, a new job with the object and
  the protection decisions.
- **File restore with machines and mailboxes on one timeline** (all editions).
  File restore lists the tenant's machines and mailboxes in one searchable list.
  Restore points are shown newest first, grouped by day under sticky separators
  (Today, Yesterday, weekday and date), with a jump to a date that lands on that
  day or the nearest earlier one; the Snapshots tab of a machine uses the same
  timeline. A mailbox's chosen restore point opens in the restore explorer. The
  machine table links to file restore for a machine.

#### Installation

- **Configurable installation default storage** (Installation > Default storage).
  The installation owner can save a local path or an S3-compatible bucket as the
  default storage in the web interface, with a recent sign-in. It is stored sealed
  with the master key and, once saved, wins over the `STORAGE_*` / `S3_*`
  environment; removing it brings the environment back. The page shows where the
  default comes from and the probe the server ran before saving. A change that moves
  the location is refused (409, tenants named) while any tenant keeps data on the
  current default, has it attached as a retired target, is migrating off it or has a
  storage job queued or running. A tenant's storage page always shows the
  installation default as a choice, with "Use installation default" while the
  tenant's own primary holds no data. API: `PUT` and `DELETE
  /api/v1/settings/default-storage`, audited.
- **The opt-in updater starts with one command.** `docker compose --profile updater
  up -d` is enough: `RESTOW_PROJECT_DIR` and `RESTOW_UPDATER_IMAGE` are optional.
  The project directory is mounted at `/project`, and on its first start the
  updater pins its own image by digest into `RESTOW_UPDATER_IMAGE`, so later
  rewrites of `RESTOW_IMAGE` do not reach it. The install script no longer writes
  `RESTOW_UPDATER_IMAGE`. See docs/UPDATING.md.
- **The updater updates itself.** After an image-mode update whose images passed
  the signature check, the updater pins `RESTOW_UPDATER_IMAGE` to the verified
  application image by digest and recreates itself through a short-lived helper
  container. Never after a source-mode update or with the signature check off;
  `RESTOW_UPDATER_SELF_UPDATE=false` switches it off. A failed self-update leaves
  the application update successful, and the Updates tab shows the command that
  finishes it.
- **Switch a Community installation to the full build** (Community build,
  Installation > Edition). The section names the build, lists what Business and
  Service Provider add and offers a one-way switch to the full build of the same
  version: with the updater (owner role, recent sign-in, audited as
  `update.build_switch.scheduled`; the full images are verified against the
  release signature of the tag, with database dump, health check and rollback), or
  by hand with the two `.env` lines it shows. A license key can be stored on the
  Community build; it is kept sealed until the full build verifies and installs it,
  and a rejected key is dropped and audited. There is no switch back to Community.
- **"Hide Start"** in the popover of the sidebar's setup guide removes the Start
  entry in every tenant for that user (remembered in the browser, with an undo
  toast); the setup steps stay on each tenant's page under "Show setup steps".

#### Public demo

- **Simulated live runs.** The demo's agent sidecar plays backups of the two
  simulated machines through the real agent API with live progress, about one in
  ten finishing partial. Configurable with `RESTOW_DEMO_SIM_RUNS`,
  `RESTOW_DEMO_SIM_INTERVAL_SECONDS`, `RESTOW_DEMO_SIM_MIN_DURATION_SECONDS`,
  `RESTOW_DEMO_SIM_MAX_DURATION_SECONDS` and `RESTOW_DEMO_SIM_PROGRESS_SECONDS`
  (deploy/demo/README.md, "Simulated live runs"). The seed puts the demo machines
  into a daily machine job, since a machine in no job is not backed up.

### Changed

- **Linux servers back up application data by default.** The server profile's
  default paths add `/opt`, `/usr/local`, `/var/lib` and `/var/backups` to `/etc`,
  `/home`, `/root`, `/srv` and `/var/www`, and exclude `/var/lib/docker`,
  `/var/lib/containerd` and `/var/lib/apt/lists`. These are the defaults a newly
  enrolled server starts with; the client profile is unchanged. Databases under
  `/var/lib` are backed up as files: for a consistent copy, add a dump command as a
  hook before the backup.
- **IMAP sources lead to the mailbox passwords.** In "one password per mailbox"
  mode, editing a source offers "Manage mailboxes and passwords" (the directory
  filtered to that source), and a new source says where the passwords go after
  saving. Entering `outlook.office365.com` or another Microsoft IMAP host shows that
  Microsoft has disabled password sign-in there and points to the Microsoft 365
  connection.
- **Adding mailboxes** shows the source's login mode with a link to change it, a
  password (and optional username) field per mailbox on a source with one password
  per mailbox, and afterwards a list of each mailbox as new or already listed and
  whether a password is set. Pasted CSV keeps working.
- **Removing a mailbox that has backups** explains that backups are never deleted
  as a side effect, stay restorable and expire with retention, and offers "Exclude
  from protection"; under a legal hold it says so, also when a delete is refused.
- **Machine settings use the full width** in two columns from the xl breakpoint,
  with a sticky column of jump links from the lg breakpoint.
- **File restore without the machine dropdown:** the machines are a searchable list
  beside their restore points; with a single machine it is chosen right away.
- **SMB/CIFS is no longer named as a supported storage mount.** Network storage for
  local targets is NFS only in the interface, the API description and the docs.
  Existing mounted paths keep working.
- **The Updates tab explains the updater:** choosing an update source does not
  start it, the one command that does, that the updater is the application image,
  and the self-update state.
- **A switch from Community to the full build is worded as a switch** ("switch to
  the full build (0.2.1)") in the run card, maintenance banner, modal and toasts,
  not as an update.
- **Dependencies** (Dependabot #14, patch and minor): hono 4.13.11, mailparser
  3.9.31 (linear quoted-printable decoding), nodemailer 10.0.12, smtp-server
  3.19.15, react-resizable-panels 4.14.1, recharts 3.10.1 and @aws-sdk/client-s3
  3.1143.0. No configuration, API or database change; THIRD_PARTY_NOTICES.md is
  regenerated.

### Fixed

- **A new Linux server backed up almost nothing** (about 2 MB): the default paths
  left out `/opt`, `/usr/local` and `/var/lib`, where servers and LXC containers
  keep their application data (see Changed).
- **"Run now" on a machine job looked as if nothing happened.** The request stayed
  invisible until the agent's next check-in and the toast said nothing started; the
  open request is now read and shown as queued.
- **The IMAP password column was a dead end** in "one password per mailbox" mode; it
  now leads to where the passwords are set.
- **Long webhook URLs pushed the delete dialog wider than the screen** (a Discord
  webhook URL is one unbreakable word); the description wraps now.
- **A long press on a touch screen opened an empty row menu**, because no context
  menu event fires there; the entries are read when the menu opens.
- **Listing the tenants that keep data on the default storage scanned every pack**;
  it uses an indexed probe per tenant now.

### Security

No Restow advisory or CVE is fixed in this release. Two points concern the parser
update and the updater's trust model.

- **mailparser 3.9.31 fixes quadratic quoted-printable decoding** (a crafted
  message made decoding slow). Restow up to 0.2.0 already contained it by parsing
  mail in isolated processes with time limits, so it could not stall the service;
  the update is defence in depth and needs no action.
- **The updater now changes its own image.** After a successful image-mode update,
  the release signature, verified by cosign against the release workflow identity
  of the tag and Sigstore, is what lets the updater (which holds the Docker socket)
  replace itself with the new application image, pinned by digest. Before, the
  updater's image changed only by hand. Set `RESTOW_UPDATER_SELF_UPDATE=false` to
  keep it that way.
- **`pnpm audit --prod`:** no high or critical findings; 4 moderate ones in
  transitive dependencies that are not reachable at runtime: esbuild 0.18 (through
  drizzle-kit, its development server only), vitest and @vitest/mocker 3.2 (a peer
  of better-auth, not loaded in production) and uuid 8.3 (through @azure/msal-node
  v3, v5 and v6; the affected buffer API is not used).

### Upgrade Notes

Kind of update: new images, plus manual steps if you enabled the updater on
0.2.0. Order: back up (docs/UPDATING.md), replace `docker-compose.yml` if you use
the updater, pull the 0.2.1 images, start. Migrations run automatically at start.

- **Database: one additive migration, `0025_endpoint_assigned_user`.** It adds the
  nullable column `endpoints.assigned_user_id` with an index, a unique index over
  `users (tenant_id, id)` and a composite foreign key so that a machine's person
  always belongs to the machine's tenant. Nothing is deleted. Its duration was not
  measured on an installation with real metadata.
- **Machines without a job.** Machines that are in no job at the update keep
  running their own configuration. Newly enrolled machines and machines that leave
  a job wait for a job (see Breaking Changes).
- **Agents older than 0.2.1** do not know the schedule `none`. Until they update
  themselves (every 6 hours, or when a machine is next online), a machine with the
  schedule `none` gets no paths and no hooks from the server and reports one failed
  `no_paths` run per slot of its profile's default schedule, with a `backup.failed`
  alert each time; nothing is read or written. The agent's self-update ends it. If
  you paused agent updates (Tenant page > Agents), resume them or put the machine
  into a job.
- **If you enabled the updater on 0.2.0:** before or with the update, replace
  `/opt/restow/docker-compose.yml` with the one of the 0.2.1 release assets (the
  `updater` service now falls back to `RESTOW_IMAGE` when `RESTOW_UPDATER_IMAGE` is
  empty and mounts the project directory at `/project`). Install 0.2.1 from
  Installation > Updates, then delete the `RESTOW_UPDATER_IMAGE` line from `.env`
  (or set it to the 0.2.1 application image) and run
  `docker compose --profile updater up -d updater` once. From then on the updater
  follows signed updates itself.
- **Environment variables:** new `RESTOW_UPDATER_SELF_UPDATE` (optional, default
  `true`: the updater moves itself to a verified release after an image-mode
  update); new `RESTOW_DEMO_SIM_*` (public demo only). `RESTOW_UPDATER_IMAGE` and
  `RESTOW_PROJECT_DIR` become optional.
- **Default storage:** once a default storage is saved under Installation > Default
  storage, it overrides `STORAGE_*` / `S3_*` from the environment; removing it there
  brings the environment back. Nothing changes until you save one.
- **Downtime:** the containers restart and the migration runs at start.
- **Rollback:** the previous tag (the 0.2.0 images) plus `docker compose up -d`, and
  restore the database dump taken before the update, because a migration ran and
  migrations are not reversible.

### Known Issues

- **No migration back to the installation default:** a tenant whose own primary
  storage already holds data cannot move back to the installation default.
- **Staged uploads and exports are not counted as data on the default storage**
  when the server decides whether the default may move.
- **A default-storage change made by another API process is picked up within 30
  seconds**, not at once.
- **The switch to the full build and the updater's self-update were not exercised
  end to end with a real Docker daemon**; they are covered by unit and PostgreSQL
  tests only.
- **The integration API does not expose `assignedTo` yet.**
- **Demo only:** simulated runs report made-up sizes while reusing a snapshot of
  about 1 MB.
- **Not part of this release:** the Windows agent and Proxmox.
- Microsoft 365 backup and restore have still never run against a real Microsoft 365
  tenant; they are covered by tests against a simulated Graph API.

### Verification

Local runs on 2026-10-03 in a Linux container, on the release candidate before
the version commit; the release pipeline repeats CI and runs the smoke on the
tag. No Microsoft 365 development tenant was used.

- **Lint and typecheck** over every workspace passed.
- **Unit suites** passed: packages/core 1919, apps/api 2161, apps/worker 248, ee
  174, apps/web 3461, packages/i18n 244, demo seed 204, packages/db 143 (including
  its PostgreSQL tests).
- **PostgreSQL suites** against a local PostgreSQL 16 with restic 0.19.1 passed:
  apps/api 762 (including the endpoint suites), apps/worker 96, ee 66.
- **Endpoint agent:** `go vet` and `go test` passed.
- **Installer:** `deploy/install/test.sh`, 601 checks passed.
- **Not run here, and so not claimed:** the Docker image build, the release smoke
  (`scripts/smoke`), the updater end-to-end test, and runs against real Microsoft
  365, IMAP or S3 services. They run in CI and the release pipeline; this section
  is completed with the smoke reports of the pipeline run.

## [0.2.0] - 2026-10-03

Beta release. Run it alongside your existing backups, not as your only one, until
you have verified restores against your own data.

### Summary

Restow 0.2.0 reorganises the web interface around three levels (the installation,
a tenant, all tenants), adds backup jobs that replace per-object schedules, and
shows running backups live with throughput charts and a History page. Updating
from 0.1.0 runs three additive database migrations and, on the first start, moves
your backup and restore-check schedules and your machines into jobs without
deleting anything; plan a few minutes for it and read the Upgrade Notes first. The
install script now covers installations behind a reverse proxy with an encrypted
hop, which needs the new `docker-compose.yml` of this release.

### Breaking Changes

Three things behave differently for scripts and integrations that talk to the
API. Nothing changes for the data in your repositories or for the agent API
that installed agents use.

- **`POST /api/v1/setup` requires `providerName`.** The setup wizard asks for the
  name of your own organisation, and the call that sets up an installation now
  needs it. A script that sets up an installation without a browser has to add
  the field; without it the call is refused with 422.
- **Backup and restore-check schedules are created through jobs.**
  `POST /api/v1/schedules` with kind `backup` or `verify` answers 422
  (`kind_replaced_by_jobs`). Maintenance schedules (retention run, storage check,
  directory sync, archive sync) are unchanged. Create a backup job instead
  (`POST /api/v1/backup-jobs`, or Mail & SaaS > Jobs in the web interface).
  Schedules that existed before the update keep their rows and are shown with
  `supersededByJobId`.
- **A machine that belongs to a job is configured from the job.**
  `PATCH /api/v1/endpoints/:id` answers 409 `endpoint-config-managed-by-job` when
  it would change folders, exclusions, hooks, bandwidth or the schedule. Change
  them on the job, or take the machine out of the job first. Display name, the
  power switch and the storage budget stay editable on the machine.

Web addresses did not break: every old address (`/settings`, `/sources`,
`/schedules`, `/backup`, `/jobs/<run id>`, `/audit` and more) redirects to its new
place and keeps its query, so bookmarks and links in mails keep working.
`/api/v1/jobs` keeps its meaning and its shape; `/api/v1/runs` is the new,
documented name for the same list.

### Added

#### Backup jobs

- **Jobs.** A job is the definition of what is backed up, when, where and for how
  long, over many mailboxes, OneDrives, IMAP accounts or machines at once.
  - **Mail jobs** (Mail & SaaS > Jobs) have a backup schedule, an optional
    restore-check schedule, a retention policy (or the tenant default) and a
    scope: the objects you pick, or "every object that is in no other job", which
    also catches objects added later (one such job per tenant). An object belongs
    to at most one job.
  - **Machine jobs** (Servers & endpoints > Jobs) cover servers and clients with an
    agent: a schedule (every N hours, daily at a time, or when the machine
    connects), folders, exclusions, a bandwidth limit, optional hooks and how many
    daily, weekly and monthly restore points to keep.
  - **Per-member overrides.** One mailbox can run on its own schedule, one machine
    can have other folders, exclusions, bandwidth, hooks or retention. An override
    replaces the job's value for that member.
- **The job pages and the editor.** `/jobs?type=mail` and `/jobs?type=endpoint`
  list the jobs with scope, schedule, repository, last and next run, status and
  the result of the last restore check (green only for a passed restore check). A
  job opens in tabs (Overview, Scope, Settings, Runs). The editor is a side sheet
  that works with the keyboard; for machine jobs it shows the folders as a tree
  read from the latest backup, offers exclusions as chips (videos, disk images,
  temporary files, installers, music, trash and caches, your own patterns, "skip
  files larger than X GB") and takes a bandwidth limit and hooks.
- **Run now**, per job or for selected members.
- **A default mail job for new tenants.** The first active source of a tenant
  creates one mail job over all objects (backup every 8 hours, restore check every
  Sunday at 03:00).
- **Bandwidth time windows.** A machine job keeps its upload limit in kbit/s as the
  default and can add windows that set another limit for certain days and hours
  (for example Monday to Friday 08:00 to 18:00: 1000 kbit/s; 0 means unlimited). A
  window may cross midnight, windows must not overlap (the editor and the API name
  the later one), the times are read in the time zone of the job's schedule, and
  the limit that applies when a run starts is used for the whole run. Up to 24
  windows per job; per machine they are overridden together with the limit. No
  agent update is needed: the server picks the limit when the agent asks for its
  configuration.
- **The size limit works.** Agent 0.2.0 passes "skip files larger than X GB" to
  restic (`--exclude-larger-than`); the run log says so.

#### Live runs, History and the run drawer

- **Live runs.** One event stream per browser tab (`GET /api/v1/live`) carries
  running backups with their progress, the jobs' state with last and next run and
  the machines' connection; pages stop polling while it is open. The top bar says
  "Live, updated 4 s ago", "Connecting" or "Not connected, retrying", and the pages
  fall back to polling when the stream is lost.
- **Throughput and sparklines.** Running backups record what was read and what was
  written to the repository (up to 300 points per run) and show progress, speed, a
  sparkline and the time left in the job list and in History.
- **The run drawer.** A click on a job row or a History row opens the run in a
  panel from the right: state, progress, summary, two charts on one time axis (one
  crosshair, keyboard operable), the objects of the same backup run, the timeline
  and the actions (cancel, retry, edit the job). The address carries `?run=<id>`.
  The transfer chart shows an average over 15 seconds, because data reaches the
  repository in packs.
- **History** (`/history`) lists every run of the tenant, the server's and the
  agents', in tabs (all, backup, restore, restore check, export, import,
  maintenance) with a filter per job and paging. A retried restore check is one row
  ("attempt 3 of 6").
- **Progress every 5 seconds (agent 0.2.0)** instead of every 10, so the charts get
  twice the resolution.

#### Interface structure, tenants and branding

- **Three levels.** The menu is organised as Daily, Mail & SaaS, Servers &
  endpoints, Tenants and Installation. The tenant switcher moved to the top of the
  sidebar, with a gear for the active tenant's settings; the page header names the
  level ("Installation", "Own organisation", "Tenant: ...", "All tenants").
- **The installation page** (`/installation/<section>`): Server, Notification mail,
  Microsoft multi-tenant app, Journal receiving (Business), Default storage (with a
  test that belongs to no tenant), Provider API (Service Provider), Updates,
  License and About. Sections your edition does not include stay visible with a
  lock. Provider roles that may look but not change see the forms closed with a
  sentence.
- **The tenant page** (`/tenants/<tenant>/<section>`): Overview, Connections,
  Protection, Jobs & schedules, Backup retention, Storage, Agents, Archive,
  Notifications, Integrations, Members, Audit log and Master data. A tenant's own
  administrator sees their tenant's page and no other. "Connect Proxmox" is
  announced on the Inventory page as "Soon" and starts nothing.
- **Your own organisation.** Every installation can mark one tenant as the
  operator's own (`kind` internal), listed first, protected from deletion and not
  counted as a customer in provider figures. The setup wizard asks for its name and
  creates it with its own key and two alert rules.
- **"All tenants" scope** for provider administrators: the overview sums the
  recovery readiness over every tenant and lists "Tenants by need for action"; pages
  that exist only per tenant ask you to choose one. The entry that lists tenants is
  now "Manage tenants".
- **"Start" in the menu** replaces the setup card: it shows how many of the seven
  steps are done and opens a popover with the steps. The notification mail is the
  one optional step; an installation that skipped it sees "Start" disappear once
  the other six are done.
- **Recovery readiness is linked.** Every row of the readiness tile opens
  `/verify?state=<state>`, with chips and counts for the five states.
- **Brand colours and a second colour scheme.** The interface uses the Restow brand
  colours (Limestone, Nile, Lapis); "Neutral" is the black-and-white look of 0.1.0,
  chosen per browser in the user menu, in the command palette and on the sign-in and
  setup pages. Inter Tight and IBM Plex Mono are bundled into the web image as
  `woff2` files (about 320 KB) and served from `/assets`; nothing is fetched from
  outside and the Content-Security-Policy is unchanged.
- **Wide tables scroll inside their own frame** with the first column pinned
  (two for the audit log), reachable with the keyboard; data views use the full
  width of the content area.

#### Installation and setup

- **The install script explains itself and asks how Restow is reached**: public
  with its own certificate, behind a reverse proxy you run, or local evaluation.
  Every existing option still works; `--non-interactive` asks nothing.
- **Behind a reverse proxy: `--behind-proxy`** (`--domain`, `--proxy-ip`). Restow
  then needs no public DNS record, no certificate of its own and no inbound port
  from the internet. The hop to the proxy is encrypted by default (new setting
  `RESTOW_EDGE_TLS=internal`; the edge shows a certificate from Caddy's own
  authority and the script copies its root certificate to
  `/opt/restow/edge-root-ca.crt`). `--proxy-hop http` selects the unencrypted hop,
  only for a proxy on the same host or in an isolated network; the script says so.
  `RESTOW_HTTP_PORT` and `RESTOW_HTTPS_PORT` now accept an address such as
  `192.168.1.50:443`.
- **The end of the installation shows the address and the setup token**, and where
  a proxy must forward to. The token goes to the terminal only, never to
  `/var/log/restow-install.log`.
- **The setup wizard starts with the language** (English or Deutsch, also the
  language of your own organisation) and has seven steps. The notification mail can
  be skipped ("Skip for now"); `POST /api/v1/setup` accepts `language` and an absent
  `mail`.

#### Tenants and notifications

- **Agent updates are paused once per tenant** (Tenant page > Agents), which also
  covers machines enrolled later. A machine with a pause of its own (the old way)
  stays paused and is listed as an override with "Resume this machine" and "Resume
  all".
- **Tenant administrators may read their tenant and edit its notification
  recipients** (`GET /api/v1/tenants/:id`, `PUT
  /api/v1/tenants/:id/notification-recipients`), and have an Audit log section on
  their tenant page.
- **`GET /api/v1/history`, `GET /api/v1/history/:id`, `GET /api/v1/live`,
  `/api/v1/backup-jobs`** (session API of the web app), `kind` and `customerNumber`
  on tenants (`GET /api/v1/me`, `GET /api/v1/tenants`, `GET
  /api/v1/provider/tenants`), `widgets` and `provider` parameters on `GET
  /api/v1/dashboard`, and `PUT /api/v1/settings/mail/not-needed`. The integration
  API is contract 1.2.0 (additive): the runs are also available as `/runs`,
  `/runs/{id}`, `/runs/backup` and `/runs/{id}/events`.
- New audit actions: `backup_job.created`, `.updated`, `.deleted`, `.scope.changed`,
  `.run_requested`, `.migrated` (written by the system), `tenant.internal.marked`,
  `tenant.internal.unmarked`, `settings.mail.not_needed`,
  `setup.internal_tenant_failed`.

### Changed

- **Schedules now hold only maintenance** and the schedules of an older release
  that no job could take over. A restore check after every backup follows the job;
  retention follows the job that names a policy (a policy scoped to one object still
  wins), and a retention policy that a job names cannot be deleted (409).
- **Saving the notification recipients now changes who is mailed.** Each category
  (failed jobs, readiness turning red, weekly report) is carried by one rule of the
  tenant, kept up to date from the next alert on. Before, the recipients were used
  once to create rules and later edits changed nothing. The recipients field of such
  a rule is read-only in the alert editor.
- **The default storage counts as tested once the installation tested it**, whether
  the tenant or the installation ran the test; a newer failed test shows the step
  as failing.
- **Provider figures no longer count your own organisation as a customer.** Its
  objects, failures, mailboxes and storage are still part of the sums; the license
  audit entries count customers only.
- **Texts follow the level.** Community and Business pages say "your organisation",
  never "tenant".
- **Error text and destructive buttons are easier to read in light mode** (red text
  contrast now at least 4.5:1, amber of the "Soon" badge a hair darker).
- **Green means proof only.** A backup that merely completed is Lapis in the PDF
  statistics report, as in the web charts.
- **Small headings and badges are in sentence case**, the wordmark reads "restow
  backup suite" (your own `RESTOW_PRODUCT_NAME` is shown as written), and PDF
  reports follow the brand palette with the standard PDF fonts.
- **Capacity planning** (Installation, formerly "Resources") announces 0.5.0.
- **Where things moved.** Settings > General, Mail, Microsoft 365, Updates, About,
  Danger zone and Integrations > Provider keys are sections of Installation; Sources,
  Imports, Protected objects, Schedules, Retention, Repositories, Alert rules,
  Integrations, Members and the tenant detail page are sections of the tenant page;
  `/backup` leads to `/jobs?type=mail`.
- **`docker-compose.yml` of the release passes `RESTOW_EDGE_TLS` to the edge** and
  documents that the two published host ports accept an address;
  `RESTOW_EDGE_TLS` is empty in `env.example`.
- **Dependabot groups its updates** and no longer runs CI twice for its branches;
  Hono 4.13.10, better-auth and its passkey plugin 1.7.6, TanStack Router 1.170.40
  and Query 5.104.0 and react-hook-form 7.89.0 were updated (patch and minor, no
  configuration, API or database change). The build stage `agent-dist` starts from
  Alpine 3.24; Alpine is not part of the shipped image.
- **`scripts/release/sign-agent.sh` runs from any directory** and the release
  workflow explains why a tag signature is not verified (and refuses it when the
  repository variable `REQUIRE_SIGNED_TAGS` is `true`). Release tooling; operators
  are not affected.

### Fixed

- **Saving a migrated job reset its timer.** The schedule before and after an edit
  was compared by how its JSON was ordered and spelled, not by its meaning; it is
  compared by meaning now, so saving a job without changing its schedule keeps the
  next run.
- **Editing notification recipients later changed nothing.** Recipients were only
  used when the tenant was created; saving them now updates the rules (see
  Changed).
- **A tenant that tested the default storage kept the setup reason "the server's
  default storage has not been tested".** The test was recorded for the installation
  and the tenant only read its own; the newest test counts now.
- **A tenant administrator who opened another tenant's address saw "All tenants" in
  the header.** The header named the wrong level; it names the administrator's own
  level and the page belongs to Tenant settings in the menu.
- **Tenant page > Storage showed two "Repositories" headings.** The list is a
  region of that name with its explanation.
- **The mail preview tests failed on slow CI runners** (they gave the plain-text
  fallback half of a short time limit, which a loaded runner spent starting the
  parser process; this failed the v0.1.0 release CI three times). Each phase has
  its own limit now. The product's behaviour and its default limits are unchanged.

### Security

No advisory or CVE affects 0.1.0 and is fixed here. Two points concern the update
of the sign-in library and the new proxy mode.

- **Over-long passwords are refused before they are processed.** better-auth 1.7.6
  rejects a password longer than its configured maximum on sign-in and on the other
  password endpoints before it is hashed or compared. Restow accepted passwords of
  up to 256 characters before and now sets the maximum to 256 explicitly:
  **operators whose password is between 129 and 256 characters long are
  unaffected**. The limits are at least 12 and at most 256 characters, as before.
- **The hop between a reverse proxy and Restow is encrypted by default** with
  `--behind-proxy`. The plain HTTP hop (`--proxy-hop http`) sends session cookies
  and passwords unencrypted between the proxy and Restow, and port 80 is open to the
  network; use it only on the same host or in an isolated network. Docker publishes
  ports past `ufw`: behind a proxy, publish the edge's port on one address
  (`RESTOW_HTTPS_PORT=192.168.1.50:443`) or add a rule to Docker's `DOCKER-USER`
  chain.
- Typefaces are served by your installation; nothing is requested from Google Fonts
  or any other host.

### Upgrade Notes

Order: back up (docs/UPDATING.md), replace the compose file if you want the
encrypted proxy hop, pull the 0.2.0 images, start. Migrations run automatically at
start.

- **Database: five additive migrations, `0020_tenant_kind`,
  `0021_tenant_page_settings`, `0022_setup_mail_not_needed`, `0023_backup_jobs` and
  `0024_run_samples`.** They add
  columns and tables (with Row Level Security) and delete nothing; each is safe to
  run twice and needs no downtime. 0020 adds `tenants.kind`, 0021
  `tenants.agent_updates_paused` and `report_rules.recipient_category`, 0022
  `settings.mail_not_needed`, 0023 the tables `backup_jobs` and
  `backup_job_members`, `schedules.superseded_by_job_id` and
  `tenants.backup_jobs_migrated_at`, and 0024 the table `run_samples` and two byte
  columns on `job_progress`. Existing runs have no samples; their charts say "No
  measurements were kept".
- **Your schedules and machines become jobs when the API starts, once per tenant.**
  The step runs in the API process before it serves requests, one transaction per
  tenant. Nothing is deleted, and a second start finds nothing to do.
  - *Mail.* A tenant's enabled backup and verify schedules become one mail job
    ("Mail backup" or "Mail-Sicherung" after the tenant's language). A tenant-wide
    schedule becomes the job's schedule and the job covers every object, so mailboxes
    added later are backed up. A schedule of one object becomes that object's
    override only when it protects the object at least as well as the job's schedule
    at every time of day and week; otherwise it stays exactly as it was and keeps
    running next to the job, so no object is ever backed up less often than before
    (nights, weekends, monthly schedules and the further schedules of an object stay
    as they were). The next run times are carried over, so nothing runs early or is
    skipped.
  - *A tenant that already has a mail job* (the step failed at an earlier start and an
    administrator created a job by hand) keeps all its schedules; they run next to
    that job. The tenant's audit entry lists them (reason `mail_job_exists`); switch
    them off under Tenant settings > Jobs & schedules once the job covers the same
    objects.
  - *Replaced schedules stay on record* with `superseded_by_job_id`; the scheduler no
    longer plans them and the API refuses to change them.
  - *Machines.* Active machines with the same profile, operating system and schedule
    become one job (for example "Linux servers · daily 02:00"); what most machines of
    a group share is the job's, a machine that differs gets an override with just the
    differences. Revoked machines are left out. The step checks that the job
    reproduces every machine's configuration exactly: nothing is rewritten and no
    machine gets a new configuration version.
  - *Audit.* Every tenant gets a `backup_job.migrated` entry written by the system
    with the numbers; the API log carries the totals at start.
  - *Failure.* If the step fails for a tenant, the API still starts, nothing of that
    tenant is changed, its old schedules keep running and the step is tried again at
    the next start. The API log names the tenant ("a tenant could not be moved to
    backup jobs and keeps its schedules"). Do not create a mail job by hand for such
    a tenant, or its old schedules and the new job both run.
- **Machines in a job are configured from the job.** Tenants created after the update
  do not get their machines grouped automatically: put a new machine into a job, or
  leave it with the configuration it enrolled with.
- **Encrypted proxy hop: replace `docker-compose.yml`.** The 0.1.0 compose file does
  not pass `RESTOW_EDGE_TLS` to the edge, and changing the image lines in `.env` does
  not replace it. To switch an installation behind a reverse proxy from the plain
  HTTP hop to the encrypted one: replace `/opt/restow/docker-compose.yml` with the one
  of the 0.2.0 release assets, set `RESTOW_APP_DOMAIN=<name>` (without `http://`),
  `RESTOW_EDGE_TLS=internal` and `RESTOW_HTTP_PORT=127.0.0.1:` in `.env`, run
  `docker compose up -d`, and set the proxy to scheme `https`, port `443`. In Nginx
  Proxy Manager add under Advanced `proxy_ssl_server_name on;`,
  `proxy_ssl_name $host;` and `proxy_buffering off;`. Without these steps an
  installation made with 0.1.0 keeps working unchanged: the edge behaves as before
  while `RESTOW_EDGE_TLS` is unset or `acme`, and the script never changes an
  existing `.env`. `--behind-proxy` itself needs release 0.2.0 or newer;
  `--proxy-hop http` works with any release.
- **Reverse proxies must not buffer `text/event-stream` for `/api/v1/live`.** The
  stream answers with `cache-control: no-cache` and `x-accel-buffering: no`, which
  nginx honours; switch response buffering off for that path on other proxies. If the
  stream cannot be held open, the indicator says so and the pages poll. One stream is
  held per open tab, and only while the tab is in front. A proxy must also pass
  `/assets/*` through unchanged, as it already does.
- **Agents update themselves.** An agent asks the server every 6 hours for a newer,
  signed agent (the 0.2.0 agent ships in the 0.2.0 image), checks the signature
  against the key compiled into it, replaces itself and its restic where the release
  pins another one and restarts its service. Machines that are off update when they
  are next online. The size limit and the 5 second progress need agent 0.2.0. If you
  paused automatic updates (Tenant page > Agents) or paused one machine, that machine
  keeps its old agent until you resume or install it again with the install command.
- **Service Provider installations: mark your own organisation once.** Sign in as an
  owner or administrator of the provider team; the overview asks you to choose the
  tenant that holds your own data or to create a new one. Until then everything works
  as before. A Community or Business installation with exactly one tenant marks it at
  the first start (audit entry, actor "system"); an installation with several tenants
  and no Service Provider key is asked the same question.
- **Automation:** every `POST /api/v1/setup` call needs `providerName`; the tenant
  lists are ordered own organisation first, then by name; scripts that created
  backup or verify schedules must create jobs. A script that runs the installer
  behind a proxy passes `--behind-proxy --domain <name> --proxy-ip <address>
  --non-interactive`; the setup token is not printed in a run without a terminal,
  read it from the API's log.
- **Rolling back to 0.1.x.** Migrations stay applied; 0.1.x ignores the new columns
  and tables and backups keep running, with these effects:
  - 0.1.x does not know `superseded_by_job_id` and plans every backup and verify
    schedule again, the replaced ones included. Their next run times stayed where
    they were at the upgrade, so right after the rollback every replaced schedule is
    overdue and runs once (a backup and a restore check of every covered object at
    once), then on its old cadence.
  - 0.1.x does not know jobs. A tenant whose first source was connected after the
    update has only its default mail job and no backup or verify schedule: nothing
    backs it up on 0.1.x until you choose "Apply recommended schedules" for it.
    Changes made to a job after the update do not exist on 0.1.x.
  - Machines keep the configuration last written to them, a job's later change
    included; the agent ignores `excludeLargerThanBytes`, and 0.1.x lets you change a
    machine's settings on its page again. A 0.1.x server sends the stored default
    bandwidth limit and never the size limit or time windows; windows stay in the job
    and apply again after the next update.
  - A pause of agent updates set on the tenant after the update is not honoured by
    0.1.x, which only knows the pause stored on the machines.
  - Updating to 0.2.0 again does not move a tenant twice. Schedules created on 0.1.x
    run next to the jobs (backups twice), changes made on 0.1.x to replaced schedules
    are ignored, and machine settings changed on 0.1.x are overwritten the next time
    their job is changed. Check each tenant's jobs and its "Jobs & schedules" section
    after updating again.
  - Run one scheduler version at a time. A 0.1.x and a 0.2.0 scheduler share the
    leader lock, so only one plans at a time, but each change of leader between them
    runs what the other left overdue.
- **Where to look afterwards:** the tenant's mail job under Mail & SaaS > Jobs, its
  machine jobs under Servers & endpoints > Jobs, and `backup_job.migrated` in the
  audit log.

### Known Issues

- Microsoft 365 backup and restore have still never run against a real Microsoft 365
  tenant; they are covered by tests against a simulated Graph API. Run Restow next to
  your existing backups and restore a test mailbox before you rely on it.
- **Jobs write to the tenant's primary storage target.** The editor shows it and the
  API refuses another; a repository per job comes later. A machine job cannot be
  paused (the agent decides when to back up; taking machines out of the job ends the
  management, not the backups), and restore checks of machines follow every backup
  with no cadence to set.
- **Schedules the migration could not take over** stay old-style schedules in Tenant
  settings > Jobs & schedules and keep running next to the job: an object's own
  schedule that pauses longer than the job's, the further schedules of an object
  that had several of one kind, a second tenant-wide schedule with another cadence
  and a cadence the scheduler cannot plan. Move such an object into a job with the
  schedule you want and then switch the old schedule off. A tenant without a
  tenant-wide schedule gets a job over exactly the objects that had one of their
  own; an object that had only one kind of schedule now also gets the other kind
  (more runs, never fewer).
- **A run keeps the bandwidth limit of its start**, and time windows apply to
  backups only, not to restores or restore tests. Throughput of an agent run is
  derived from the growth of the repository, so another machine writing to the same
  repository adds to it; runs started before the update and agents that report no
  progress have no throughput line.
- **Under "All tenants" there is no cross-tenant history, alert list or object
  list**; those pages ask for a tenant. The notifications bell, the Statistics tab
  and the command palette have no "All tenants" scope, and "Start" is hidden there.
- **The archive retention period cannot be changed yet** (8 years, not settable); the
  tenant page shows what applies. Google Workspace and Proxmox are announced, not
  built. Leaving an installation or tenant section with unsaved changes drops them.
- **Not looked at in a browser:** the layout of the seven-step wizard on a narrow
  screen was checked in code and tests, not by eye. `--behind-proxy` was verified
  against stub commands and a real Caddy edge, not on a VM with a real Nginx Proxy
  Manager since the encrypted hop was added; the plain HTTP hop is the configuration
  verified by hand on a Proxmox VM.
- **Deferred to 0.2.1:** context menus, the "assigned to" column and owner of a machine
  in the machine table, file restore from the machine table with the shared
  timeline, and simulated runs in the public demo.
- The checks listed as not run under Verification were not repeated for this
  entry; the release pipeline runs the smoke checks.

### Verification

Measured on 2026-10-03 on the release candidate (revision `9272693` plus the
uncommitted 0.2.0 changes; the tag commit differs and the release pipeline repeats
the smoke on it). Host: Apple M4 MacBook Air, macOS 26.5.2; Node 25.9.0, pnpm 9.15.9,
Go 1.27.1, restic 0.19.1 (the pinned binary of `agent/dist`), PostgreSQL 16.14
(local). No Microsoft 365 development tenant was used. Heavy steps ran one after
another with `VITEST_MAX_FORKS=3`.

- **Lint, typecheck, build:** `pnpm lint` (Biome over 2461 files, the `ee/` import
  boundary, the former-name and package-file guards), `pnpm build:libs` and
  `typecheck` over every workspace passed.
- **Test suites:** Vitest over 13 workspaces with the PostgreSQL suites and
  `RESTIC_BINARY` set: 770 test files, 9600 tests, all passed (apps/web 3352,
  apps/api 2825, packages/core 1914, apps/worker 379, packages/i18n 244, ee/api 238,
  demo seed 172, ee/web 177, packages/db 139, apps/scheduler 65, ee/licensing 59,
  packages/cli 32, ee/worker 4). The same run without `RESTIC_BINARY` passed 9463
  tests and skipped 137 (the restic-dependent ones). `deploy/install/test.sh`: 601
  checks passed under bash 3.2 (macOS).
- **Endpoint agent:** `gofmt -l` clean, `go vet ./...` and `go test -race ./...` passed
  for all packages.
- **Migrations:** 25 (0000 to 0024); the PostgreSQL suites ran against them.
- **Not run in this pass, and so not claimed:** the release smoke and image builds,
  Trivy, `pnpm audit`, the license check, gitleaks, ShellCheck, the updater
  end-to-end test, the installer on VMs and the upgrade path from a 0.1.0 database
  with the schedule migration (the migration is covered by its own PostgreSQL
  tests). The release pipeline runs the smoke for both builds on amd64 and arm64 and
  attaches the smoke reports; this section is completed with their result.

## [0.1.0] - 2026-10-02

Beta release. First public release of Restow. Run it alongside your existing
backups, not as your only one, until you have verified restores against your
own data.

### Summary

Restow 0.1.0 is the first public release of a self-hosted backup for Microsoft
365 (Exchange mail, calendar, contacts and OneDrive), IMAP mailboxes and, with
an agent, Linux and macOS servers and clients, written to encrypted,
deduplicated storage that you run and restored without ever overwriting an
original. It checks every week that a sample of each backup can be read back,
imports legacy mail files, keeps imported mail and, with Business or Service
Provider, Exchange Online journal mail in a hash-chained archive, and comes as
two builds: the full images, whose Business and Service Provider modules stay
locked until a license key is installed, and the Community images with the
Apache-2.0 core alone. It is a fresh installation only, because internal builds
before 0.1.0 cannot be upgraded, and Microsoft 365 backup and restore have been
tested against a simulated Graph API only, never against a real Microsoft 365
tenant (see Known Issues).

### Breaking Changes

None for operators of a public release: there is no earlier public release.

Internal builds 0.300 to 0.304 were never published, cannot be upgraded to
0.1.0 and are not migrated: 0.1.0 is a clean break. Environment variable
prefix, storage and key formats, key-derivation labels, license key prefix, API
key prefix and database names all differ from those builds, so nothing is
carried over. Whoever ran one of them installs 0.1.0 as a new installation (a
new database, a new `RESTOW_MASTER_KEY` and `BETTER_AUTH_SECRET`, an empty
storage location) and sets it up again, including new license and API keys and
new passkey and authenticator registrations. Data written by those builds can
only be read by the build that wrote it, with its master key.

### Added

#### Backup and restore

- Microsoft 365 backup: Exchange mailboxes (mail, calendar, contacts) and
  OneDrive, incremental via Microsoft Graph delta queries. Graph is the only
  Microsoft interface Restow uses; Exchange Web Services, which Microsoft
  switched off for Exchange Online on 1 October 2026, are not used.
- IMAP backup for arbitrary IMAP mailboxes over TLS with password
  authentication, restored by IMAP append. An IMAP source uses one of three
  login modes: one shared login for all its mailboxes, a separate login per
  mailbox (for hosters that give every mailbox its own password, with CSV
  import), or a master user (Dovecot separator or SASL authorization id).
  IMAP carries no calendar or contacts.
- Granular and complete restore: a single mail, a folder, a file, a file
  version or a whole account, into the original or another mailbox, OneDrive
  or IMAP account, or as a ZIP download. A restore always lands next to the
  original, never over it. The restore explorer previews and prints mail and
  shows the restore points in a timeline at the bottom edge. A message whose
  formatted view would take too long is shown as text, marked "Simplified
  view"; a message that cannot be read within the preview's time and memory
  limits shows its header data and can still be downloaded and restored.
- Self-service restore: a tenant member with the role "user" signs in and sees
  and restores only their own mailbox and OneDrive (matched by e-mail address).
  An administrator who restores someone else's data gives a reason, and the
  audit log records it as done on behalf of that person.
- Restore checks: every week (Sunday 03:00, Europe/Berlin, in the recommended
  schedule) and, while that schedule is enabled, after every backup, a random
  sample of the latest snapshot (20 mails and 20 files, plus a few calendar and
  contact items) is read back through the restore path and compared with the
  recorded hashes. Every protected mailbox, OneDrive, server and client shows
  its result on Daily › Recovery readiness (Ready, Attention, Not restorable,
  Not verified or No backup yet), all in one table. A check rates red only with
  evidence: data that is missing (a chunk the index does not know, or a data
  file every storage target says it does not have), data that does not match
  (hash or size, a chunk that is not the one its id names) or stored data that
  does not decode. A check the storage could not serve (a network error, a
  timeout, a 5xx answer, throttling, an error nobody recognises, a manifest the
  storage does not return) is "not completed": it rates nothing, changes no
  last check, sends no notification, `verify.completed` or `job.failed`, stops
  at the first such read and is repeated with the queue's backoff (three more
  attempts from two minutes); the last attempt ends without a rating and the
  next scheduled check tries again. A copy target that answers still serves the
  check. History shows such a check as "Not completed, will be retried" with
  its cause.
- Entra directory sync: users, mailboxes and OneDrives of a Microsoft 365
  tenant come in from Entra ID. Protection rules decide what is backed up
  (everyone, members of a group, or a selection), and single mailboxes can be
  included or excluded. Recommended schedules are applied once a tenant has an
  active source: backup every 8 hours, directory sync every 6 hours (full
  enumeration every `DIRECTORY_FULL_SYNC_HOURS`, default 24), restore check
  weekly, sampled storage check weekly, full storage check monthly, retention
  daily.
- Backup retention (Setup › Retention): how long restore points are kept, as a
  tenant-wide default or for chosen objects, from presets or custom tiers.
  Without a policy every restore point is kept.
- Standalone restore: `restow-restore` restores and verifies a snapshot from
  the storage and the key material alone, without a running Restow server or
  database, and detects a damaged byte. `restow-restore endpoint-password`
  opens the repository password of a server or client the same way (see
  Endpoint backup).

#### Storage

- Storage targets: local disk (the default, a Docker volume), S3-compatible
  object storage (Hetzner Object Storage, Garage, Wasabi, B2, AWS) and NFS or
  SMB shares mounted into the containers. Content-defined chunking,
  deduplication within a tenant, AES-256-GCM encryption with a key per tenant
  before anything is written.
- Several targets per tenant: a copy target that receives every new backup,
  promotion of a copy to primary, and replacing the primary either by moving
  all existing backups (copied and verified by SHA-256 before the switch) or by
  keeping them where they are. Admin › Repositories shows each target's health and
  whether an S3 bucket enforces Object Lock; it marks filesystem targets as
  "No hardware WORM". See Known Issues for what that means for the archive.
- Storage checks (scrub): a weekly sampled and a monthly full check of pack
  integrity.

#### Archive, import and export

- Exchange Online journal archive (Business and Service Provider): the
  receiver is part of the `api` role and takes journal reports over SMTP with
  mandatory STARTTLS. Each tenant has its own address
  (`journal+<token>@<journal host>`). The archive page shows the address with a
  copy button, whether the receiver runs and why not, the last report and the
  reports of the last 24 hours and 7 days, what DNS, port 25 and TLS need, and
  a step-by-step guide for the Exchange Online connector and journal rule.
  Rotating the address asks first and stops the old address at once; issuing
  and rotating are audited. It needs `JOURNAL_SMTP_PORT`, `JOURNAL_HOSTNAME` and
  a TLS certificate (`JOURNAL_TLS_CERT_PATH`, `JOURNAL_TLS_KEY_PATH`). An
  installation that does not use journaling (`JOURNAL_SMTP_PORT` unset) sees a
  neutral "Not set up" state with one sentence on what is needed and the guide
  folded away; red and amber are kept for a configured receiver that is down or
  misconfigured. Reports are parsed in the api's isolated parser processes (see
  Security). A report that cannot be read within their limits is still
  archived byte for byte as received, without its details, and marked
  `report-parse-timeout` or `report-parse-memory-limit` (`report-unparseable`
  for other parser failures); the details list at most 100,000 envelope
  recipients (`recipients-truncated`, the archived report keeps all). While all
  parser processes are busy and 16 tasks are waiting, a report is answered with
  SMTP 451 and Exchange Online delivers it again later.
- The archive store: each item is kept byte for byte and encrypted, linked to
  its predecessor in a SHA-256 hash chain. The archive page verifies the chain
  and searches archived mail (administrators). Search covers subject,
  extracted body text and the envelope addresses; it does not search
  attachments. The list and the detail show how each item was captured
  (Exchange Online journal, Graph sync, IMAP sync or mail file import), and the
  search API returns it as `source`. The archive keeps items for 8 years,
  counted to the end of the year of receipt (a fixed default in this release,
  see Known Issues). The daily deletion run that enforces retention, and legal
  holds that block it for a whole tenant or for one mailbox, are Business and
  Service Provider.
- Archive evidence report: a JSON report for a period of up to 366 days with
  item counts, capture channels, hash chain state, retention and legal holds,
  through the integration API (`GET /api/v1/archive/report`, scope
  `archive:read`, audited). There is no PDF and no screen for it yet.
- Mail file import: bring a legacy mailbox that no longer exists as a mailbox
  into Restow from EML, MSG, MBOX, ZIP archives or a MailStore export (an EML
  or MSG folder tree, or a ZIP of it; MailStore's internal archive format cannot
  be read). Files arrive through a chunked, resumable browser upload that is
  sealed with the tenant key from the first byte (no plaintext copy on any disk,
  multi-gigabyte files, size limit, progress, cancel) or from a read-only
  server-side import folder (one subfolder per tenant). The type of every file
  is decided by its content. The import runs as a worker job with progress and
  checkpoints (a restarted worker continues where it stopped) and skips exact
  repeats (same Message-ID and SHA-256 within the same folder). A damaged,
  hostile or too expensive file or message is listed as unreadable with its
  reason and the import goes on; a message whose subject, sender and text
  cannot be read within the limits is imported byte for byte without them
  (noted as "metadata unavailable"). The import ends with a report of messages,
  folders, attachments, duplicates, failures and bytes. The result is an
  imported mailbox in the IMAP backup's storage format with the original folder
  structure, so it appears in the restore explorer (browse, preview, print,
  restore into an IMAP account or a Microsoft 365 mailbox, download). The
  administrator can archive it at the same time; the retention period then
  starts at the import date and search uses the mail's own date.
- Mail export: backed-up, imported or archived mail as EML in a ZIP (folder
  structure, `MANIFEST.csv`, `SHA256SUMS`) or as MBOX (one file per folder in a
  ZIP, or one `.mbox` for a single folder), built by a worker job, sealed in the
  tenant's storage, downloadable for 24 hours (`EXPORT_TTL_HOURS`) and audited.
  PST and OST files are recognised and refused with an explanation; PST export
  is shown as planned.
- Storage budgets for import staging and export files, per tenant: uploads that
  still hold staged files may declare 100 GiB together
  (`IMPORT_MAX_STAGING_BYTES`); a new upload that does not fit is refused before
  its first byte (422 `urn:restow:problem:import-staging-full`), and the upload
  dialog says what to do. Unexpired export files may take 50 GiB together
  (`EXPORT_MAX_TENANT_BYTES`); a new request beyond it is refused (422
  `urn:restow:problem:export-quota-exceeded`), and an export that grows beyond
  it stops, removes what it wrote and fails with "export storage full" and the
  next steps. The daily retention run removes the leftovers of failed or
  cancelled exports and of uploads and exports whose job is gone.

#### Endpoint backup

- Server and client backup with the Restow agent and restic (Community; Linux
  and macOS, Windows is planned). Servers & endpoints › Inventory lists every
  machine (filters All, Servers, Clients) and shows the install command
  and, apart from it, a one-time token (valid 24 hours, single use) that the
  installer asks for with hidden input; unattended installs (RMM) read it from a
  root-only file named by `RESTOW_TOKEN_FILE`. The instance serves the install
  script and the agent binaries. The agent and restic are installed owned by
  root in `/opt/restow-agent/bin` (Linux) or
  `/Library/Application Support/Restow/bin` (macOS). Each machine gets its own
  repository with its own password, sealed with the tenant key. The write path
  is append-only, enforced by the instance: an agent can add backups but never
  delete or overwrite one, and attempts to are audited, at most one entry per
  machine and kind of attempt every ten minutes.
- Signed agent releases: every agent release (the agent and restic, for every
  platform) is signed by the maintainer, and the installer and the agent's
  self-update install nothing that does not carry a valid signature (see
  Security). "Automatic agent updates" can be paused and resumed per tenant on
  the Inventory page. Each release target also carries `THIRD_PARTY_NOTICES.txt`
  (the agent's license, Go's, restic's and those of the 79 Go modules compiled
  into restic), covered by the signed `SHA256SUMS`, installed readable for all
  at `/opt/restow-agent/THIRD_PARTY_NOTICES.txt` or
  `/Library/Application Support/Restow/THIRD_PARTY_NOTICES.txt`, replaced by
  every self-update and removed by the uninstall; the GitHub release attaches it
  as `restow-agent-THIRD_PARTY_NOTICES.txt`.
- Hooks (commands before and after a backup, for example a database dump) run
  only on machines whose root allowed them: `sudo restow-agent hooks scripts`
  runs only named scripts that root put into `/etc/restow-agent/hooks.d`,
  without a shell; `sudo restow-agent hooks any` runs any command; the
  installer takes `--hooks=scripts` or `--hooks=any`. Hooks are off on a new
  machine, and the server cannot change the setting. The endpoint settings
  show each machine's policy with the command that changes it, accept only
  script names on a machine that runs only its own scripts, and refuse hooks a
  machine would not run (409 `urn:restow:problem:endpoint-hooks-not-allowed`). A
  backup whose hook was skipped is partial, with the reason "the machine does
  not allow hooks". Only those who may change the endpoint's settings see the
  hook text; everyone else sees whether a hook is set and a short fingerprint.
- Retention (daily 30, weekly 12, monthly 12 by default, in the tenant's time
  zone), repository checks and restore tests run on the server. The server
  decides what retention deletes from its own records: it keeps only snapshots
  that a backup run reported, dates them by when the storage received them, and
  passes exactly the chosen snapshot ids to restic. Snapshots no run reported,
  and snapshots dated in the future, are never deleted, are marked in the
  snapshot list and are announced once (alert `endpoint.suspicious_snapshot`).
  A machine counts as recoverable only after sampled files were read back with
  matching hashes: the server reads the samples with `restic dump` (the smallest
  file first and alone, so restic sets up its cache once), and the agent then
  restores the same files once on the machine and reports per file what it
  found; the server judges both. Red needs proof (a hash that differs, a file the
  snapshot does not contain, or restic reporting that the data the files need is
  missing or damaged). A test that could not complete (the repository busy or
  unreachable, restic unable to start, a full disk on the machine, an agent
  stopped or silent for six hours) rates nothing and sends no alert or
  `job.failed`: the server's test is offered again every hour, the machine's
  test after 1, 2, 4, 8, 16 and 24 hours while its backup is the machine's
  newest, and the interface shows it as "Not completed, will be retried". Sample
  paths are kept exactly as restic names the file. Browse a snapshot, download
  files as ZIP (up to 10,000 selected paths, started as a second, single-use
  step), or restore into a new folder on the machine, never over existing files,
  from the machine's page or from Servers & endpoints › File restore (pick a
  machine, then a restore point); a restore target must be a folder that only
  root can change. A partial backup names each file restic could not read with
  its reason (above 100 files the first 99 and how many more), and a failed
  restore names the first file and its cause. A run that only lost its agent to a
  restart is shown as interrupted, not as failed.
- Storage budgets: each machine's repository may take 2 TiB
  (`RESTOW_ENDPOINT_QUOTA_GIB`, default 2048, and a "Storage budget" per machine
  in its settings) and all machines of a tenant 20 TiB together
  (`RESTOW_ENDPOINT_TENANT_QUOTA_GIB`, default 20480); `0` switches a budget off.
  An upload that does not fit is refused (403
  `urn:restow:problem:endpoint-quota-exceeded`) and restic stops; restores keep
  working. The machine's "Repository" card shows the usage against both
  budgets, and the alert `endpoint.storage_quota` warns at 90 percent and when
  uploads are refused.
- Repository maintenance on the server never overlaps on one machine:
  retention and the repository check take the repository exclusively, restore
  tests, browsing, snapshot lists and downloads share it. A job that finds it
  busy waits up to a minute and is otherwise retried later without rating
  anything; a browse or download request answers "repository busy" (503
  `urn:restow:problem:endpoint-repository-locked`). Lock files older than 30
  minutes are removed before retention and checks; six locked attempts in a row
  over at least twelve hours raise the alert `endpoint.repository_locked`.
- Restore without Restow: the repository password of every machine is also
  stored next to its repository, sealed with the tenant key. The master key and
  the storage are enough to open it with
  `restow-restore endpoint-password --storage <dir> --key <file|env> --endpoint <id> [--out <file>]`,
  after which plain restic restores the machine. In the web interface,
  "Restore without Restow" on the machine's page shows the password after
  confirmation, audited.
- Silent servers, clients without a recent backup, failed runs and restore
  tests rated red raise the usual alerts and the `job.failed` webhook. Machines
  appear in `GET /api/v1/endpoints`, in the recovery readiness table and on the
  Overview (tabs Status and Statistics). A storage change that would leave active
  machines behind (replacing or promoting the primary) is refused with a clear
  message; the repositories are not moved by a storage migration yet.

#### Alerts, reports, dashboard and statistics

- Alert rules per tenant (every edition, Daily › Alerts) say who is told what, and when: by
  e-mail and, optionally, a signed webhook, for a failed backup, restore or
  directory sync, a completed restore, a restore check that did not pass or
  needs attention (and its recovery), damaged or repaired storage, a silent
  endpoint, a suspicious endpoint snapshot, an endpoint storage budget that is
  nearly or fully used, an endpoint repository that stays locked, and an
  available update. A red rating caused only by a backup that is 7 days or older
  reads "Backup too old: <name>" in the bell and as the subject of the alert
  mail, apart from "Restore check failed" for missing or damaged data
  (notifications carry `details.redReason`). Repeats for the same mailbox are
  held back for a chosen time. Every event also appears in the bell in the top bar, whose badge is red
  only while an unread entry is a warning or an error. A delivery log shows
  each mail, bell entry and webhook with its outcome; failed mails are retried
  four times over about 80 minutes. "Send test now" tries a rule on all its
  channels. The notification recipients chosen in the tenant wizard become
  rules.
- Report rules (Business and Service Provider) send a summary of the last day,
  week, month or quarter at a fixed time (daily, weekly, monthly or a cron
  expression in a time zone): backup success rate, failed items, the share
  proven restorable, the most frequent failure causes, protected and stored
  data, restores.
- Overview (Daily), tab Status: widgets for setup progress, the last backup,
  recovery readiness, recent runs, retention, storage, protected objects, protected mailboxes,
  backup success and trend, storage growth, verification history and protected
  machines. Service Provider adds a provider dashboard that rolls tenants up.
- Overview, tab Statistics: backups, restores, storage growth and checks over a period,
  compared with the previous period, with a CSV export per dataset and a PDF
  report. Service Provider adds the cross-tenant scope.
- Failure explanations: every failed or partly failed job, failed item, broken
  source, failed directory sync, failed IMAP login test and red restore check
  says what happened, why and what to do, in German and English. Errors are
  classified into stable cause codes (for example `graph.consent_missing`,
  `graph.permission_missing` with the permission named, `graph.throttled` with
  the wait Microsoft asked for, `imap.auth_failed`, `storage.full`,
  `crypto.key_missing`, `verify.hash_mismatch`, `export.quota_exceeded`), each
  with concrete next steps that link to the right settings page, a "Retry now"
  where a retry makes sense, and a link to the troubleshooting guide
  (`RESTOW_DOCS_TROUBLESHOOTING_URL` points it at your own runbook). The raw
  detail stays available under "Technical details" (HTTP status, Graph error
  code, request ID, client request ID, server time), with secrets removed. The
  cause is also part of the job objects, item failures and verification
  reasons of the integration API and of the `job.failed` webhook payload.

#### Setup, accounts, sign-in and teams

- Interface: React, full German and English translation, dark mode, passkey-first
  sign-in for provider and tenant administrators (with a password-plus-TOTP
  fallback while a domain is not yet verified for passkeys; the authenticator
  entry is named "Name (host)" so installations stay apart), and a guided
  first-run setup wizard.
- Setup token: the first step of the setup wizard asks for a one-time setup
  token that only someone with access to the server can read. The `api`
  container prints it to its log at every start until the setup is complete
  (`docker compose logs api | grep 'SETUP TOKEN'`); a restart issues a new one,
  and the wizard then asks for it again with your entries kept. Set
  `RESTOW_SETUP_TOKEN` (at least 16 characters, for example
  `openssl rand -hex 16`) to know it in advance for unattended installations or
  when container logs are shipped elsewhere; it is then never logged. Scripted
  setups send it as `X-Restow-Setup-Token`.
- Operator responsibility notice: the second step of the setup wizard is a
  short notice that Restow is a backup and archive tool and that the hardware
  and storage layer (redundancy, immutability, encryption key custody, network
  and access security, restore tests) is the operator's responsibility. It is
  accepted inside the wizard and saved together with the setup: the text
  version, time and client address are stored in the installation settings and
  written to the audit log with the new administrator as the one who accepted.
  The server refuses the setup without it.
- Administrator recovery on the command line: if the last owner has lost their
  passkey, authenticator app or password,
  `docker compose exec api restow admin recover --email <owner>` sets a new
  password (asked for at a hidden prompt, or `--password-stdin --yes` for
  scripts), removes the owner's authenticator app and passkeys and ends all
  their sessions; the owner then signs in and sets up an authenticator app
  before anything else. `restow admin list` lists the administrators. It works
  for owners only (an owner resets every other administrator in the web
  interface), needs no running api and is recorded in the audit log.
- Confirming it is you: changing the update source or its access token,
  announcing an update, setting or changing an endpoint hook and showing an
  endpoint's repository password need a sign-in from the last 10 minutes. With
  a passkey the confirmation happens in place and the action continues; with
  the password and authenticator code you sign in again and repeat it.
- Settings, Microsoft 365: the Microsoft app registration for backup (client ID,
  tenant ID, certificate or secret, with a connection test that compares the
  granted permissions) is entered in the interface, stored encrypted and
  effective without a restart; `ENTRA_CLIENT_*` variables take precedence when
  set. Settings, Mail: the notification transport, SMTP or Microsoft Graph, with
  a test mail.
- Tenant members: tenant administrators add people to their tenant as tenant
  administrator or user. Someone without an account receives a single-use
  sign-in link to choose a password (valid 72 hours; mailed when a mail
  transport is configured, otherwise shown once to copy). Community covers one
  organisation with its members.
- Team (Business and Service Provider): several provider administrators, each
  with a fixed role (owner, administrator, technician, read only) and either
  every tenant or a chosen set of tenants (with Business, which has one tenant,
  the scope only matters for Service Provider). Owners invite members by a
  single-use set-password link (72 hours), change roles and tenants, and remove
  members; the team always keeps at least one owner. Every API route carries a
  rule for the least role it needs, checked centrally for every provider
  administrator request. Read only members see status, reports and the audit
  log but no backed-up or archived content. Every team change is in the audit
  log. The provider administrator created by the setup wizard is an owner.
  Community has one provider administrator and no team.
- Audit log viewer (Business and Service Provider): list, filter, entry detail
  and verification of the audit chain. Recording happens in every edition;
  daily seals of each chain (see Security) make a cut-off chain visible.
- Editions: Community (free, no license key), Business and Service Provider
  (perpetual, an offline-verified Ed25519 license key, no phone-home, no
  shutdown). No edition limits the number of mailboxes or restores; mailbox and
  tenant counts are an honour rule of the license terms, never counted against
  a limit in the software. Community and Business run one organisation; Service
  Provider adds more tenants, tenant switching, a cross-tenant provider API for
  RMM and PSA integration and tenant-scoped team members. How the editions are
  delivered (two builds) and licensed is described under Changed.
  Contributions need the Contributor License Agreement and a DCO sign-off on
  every commit.
- Product name: `RESTOW_PRODUCT_NAME` sets the name that the web app, mails,
  reports, the PDF report headers and the API documentation show (default
  "Restow"). Technical identifiers keep their names: `RESTOW_*` variables,
  `restow-agent`, `restow-restore` and `restow`, `X-Restow-*` headers, `rsk_`
  keys and image names. The static maintenance page is written when the web
  image is built and carries the name given as build argument
  `RESTOW_PRODUCT_NAME`.

#### Integration

- Integration API (REST, documented with OpenAPI, every edition): API keys per
  tenant with scopes, backup, restore and verify status, jobs, storage, the
  archive status and evidence report, webhooks, and a directory export for PSA
  and billing. Reads of user and backup data through an API key are written to
  the audit log. `GET /api/v1/status` and `GET /api/v1/me` report the version
  and its commit (`version.commit`); `GET /api/v1/usage` (provider
  administrators) reports the protected mailboxes in total and per tenant;
  `GET /api/v1/notifications` reports `unreadAttention` next to `unread`.

#### Operation and updates

- Operation: one application image with the roles api, worker, scheduler and
  the optional updater, plus the web image (Caddy serving the interface), in
  two builds (see Changed), run with Docker Compose next to PostgreSQL 16;
  migrations run automatically when the api starts. A release stack that runs
  the published images (`deploy/release/`, also attached to each release as
  `docker-compose.yml` and `env.example`) and the source stack at the
  repository root are both provided. The `restow` command in the api container
  holds the server-side maintenance commands (`docker compose exec api restow
  help`).
- Install script for a dedicated Linux VM (new in 0.1.0): `install.sh`, attached
  to every release with `install.sh.sha256` and listed in the signed
  `SHA256SUMS` (source `deploy/install/install.sh`). On Debian 12 or 13 or
  Ubuntu 22.04, 24.04 or 26.04, amd64 or arm64, it checks the machine
  (operating system, architecture, virtualization, memory, disk, ports 80 and
  443, outbound HTTPS, clock, the domain's DNS record, an earlier
  installation), installs Docker Engine and the Compose plugin from Docker's
  signed apt repository when Docker is missing, downloads `docker-compose.yml`
  and `env.example` of the release and checks them against `SHA256SUMS` and its
  cosign signature, writes `/opt/restow/.env` (mode 0600) with secrets from the
  kernel's random generator, pulls the two images of the chosen build (full or
  Community), checks their cosign signatures against the release workflow of
  exactly that version and starts the stack. It shows `RESTOW_MASTER_KEY` once,
  on the terminal and never in its log (`/var/log/restow-install.log`), and asks
  you to confirm that it is stored offline. Options for an unattended run
  (`--non-interactive --domain ... --edition ...`), a dry run (`--dry-run`), an
  evaluation without a public domain (`--local`) and the opt-in updater
  (`--with-updater`, off by default); `bash install.sh --help` lists them with
  the exit codes. Running it again never changes `.env`, a secret or data: it
  checks the images and makes sure the stack runs. It does not update
  (`docs/UPDATING.md`) and has no uninstall (the README's "Removing Restow" has
  the manual steps). The manual Docker Compose installation stays fully
  supported; the README's Quickstart starts with platform recommendations (a
  dedicated VM on other hardware than the systems it backs up, backups
  off-site, preferably S3 with Object Lock; LXC best effort only; no native
  installation without Docker).
- Health endpoints: `/healthz` answers whether the api process is up.
  `/readyz` answers 503 `not_ready` unless the database answers and the worker
  and the scheduler have reported in within the last two minutes (they report
  every 30 seconds), so a backup product without a worker is not ready.
- Release images: the four images of a release (`restow`, `restow-web`,
  `restow-community`, `restow-web-community` on `ghcr.io/restow-backup`) are
  built for amd64 and arm64, signed with cosign (keyless, GitHub OIDC) and carry
  an SPDX SBOM as attestation; the SBOMs and `SHA256SUMS`, the checksums of the
  release files signed with cosign, are attached to the release. Tags are the
  version and `beta`. Both builds pass a smoke run before a release is
  published; the reports are attached to the release (see `docs/CI.md`).
- The application images carry only compiled code and production dependencies:
  the build fails on any first-party test file, test folder or TypeScript
  source, so none is left in the api, worker, scheduler and restore tool trees
  (leaving them out took the application image from 875 MB to 852 MB on
  linux/arm64). The build context leaves out test results and local work
  folders (`.dockerignore`; `.gitignore` keeps `/work` out of the repository).
- Updates (Admin › Settings, Updates): an update check that is off until a provider
  administrator turns it on. It reads only the release list of the chosen
  source once a day or on "Check now" (the public releases of the project by
  default; another GitHub, Forgejo or Gitea repository, with an optional access
  token kept encrypted for a private one; stable or beta channel) and shows the
  running and newest version, the release notes and why a check failed. A new
  version raises one "Update available" alert. Viewing needs a provider
  administrator; changing anything, including "Check now", needs the provider
  owner role. `RESTOW_UPDATE_CHECK_URL` is an environment override and takes
  precedence.
- Optional updater (`docker compose --profile updater up -d`, opt-in, mounts
  the Docker socket, which is root on the host; read `docs/UPDATING.md` first):
  announces an update with a lead time to everyone who is signed in, verifies
  the signature of the release images and pulls them by digest, dumps the
  database (the last three dumps are kept), replaces the services, checks that
  the new version answers and rolls back by itself when it does not. If the new
  version fails after its database migrations ran, the updater does not start
  the old version on the migrated database: it stops the application, keeps the
  dump and says how to restore it. It runs its own image, set as
  `RESTOW_UPDATER_IMAGE` in `.env`, which an update never replaces. Building an
  update from a source repository instead of installing release images is off
  unless the repository is named in `RESTOW_UPDATER_SOURCE_HOSTS`; the Updates
  tab then shows the exact `.env` line and offers no install button until it is
  set. While the api restarts, the edge shows a static maintenance page that
  names no version. The audit log records update checks, scheduling,
  cancellation, start, success and failure (`update.*`), not every step.
- Daily audit anchors: once a UTC day is over, a seal of each audit chain's
  last entry is stored (and written to the worker log), so a chain that was cut
  off at the end or recomputed becomes detectable.

### Changed

There is no earlier public release. The points below differ from what the
website, the documentation and the public demo described before this release;
each says how 0.1.0 behaves.

- Licenses: the Restow core, everything outside `ee/` including the endpoint
  agent, is licensed under the Apache License 2.0 (`LICENSE`, `NOTICE`). The
  Business and Service Provider modules in `ee/` are licensed under `ee/LICENSE`:
  the source is available, and production use needs a valid Restow license key
  under the Restow license terms on restowbackup.com. Every package declares its
  license, and CI checks the licenses of all dependencies against an allowlist
  (no copyleft at all in the dependencies of `ee/`) on every change. The images
  carry `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md` in
  `/usr/share/doc/restow/`, and the web image serves the third-party notices at
  `/licenses/THIRD_PARTY_NOTICES.txt`. The notices also cover the restic binary
  Restow ships and everything compiled into it: a section "Go modules compiled
  into the restic binary" lists each of the 79 modules of restic 0.19.1 with its
  license, copyright lines, license texts and NOTICE files (minio-go, grpc-go
  and go-yaml have one), taken from each module at exactly the version in the
  binary and kept in `licenses/restic-deps/`. 26 modules are Apache-2.0, 18 MIT,
  15 BSD-3-Clause, 7 BSD-2-Clause, 12 carry more than one license, and one,
  `github.com/hashicorp/golang-lru/v2`, is MPL-2.0: it is used unmodified, and
  its entry says where its source code is (MPL 2.0, section 3.2). CI checks these
  modules one by one (`scripts/ci/license-policy.json`, section
  `redistributedBinaries`, with MPL-2.0 for that one module as the only named
  exception, which allows nothing for Restow's own dependencies and nothing in
  `ee/`) and that the vendored list matches the pinned restic binaries.
- Two builds of every release instead of one image for every edition. The full
  images, `ghcr.io/restow-backup/restow` and `ghcr.io/restow-backup/restow-web`,
  contain the core and the Business and Service Provider modules; without a
  license key they run as Community, and the paid functions stay visible in the
  menu but locked (greyed out, lock icon, leading to Settings › About) while their
  API routes answer 403 `urn:restow:problem:edition-required`. The Community
  images, `ghcr.io/restow-backup/restow-community` and
  `ghcr.io/restow-backup/restow-web-community`, contain the Apache-2.0 core alone,
  without any `ee/` code: no license key screen, no locked menu entries, and the
  core routes that need a paid edition (a second tenant, provider API keys, the
  cross-tenant statistics and dashboard, time-triggered summary reports) answer
  403 `urn:restow:problem:feature-unavailable`. Both builds use the same database
  schema; switching is a change of `RESTOW_IMAGE` and `RESTOW_WEB_IMAGE` in
  `.env` and `docker compose up -d`, and the updater stays on the build it runs
  from.
- The core knows no license: license key verification, the edition switch,
  unlocking, the license API and the license screen live only in the modules
  under `ee/` (`ee/licensing`, `ee/api`, `ee/web`). Keys are issued only by the
  vendor's private license service; the images contain no signing tool and only
  verify. `RESTOW_LICENSE_PUBLIC_KEY` overrides the verification key for
  development and tests of the full build.
- Settings › About instead of a license page (in the full images the menu entry
  Admin › License opens it): product name, version, commit, the
  core license with a link to its text, the source code at the running
  release's tag and the third-party licenses. In the full images the license key
  is installed and removed in the same tab (edition, licensee, key id, a link to
  the Restow license terms in the interface language). The dashboard shows
  "Protected mailboxes" (tenant administrators their tenant's, provider
  administrators the installation's), not a license card. The core's API
  responses carry no `edition` field: `GET /api/v1/me` reports the enabled
  gated functions as `features` and, in the full images only, the edition as
  `extensions.edition`.
- `RESTOW_EDITION` only for the public demo: it has an effect only together with
  `RESTOW_DEMO=true`. Any other installation runs the edition of its installed
  license key, or Community without one.
- The menu has its final form, so it does not have to be rebuilt later. Daily:
  Overview (tabs Status and Statistics), History (every run: backup, restore,
  restore check, maintenance; formerly "Jobs"), Recovery readiness, Alerts
  (formerly "Alerts & reports"). Mail & SaaS: Jobs (marked "Soon", job
  definitions come with 0.2.0), Restore explorer (tab Recent restores, formerly
  "Restore jobs"), Archive, Exports. Servers & endpoints: Jobs ("Soon", 0.2.0),
  Inventory (one list of every machine with the filters All, Servers and
  Clients, instead of Agents, Servers and Clients), File restore (new: pick a
  machine, then a restore point, browse and restore or download). Tenants: All
  tenants (Service Provider) or Setup (Community and Business), which gathers
  Protection (with "Back up now" for all protected objects), Sources,
  Schedules, Retention and Imports in one tab bar; a service provider opens the
  same area for a tenant with "Open tenant page". Admin: Repositories (formerly
  "Storage"; the interface says "repository" instead of "storage target", the
  API keeps `storage`), Audit log, Integrations, License, Team (Members for
  tenant administrators), Settings, Resources ("Soon", 0.2.1); Audit log, License
  and Team come with the Business and Service Provider modules of the full
  images. Sign-in security
  is in the user menu at the top right. "Soon" entries carry an amber badge, are
  announced to screen readers as coming soon and open a page that says what the
  feature will do and which release brings it. Breadcrumbs open a menu of their
  section, and the command palette lists every entry and the setup tabs. Old
  addresses lead to the new place with their query kept (for example `/stats`,
  `/jobs`, `/jobs/<id>`, `/restore/jobs`, `/reports`, `/storage`,
  `/endpoints/...`), so links in mails, alerts and bookmarks keep working; the
  public API and the webhooks keep their names (`/api/v1/jobs` lists runs,
  `job.failed` is unchanged).
- Drop-down lists, dialogs and charts fit the screen, also on 1920x1080 and at
  125 percent scaling (reported against the public demo): every select opens
  below its field (above when there is no room), is at most 24rem or the
  available height high, scrolls inside and is as wide as its longest entry;
  long values wrap instead of being cut off. The audit log's "Action" filter is
  a searchable list grouped by category that works with the keyboard alone.
  Every dialog and confirmation is at most the screen height, scrolls inside
  and keeps its title and buttons in view. The storage chart names itself once,
  and charts no longer fill Firefox's console with dropped declarations.
- Green means proof: a badge, bar, icon or figure is green only for a passed
  restore check, a completed restore or an integrity check that came back
  intact (storage check "Intact", audit log "Chain intact"). States that are
  merely fine ("Protected", "Active", "Online", "Connected", "Completed") are a
  neutral outline, running work and information are blue. A test in each web
  package keeps it that way.

### Fixed

None (first public release).

### Security

This is the first public release; no earlier public version exists that
could be affected. The security-relevant behaviour of 0.1.0, most important
first:

- Encryption and key custody: every chunk and every manifest is encrypted with
  AES-256-GCM under a key per tenant. One master key (`RESTOW_MASTER_KEY`, the
  key-encryption key) wraps every tenant key. Whoever holds the master key and
  can read a storage target can decrypt every tenant's data; the provider has no
  plaintext access through Restow outside the audited restore and browse paths.
  Keep the master key offline and apart from the storage; without it nothing can
  be read.
- Setup and administrator access: completing the setup wizard needs the
  one-time setup token from the api's log (or `RESTOW_SETUP_TOKEN`), so neither
  a web page the operator happens to open nor someone who finds a fresh
  installation through the certificate-transparency logs can set it up first.
  Once the setup is complete the setup routes are closed for good; a lost owner
  is recovered only on the server's command line (`restow admin recover`), never
  through a public route. The setup, set-password links and agent enrollment,
  the routes that change state without a session, refuse requests from another
  site (403 `urn:restow:problem:cross-site-request`) and bodies that are not
  JSON (415 `urn:restow:problem:unsupported-media-type`), like every signed-in
  route.
- Install script: `install.sh` refuses release files whose `SHA256SUMS` is not
  signed by the release workflow of the requested version, files that do not
  match it, and images without a valid cosign signature of that workflow run
  (an unsigned image is removed again; nothing is started).
  `--skip-signature-check` switches the signature checks off for tests and
  unsigned mirrors only and says so loudly; the checksums are still checked.
  Docker's apt key is accepted only with its published fingerprint. cosign runs
  from its official image pinned by digest, the same one the opt-in updater
  uses, read-only and without capabilities.
- Updater: the optional updater mounts the Docker socket, which is root on the
  host, and holds no application credential. It installs a release image only
  after verifying its keyless cosign signature by digest before the pull: the
  certificate must be issued by `https://token.actions.githubusercontent.com`
  for exactly
  `https://github.com/restow-backup/restow/.github/workflows/release.yml@refs/tags/v<version>`
  of the version being installed, and the signature must be in Sigstore's
  transparency log; the pulled image must carry the verified digest. A release
  without a published application digest is not installed (409
  `urn:restow:problem:update-not-verifiable`). cosign and the Docker command
  line helper run from images pinned by digest
  (`RESTOW_UPDATER_COSIGN_IMAGE`, `RESTOW_UPDATER_CLI_IMAGE`).
  `RESTOW_UPDATER_VERIFY_SIGNATURES=false` exists for test installations and
  unsigned mirrors only, set in a Compose override; the digest stays required
  and the run records that the signature was not checked. Building from a
  source repository is possible only for repositories the operator names in
  `RESTOW_UPDATER_SOURCE_HOSTS` on the server, which the updater enforces itself
  (409 `urn:restow:problem:update-source-not-allowed` otherwise). The updater
  runs its own image (`RESTOW_UPDATER_IMAGE`), never the image it installs, and
  refuses to update while the Compose file takes its image from `RESTOW_IMAGE`.
  The update check connects to public addresses only, judged on every resolved
  address at connect time, unless the operator lists the host, and gives up on
  answers larger than 8 MiB. The public maintenance status names no version.
- Recent sign-in for actions that hand someone the host or a machine: changing
  the update source or its access token, announcing an update, setting or
  changing an endpoint hook and showing an endpoint's repository password need a
  session opened in the last 10 minutes with a passkey, the password together
  with the authenticator code, or an OIDC sign-in; an older session gets 403
  `urn:restow:problem:recent-sign-in-required` and is asked to confirm. Removing
  all hooks of a machine needs no new sign-in.
- Endpoint agent: the agent and restic are installed in folders only root can
  change (`/opt/restow-agent/bin`, `/Library/Application Support/Restow/bin`);
  the installer and the agent check owner and permissions of every folder on
  the way and refuse a location another user could change, and they stage files
  under random names. Every agent release is signed by the maintainer with an
  Ed25519 key that never leaves the maintainer's machine, in the OpenSSH
  signature format (`ssh-keygen -Y sign`, namespace `restow-agent-release`) over
  the release's `SHA256SUMS`; the public key is compiled into the agent and
  written into the install scripts. The installer (with `ssh-keygen` 8.1 or
  newer, or OpenSSL 3) and the agent's self-update check the signature and the
  SHA-256 of every binary and of the license notices before they run or install anything, and refuse
  unsigned or wrongly signed releases. The release carries `agent-SHA256SUMS`
  and `agent-SHA256SUMS.sig`; every instance serves them at
  `/install/agent/<version>/`. Release key fingerprint, printed by the installer:
  `SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o` (ED25519, `restow-agent-release`). Hooks
  run as root and therefore only with the consent of root on the machine (see
  Added); the setting is stored on the machine. The enrollment token never
  appears on a command line, in a URL or in a log. The agent sends its
  credentials only to a backup repository on the instance's own host. The
  systemd service runs with `NoNewPrivileges`, protected kernel tunables, kernel
  log and control groups, no kernel module loading, no namespaces,
  `LockPersonality`, `RestrictRealtime`, native system calls only and
  `UMask=0077` (launchd: umask 077). Restore targets must be plain absolute
  paths below folders only root can change, and the agent creates the target
  folder itself (mode 0700).
- Endpoint repositories on the server: a machine cannot make the server delete
  its genuine backups. Retention is decided from the server's records (snapshots
  that a backup run reported, dated by the earlier of the time the storage
  received them and the end of the reporting run), never from the time an agent
  writes into a snapshot, and only the chosen snapshot ids are passed to
  `restic forget`. A machine cannot fill the storage target either: storage
  budgets per machine and per tenant (see Added). An agent can delete only the
  lock files it wrote (other attempts are refused and audited as `foreign_lock`),
  lock files older than 30 minutes are removed before maintenance, and the
  server's own jobs on one repository never overlap. Error messages and the log
  tail a machine sends with a run are redacted before they are stored, including
  bare `rset_` enrollment tokens, `rsea_` agent secrets, `rsk_` API keys and
  credential-named variables such as `PGPASSWORD=`. Names in snapshot ZIP
  downloads have backslashes, colons and control characters replaced and
  dot-only segments dropped, so a Windows extractor cannot read them as paths.
- Untrusted mail content is parsed outside the worker and the api process: the
  MSG reader and the metadata parser of the mail import, the mail preview and
  attachment download, and the journal receiver's report parser run in separate
  child processes with a memory limit and a time limit. A process that runs over
  a limit is killed, the item is reported as unreadable (or archived without
  details) and the work goes on, so a hostile file costs one helper process, not
  the worker or the api of every tenant. The structure of an MSG file is checked
  before the reader sees it; a file that stops the worker twice is not tried a
  third time; the parsers avoid conversions that create huge strings, and the
  steps that took time quadratic in the input are linear. Under load the api
  answers 503 `urn:restow:problem:preview-busy` rather than growing its memory.
  The per-tenant budgets for import staging and export files (see Added) keep
  one tenant from filling the storage target of all.
- Request bodies are limited to 1 MiB unless a route needs more (16 MiB for
  restore and export selections, import requests, IMAP account lists, directory
  rules and an agent's run report; 4 MiB for endpoint download selections; the
  restic data path and import upload segments keep their own caps). A larger
  body is refused with 413 `urn:restow:problem:payload-too-large`, before it is
  read when its size is declared. The Caddy edge applies the same limits as an
  outer bound. A malformed or oversized agent enrollment counts as a failed
  attempt, so 20 of them block the address like 20 wrong tokens.
- Client addresses: the api applies `RESTOW_EDGE_TRUSTED_PROXIES` itself (the
  same default and `private_ranges` shorthand as Caddy) and takes the
  right-most `X-Forwarded-For` address that is not a trusted proxy, so a client
  cannot write a forged address into audit entries, the operator notice record,
  the agent lockout or the sign-in rate limit.
- The journal receiver never serves the test certificate that ships with its
  SMTP library (its private key is public, so a session "encrypted" with it
  protects nothing). It starts only with the certificate and key you configure
  (`JOURNAL_TLS_CERT_PATH`, `JOURNAL_TLS_KEY_PATH`), checked at start (readable
  PEM, key matches, not expired); otherwise it does not open port 25 and the
  archive page says why. Sessions without STARTTLS are refused with 530 before
  `MAIL FROM`, because Exchange Online always uses TLS, and a renewed
  certificate is picked up within minutes without a restart. The release stack
  mounts `JOURNAL_TLS_DIR` read-only for the files. `JOURNAL_ALLOW_INSECURE=true`
  starts the receiver without STARTTLS for local development only, never for a
  production installation.
- Audit log: every read and restore of user data, and every administrative
  change such as a license, team, update or tenant change, is recorded in a
  hash-chained, tamper-evident audit log in every edition (who, when, what, for
  whom, from which IP). The application database roles cannot change or delete
  entries, each entry carries the hash of its predecessor, and a daily seal of
  each chain makes cutting it off or recomputing it detectable. The log lives in
  the installation's database, so it is tamper-evident, not tamper-proof against
  someone with database owner access. Viewing, filtering and verifying it in the
  interface is Business and Service Provider; its CSV and PDF export is planned.
- Refused actions are recorded as well: when a signed-in user is turned away (a
  role that may not do it, a tenant outside their scope), the audit log gets an
  "Action refused" entry with the route and the reason, at most one per user,
  tenant, route and reason every ten minutes.
- Secrets: tokens, client secrets and passwords that Restow has to keep are
  stored encrypted in the database; log output is redacted. No secret is
  committed to the repository (checked by gitleaks in CI).
- Image and dependency scans (Trivy, `pnpm audit`) run on the release images;
  their results are under Verification.

### Upgrade Notes

None (first public release): there is no earlier public release to upgrade
from. Internal builds 0.300 to 0.304 are not upgraded but replaced by a fresh
installation, as described under Breaking Changes.

### Known Issues

- Microsoft 365 backup and restore have never run against a real Microsoft 365
  tenant. They are covered by unit and integration tests against a simulated
  Graph API, and the release smoke check for Microsoft 365 is skipped while no
  development tenant credentials are configured. Expect to meet differences
  between the simulation and the real service. Run Restow next to your existing
  backups and restore a test mailbox before you rely on it.
- Restore checks read a sample back through the restore path and compare it with
  the recorded hashes. They do not restore into a Microsoft 365 mailbox, OneDrive
  or IMAP account: the optional test restore into a target is not wired up in
  this release. The page of a check whose last attempt ended without a rating
  shows the neutral "Not completed" state but no longer its cause (the attempts
  before it do). A storage target that loses its mount in the middle of a check,
  after the manifest was read, answers "not found" for data files and rates the
  object red; a target that is unmounted before the check is "not completed".
- Immutability is not guaranteed by the storage. On local disk, NFS and SMB
  targets Restow enforces the archive's immutability in application code only
  (no code path changes or deletes an archived item before its retention period
  ends); anyone with access to the files or the server can change or delete
  them. On S3 with Object Lock, 0.1.0 sets retention only on the archive item
  records, not on the packs that hold the message content, and backup data
  carries no Object Lock retention at all. Admin › Repositories shows whether a
  bucket enforces Object Lock. Protect the storage against deletion and
  ransomware yourself; the setup wizard's operator notice says so.
- The archive is written by two routes only: the Exchange Online journal
  receiver (Business and Service Provider; it needs a TLS certificate and port
  25 reachable from the internet) and mail file import with "archive at the same
  time". Continuous IMAP and Graph archive sync do not exist in this release,
  and no archive schedule is offered.
- Archive search, retention and legal holds are narrower than the design:
  search covers subject, extracted body text (very long bodies may be truncated)
  and envelope addresses, uses the PostgreSQL `simple` configuration (no
  stemming) and does not read attachments. Mail captured by the journal
  receiver is stored without extracted body text, so it is found by subject
  and addresses only, and a journal report that was archived without its
  details (see Added) is not found at all, although it is complete in the
  archive and in exports. Only administrators can search, and there is no
  self-service archive search for end users. No screen or API sets an archive
  retention policy, so the fixed default of 8 years applies; the deletion run
  and legal holds are Business and Service Provider. A legal hold covers a whole
  tenant or one mailbox, not a search result, and a mailbox hold protects only
  archive items that belong to a mailbox (imported mail archived at import):
  items captured by the journal receiver carry no mailbox assignment in this
  release, so only a tenant-wide hold protects them. Daily archive anchors and
  external timestamps are not implemented.
- The journal receiver does not verify that journal reports come from Microsoft
  (SPF or Microsoft address ranges); it accepts mail only for known journal
  addresses, with a per-sender-IP rate limit and a size limit
  (`JOURNAL_MAX_SIZE_MB`, default 150). It reads its license capability once at
  start: installing a key that adds it needs an `api` restart to open the SMTP
  listener.
- The api, worker and scheduler run as root inside their containers. They parse
  untrusted files and run restic on repositories that agents write to; the
  isolation described under Security limits what a hostile file can do, but not
  the user it runs as. Running them as an unprivileged user is planned for 0.2.0
  and will be announced as a breaking change, with the ownership steps for
  local volumes, NFS and SMB.
- Endpoint backup limits: Linux and macOS only, the Windows agent is planned.
  Agents authenticate with a per-agent secret over HTTPS (mTLS is planned), and
  consistency snapshots (LVM, ZFS, btrfs) are not used; use pre and post hooks
  for databases. A compromised agent can add index or snapshot files that restic
  cannot read: retention and the repository check then stop and the check rates
  the repository damaged, but nothing is deleted that the server did not choose.
  Snapshots that no backup run reported are kept for good, and the web interface
  has no action to delete one (remove them with restic and the repository
  password). The first installation trusts the install script the instance
  serves, as any `curl | sh` does: compare the release key fingerprint the
  installer prints with the one under Security. With the hook policy `any`,
  whoever may change a machine's settings in Restow and signed in recently can
  run commands as root on it; prefer `scripts`. Hooks that need namespaces
  (rootless containers) or module loading do not run under the hardened systemd
  service, and restore targets inside a user's home folder are refused. Uploads
  in flight at the same time can exceed a storage budget by a few packs, and a
  machine whose clock runs more than an hour ahead gets its snapshots flagged as
  dated in the future. While endpoints exist, the primary storage target of a
  tenant cannot be replaced (the change is refused with an explanation).
- Endpoint test coverage: the installers ran in a Linux container and, for
  macOS, natively on macOS as a normal user in a relocated root; the systemd
  unit ran under a real systemd only in a privileged container, the LaunchDaemon
  has never run under a real launchd, and the amd64 agent binaries are
  cross-compiled and were not run. Treat the first installation on each platform
  as a pilot.
- Mail files: PST and OST import, PST export and MSG export are planned (MSG
  export needs a writer with a clear permissive license). Calendar and contact
  items in MSG files are not imported. An imported mailbox cannot be deleted
  yet, and neither can the import source while it holds data. The MSG structure
  check protects the reader but is not a full validator: an unusual but harmless
  MSG file it refuses is reported as unreadable (convert it to EML). The parser
  processes need memory of their own (up to 512 MB each for messages up to
  8 MiB, a process of up to 3 GB for a larger one, `IMPORT_PARSE_WORKERS` and
  `PREVIEW_PARSE_WORKERS` of them at a time): a container memory limit below that
  makes large messages unreadable, and if the operating system stops the whole
  container for lack of memory, nothing inside it can help.
- Updater: building from a source repository checks only that the repository
  is on the operator's allowlist and is fetched over https; its code and tags
  are not verified, so allow only repositories you trust as much as the release.
  The signature check runs cosign in a container on the default Docker bridge
  network: a Docker daemon without outbound access for containers, or a registry
  reachable only from the host, makes every image update fail closed
  (`fetch.signature_invalid`); updating by hand still works. The check trusts
  what the project's release workflow signed; a compromise of that workflow or
  of the GitHub repository is outside what it can detect.
- Confirming it is you works in place with a passkey only. With the password
  and authenticator code you sign in again on the sign-in page and repeat the
  change; settings typed but not saved are not kept.
- The setup token is written to the api's container log until the setup is
  complete, so anyone who can read the container logs can complete the setup.
  If container logs are shipped to a central system, set `RESTOW_SETUP_TOKEN`
  instead; it is never logged.
- Sign in with Microsoft (Entra ID) is not available in this release. The
  sign-in side exists, but there is no way yet to link a Restow account to a
  Microsoft identity, so the login page does not offer the button. Leave
  `ENTRA_SSO_CLIENT_ID` and `ENTRA_SSO_CLIENT_SECRET` empty; account linking is
  planned. Everyone signs in with a passkey, or with the password link and an
  authenticator app.
- Deleting a tenant revokes every sign-in to it and marks it as being deleted,
  but no job removes its data in this release: its database rows and its backup
  data on the storage target stay until you delete them yourself.
- The audit log viewer is a Business and Service Provider feature, and the CSV
  and PDF export of the audit log is planned. The archive evidence report exists
  as JSON through the API only. Its `objectLocked` count (also in the archive
  status) counts items that have a retention date, not items whose storage
  enforces Object Lock; do not read it as a statement about WORM.
- The first backup of a large Microsoft 365 tenant can take days because
  Microsoft throttles Graph. Restow shows the wait it is asked to observe
  instead of hiding it.
- The bell's read state belongs to the tenant, not to a person: marking a
  notification read marks it read for everyone in that tenant.
- OAuth2 sign-in for IMAP sources is not implemented yet.
- Menu: the "Soon" entries are placeholders: Jobs in Mail & SaaS and in Servers &
  endpoints come with 0.2.0, Resources with 0.2.1, and pinned entries with 0.2.0.
  Setup is a light wrapper around the existing pages; the tenant page with its
  own tabs (including agent defaults and modules) comes with 0.2.0, and end users
  read the schedules at `/schedules` without a menu entry. "Schedules" keeps its
  name until jobs exist. A machine's page still calls the restic password the
  "repository password" and says "storage target" in that context; it becomes
  the "machine recovery key" in 0.2.0.
- Interface: Firefox ESR 128 and 140 and Safari were not tested (Firefox 155 and
  Chromium 151 were). The focus ring of inputs, selects and buttons has a
  contrast of about 2.6:1 against white in the light theme, below the 3:1 WCAG
  asks for; it changes with the design work of 0.2.0.
- Install script: Debian 12 and 13 and Ubuntu 22.04, 24.04 and 26.04 only (the
  releases Docker's apt repository serves for amd64 and arm64); on any other
  system install with Docker Compose by hand. In an LXC container it warns and
  runs on a best-effort basis (Docker needs nesting and keyctl there); Docker
  from snap is refused. `--local` serves `https://localhost` or an internal name
  (`*.internal`, `*.home.arpa`, `*.localhost`) with a certificate of Caddy's own
  authority, and passkeys are not offered there.
- Not in scope: SharePoint, Teams, Google Workspace, public folders, eDiscovery
  case management, a mobile app, image or bare-metal backups.

### Verification

Measured on 2026-10-01 on the release candidate (revision `9272693` plus the uncommitted
release changes; the tag commit differs and the release pipeline repeats the smoke on it).
Host: Apple M4, Docker 29.5.2 in a Colima VM (arm64, 4 CPUs, 6 GiB); Node 22.23.3, pnpm
9.15.9, Go 1.27.1, restic 0.19.1, PostgreSQL 16. Images built locally as `0.1.0-dev` for
linux/arm64 only. No Microsoft 365 development tenant was used.

- **Release smoke, full build** (`restow`, `restow-web`, linux/arm64): PASS with gaps, 9 of
  11 checks passed in full. Check 1 partly: install, migrations and image checks passed, the
  upgrade path was not run because no earlier release exists. Check 4 (Microsoft 365)
  skipped: no development tenant credentials. Passed: health, passkey E2E with tenant and
  i18n (26 screens per language), IMAP backup and restore (27 messages equal by SHA-256),
  journal receipt, chain and export, standalone restore (29/29 verified, a damaged copy
  refused), storage targets (S3 with Garage, local path, mounted directory), Trivy and
  `pnpm audit`, endpoint backup (agent install, enroll, backup, restore; 14 files equal by
  SHA-256), mail import and export.
- **Release smoke, Community build** (`restow-community`, `restow-web-community`,
  linux/arm64): PASS with gaps, 7 of 11 in full; check 1 partly (as above); checks 4
  (no tenant credentials), 6 (journal, a Business module) and 8 (needs one tenant per
  target) skipped by design; no license API and a second tenant refused with 403.
- **Test suites:** lint (Biome over 2192 files, the `ee/` import boundary, the former-name
  and package-file guards), typecheck (13 workspaces) and build passed. Vitest: 664 test
  files, 8103 tests, all passed (apps/api 2564, apps/web 2349, packages/core 1822,
  apps/worker 374, ee/api 226, packages/i18n 216, demo seed 169, ee/web 128, packages/db
  111, ee/licensing 59, apps/scheduler 49, packages/cli 32, ee/worker 4); 81 PostgreSQL test
  files with 1001 tests ran, none skipped. Script self-tests 200 and 22 passed.
- **Endpoint agent:** gofmt and `go vet` for linux and darwin on amd64 and arm64, `go test
  -race` (20 packages), the integration tests with restic 0.19.1 and rest-server 0.14.0
  (7), the install tests on Linux (18 checks) and macOS (7) and the systemd test under the
  service's hardening (4) passed. The restic license check matches the 79 vendored Go
  modules to all four restic binaries.
- **Agent release signing:** `agent/release-signing.pub` holds the release key
  (`SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o`). The signed image path was checked
  with a throwaway key: a release signed with the committed key passes; another key, no
  signature, a version mismatch and a release without the license notices are refused.
  The real signature is made offline by the maintainer during the release.
- **Images and dependencies:** no test files or TypeScript sources in any image, `ee/` code
  only in the full images, license files in `/usr/share/doc/restow/`, the license notices
  next to every agent binary. Trivy: 0 critical findings with a fix; 4 critical findings
  without a fix in the Debian base image (perl-base CVE-2026-13221, CVE-2026-42496,
  CVE-2026-8376; zlib1g CVE-2023-45853), 112 high, not gating. `pnpm audit --prod`: no high
  or critical advisory (4 moderate). Licenses: 555 packages allowed, `ee/` 53 without
  copyleft, restic's 79 Go modules with one named exception (golang-lru/v2, MPL-2.0,
  unmodified). gitleaks over a single-commit copy of the tree: no leaks.
- **Migrations:** 20 (0000 to 0019), journal and snapshot chain consistent, no schema drift;
  a second run on a populated database changes nothing (62 tables, 47 with row level
  security).
- **Server install script:** `deploy/install/test.sh` 227 checks passed under bash 3.2
  (macOS) and 226 under bash 5.2/5.3 in the VMs; ShellCheck over 26 scripts and actionlint
  clean. Real installations on arm64 VMs (Lima, 2 vCPU, 4 GiB) with locally built images and
  a simulated release: Debian 12 (interactive install, re-run, non-interactive, every refusal
  and signature-failure case), Debian 13, Ubuntu 24.04 (including the one-liner and the
  distribution's docker.io) and Ubuntu 26.04 (Rust coreutils and sudo-rs) passed; the master
  key shows once and only in the terminal, a re-run changes nothing, a tampered release file
  or an unsigned image is refused and nothing starts, and the setup page answers. One fix came
  out of it: the installer now waits for the apt lock that unattended upgrades hold on a fresh
  VM instead of stopping.
- **Opt-in updater:** the end-to-end test passed 12 of 12 scenarios as a host process and 12
  of 12 in a container (real pull, digest check, dump, rollback, crash loop, failure after
  migrations, killed updater).
- **Not covered:** linux/amd64 (the release pipeline builds and smokes both
  architectures), Microsoft 365 against a real tenant, the upgrade path from an earlier
  release, the agent signed with the real key (done by the maintainer in the release run),
  the updater against two builds of the real published image, and the install script on
  amd64, on Ubuntu 22.04, in a real Proxmox LXC and against the real signed release (checked
  on release day before the announcement).

The release pipeline repeats the smoke run for both builds on amd64 and arm64
from the tagged commit before it publishes, and attaches the smoke reports
(`smoke-report.md`, `smoke-report-arm64.md`, `smoke-report-community.md`,
`smoke-report-community-arm64.md`) to the release.
