# Restow endpoint agent

The Restow agent backs up servers and client machines to a Restow instance. It is a
small Go program (the standard library and, for SQLite backups, the pure-Go SQLite library;
see Dependencies) that drives
[restic](https://restic.net) and talks to the instance over HTTPS.

- **One agent, two profiles.** `server` (daily backup, default 22:00) and `client`
  (back up when the Restow instance becomes reachable, at most once per 4 hours).
- **File-based backups with restic.** Deduplicated, compressed, encrypted with a
  repository password that is unique per endpoint. No disk images; a whole Linux machine
  can be restored to bare metal from the recovery ISO (preview, see
  [Recovery ISO](#recovery-iso-preview) and [Known limits](#known-limits)).
- **Outbound only.** The agent opens no port. It connects to the instance over HTTPS
  and to nothing else.
- **Append-only.** The agent writes to a restic repository that the instance exposes in
  append-only mode: it can add backups but never delete or overwrite them. Retention,
  pruning and integrity checks run on the Restow server only.
- **Restores never overwrite.** They go into a new folder on the machine (or are
  downloaded from the UI).
- **Restore tests.** After every backup the agent records the SHA-256 of up to 20 random
  files. The server later asks the agent to restore those files from the snapshot and
  compares the hashes.

Supported: **Linux** (systemd, x86_64 and aarch64), **macOS** (13 Ventura or newer, Intel
and Apple Silicon) and, as a **preview in 0.5.0**, **Windows** 10/11 and Server 2016 or
newer on x64 (amd64): a Windows service under LocalSystem that backs up from a volume shadow
copy (VSS). No Windows on ARM, no Authenticode signature (see "Known limits" and
docs/WINDOWS-AGENT.md).

## Installing

The Restow UI (Endpoints > New server / New client) shows the command and, apart from
it, a one-time token that is valid for 24 hours:

```sh
# Linux
curl -fsSL 'https://<your instance>/install/linux.sh' | sudo sh
# macOS
curl -fsSL 'https://<your instance>/install/macos.sh' | sudo sh
```

The script asks for the token and reads it with hidden input, so the token appears in
neither the command line, the process list nor the shell history. For unattended
installs (RMM, scripts) put the token into a file only root can read and pass its path:

```sh
curl -fsSL 'https://<your instance>/install/linux.sh' | sudo RESTOW_TOKEN_FILE=/root/restow-enrollment.token sh
```

(On macOS root's home is `/var/root`; the UI shows the path for the system.) Delete the
file afterwards; the installer warns when other users can read it.

(`RESTOW_TOKEN` in the environment still works, for example in a root shell; avoid it
with `sudo VAR=value`, which puts the value into the process list.)

The script (served by your instance with its own URL, the agent version and the
release signing key filled in):

1. detects the CPU architecture and downloads `SHA256SUMS`, its signature
   `SHA256SUMS.sig`, `restow-agent`, `restic` and `THIRD_PARTY_NOTICES.txt` from
   `<instance>/install/agent/<version>/`,
2. checks the maintainer's signature over `SHA256SUMS` (see
   [Release signing](#release-signing)) and the SHA-256 of both binaries and of the
   notices before it executes anything; an unsigned or changed release is refused,
3. checks that every folder of the install location belongs to root and is not
   writable by group or others, and installs `restow-agent` and `restic` into
   `/opt/restow-agent/bin` (Linux) or `/Library/Application Support/Restow/bin`
   (macOS), staged under random names (`mktemp`) and renamed into place, and the license
   notices, readable for all, one level up (`/opt/restow-agent/THIRD_PARTY_NOTICES.txt`,
   `/Library/Application Support/Restow/THIRD_PARTY_NOTICES.txt`),
4. installs and enables the service (systemd unit `restow-agent.service`, LaunchDaemon
   `com.restowbackup.agent`) and links `/usr/local/bin/restow-agent` to the agent where
   that folder belongs to root,
5. runs `restow-agent enroll` (exchanges the token for credentials, checks that the
   instance and the backup repository accept them),
6. starts the service and prints the status.

It is safe to run again: it repairs or upgrades in place, keeps an existing enrollment
and never installs twice. An installation below `/usr/local`, left by a pre-release build,
is moved to the new location; its binary is never executed in the process.

**Signature check on the machine.** The script uses `ssh-keygen -Y verify` (OpenSSH 8.1
or newer: every supported macOS, Debian 11+, Ubuntu 20.04+, RHEL 9) or, on Linux, OpenSSL 3
(the same signature). Systems with neither (RHEL, Rocky and Alma Linux 8, Amazon Linux 2)
are refused with an explanation; there, check the signature on another machine
([by hand](#checking-a-release-by-hand)) and give the script the SHA-256 of the checked
`SHA256SUMS`: `... | sudo RESTOW_SHA256SUMS_SHA256=<sha256> sh`. The agent itself checks
signatures without any tool, so self-updates work on these systems.

The script prints the fingerprint of the release key it checked against
(`signature: OK (release key SHA256:...)`). The release key's fingerprint is

```
SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o (ED25519, restow-agent-release)
```

and it is also published in the release notes (the Security section of `CHANGELOG.md` and
the GitHub release). Compare the printed one with it: the first installation trusts the
script your instance serves, and this comparison is how you rule out a compromised
instance. `ssh-keygen -l -f agent/release-signing.pub` prints the same value from the key in
the repository.

**Hooks** (commands before and after a backup) are off on a new machine. Allow them with
`--hooks=scripts` or `--hooks=any` (see [Hooks](#hooks)):

```sh
curl -fsSL 'https://<your instance>/install/linux.sh' | sudo sh -s -- --hooks=scripts
```

Remove the agent:

```sh
sudo /opt/restow-agent/bin/restow-agent uninstall      # macOS: sudo '/Library/Application Support/Restow/bin/restow-agent' uninstall
curl -fsSL 'https://<your instance>/install/linux.sh' | sudo sh -s -- --uninstall
```

This removes the service, the stored credentials, the working data, the license notices and the binaries
(also those of a pre-release installation below `/usr/local`). Backups already stored on
the instance are kept;
revoke the endpoint in the Restow UI to finish the removal there. (The UI can also send
an `uninstall` task.)

**Windows (preview).** In a PowerShell started as administrator (right-click > Run as
administrator); Windows PowerShell 5.1 is enough:

```powershell
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; iex (irm -UseBasicParsing 'https://<your instance>/install/windows.ps1')
# unattended (RMM as SYSTEM): token file and the pinned release key
$env:RESTOW_TOKEN_FILE = 'C:\Windows\System32\config\systemprofile\restow-enrollment.token'
$env:RESTOW_RELEASE_KEY_FINGERPRINT = 'SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o'
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; iex (irm -UseBasicParsing 'https://<your instance>/install/windows.ps1')
# remove
& ([scriptblock]::Create((irm -UseBasicParsing 'https://<your instance>/install/windows.ps1'))) -Uninstall
```

The installer checks the release signature itself (its own Ed25519 check in PowerShell, no
other tool) before it runs anything, prints the fingerprint of the release key and stops
when it differs from a pin. Options: `-Hooks off|scripts|any`, `-Proxy http://proxy:3128`
(no credentials; used for the downloads, the enrollment and the service),
`-ReleaseKeyFingerprint`, `-Uninstall`, or the same as `RESTOW_HOOKS`, `RESTOW_PROXY`,
`RESTOW_RELEASE_KEY_FINGERPRINT`, `RESTOW_UNINSTALL=1`. A 32-bit host
(Intune runs scripts 32-bit by default) is fine: the installer starts itself again as
64-bit; write the token file there to `C:\Windows\Sysnative\config\systemprofile\`. Where
`iex (irm ...)` is blocked (AMSI, ASR, EDR), download `windows.ps1`, compare its SHA-256 and
run it with `powershell -NoProfile -ExecutionPolicy Bypass -File windows.ps1` (the script
enables TLS 1.2 for its own downloads; a download that fails while setting up TLS names TLS
1.2 and `SchUseStrongCrypto` as the cause). Neither
`restow-agent.exe` nor the script carry an Authenticode signature in this preview; see
"Known limits" for Defender and Smart App Control.

**macOS: grant Full Disk Access.** macOS protects Desktop, Documents, Downloads, iCloud
Drive and other folders. Add `/Library/Application Support/Restow/bin/restow-agent`
under System Settings > Privacy & Security > Full Disk Access (on managed Macs: a Privacy
Preferences Policy Control profile through the MDM; in the file dialog, Cmd+Shift+G opens
the path). Without it those files are skipped, the backup finishes as `partial` and the
run log says so. If protected folders are still reported after that, also add
`/Library/Application Support/Restow/bin/restic`.

### Reconnect a reinstalled machine

`state.json` holds the agent's credentials and is never backed up, so a machine whose
operating system was installed again (or that was restored from a whole-machine backup)
has no enrollment. Instead of adding it as a new machine, reconnect it to its existing
entry (server 0.5.0): on the machine's page in the Restow UI choose **Reconnect machine...**
(danger zone, administrators only, with a fresh sign-in). The dialog creates a one-time
**reconnect token** (`rset_...`, valid for 1 hour by default, at most 24) and shows the
usual install command; run it on the reinstalled machine, and `restow-agent enroll` prints

```
Reconnected as the existing machine <id>; its backups, settings and history are kept. The previous installation of this machine no longer has access.
```

The instance issues a new agent secret for the existing machine: repository, password,
backup job, settings and run history stay; the next backup continues the snapshot chain
(restic reads every file once, but uploads hardly anything thanks to deduplication) and
starts a new baseline for the ransomware signals. The operating system must be the same
(Linux stays Linux), a different host name is accepted. The token gives **permanent**
access like an installed agent, which is why it has its own dialog and is never part of a
recovery code: whoever redeems it becomes this machine, and an installation that still
runs with the old secret gets 401 from then on. A revoked machine is only reactivated when
the token was created with "reactivate" (`unrevoke`); otherwise the enrollment is refused
with `endpoint-revoked`. A machine that is still enrolled needs `restow-agent enroll
--force` with the token in `RESTOW_TOKEN`.

## Command line

```
restow-agent enroll        Enroll this machine (RESTOW_TOKEN and RESTOW_URL from the environment)
restow-agent run           The service main loop (what systemd / launchd execute; Windows: run --service)
restow-agent status        Local state, no root or administrator needed (--json for scripts)
restow-agent backup-now    Run one backup in the foreground (exit 0 ok, 3 partial, 1 failed)
restow-agent update        Install the release the server offers now, then restart the service
restow-agent service ...   install | start | stop | restart | status
restow-agent hooks ...     status | off | scripts | any: whether hooks from the server run here
restow-agent baremetal capture [--raw-dir DIR] [--out FILE]
                           Capture the disk layout of this machine (Linux, preview; prints the manifest, sends nothing)
restow-agent baremetal plan --manifest FILE|- --target same|minimal|other-controller|FILE [--json]
                           Plan the restore of a layout manifest (pure; any system; see "Whole machine")
restow-agent recover [--console TTY] [--answers FILE] [--plan-only] [--log FILE] [--restic PATH]
                           Restore a whole machine to bare metal (Linux, on the recovery ISO, preview)
restow-agent recover --list-tools
                           The programs recover calls and their Debian packages (any Linux, no root)
restow-agent uninstall     Remove the agent (--yes, --keep-logs, --keep-binaries)
restow-agent version       Version, commit, build date (--short for the number only)
```

`--debug` (or `RESTOW_DEBUG=1`) turns on verbose logging. `enroll --force` enrolls again
with a new token (the old endpoint stays on the server until you revoke it). `enroll` ends
with exit code 4 when the instance refused the token (expired, used or unknown: HTTP 401
with the problem type `urn:restow:problem:enrollment-token-invalid`), 5 when it could not reach
the instance (DNS, connection, TLS, proxy, HTTP 407 of a proxy that wants a login) and 1 for
anything else, also for another 4xx answer such as a 404 of a wrong URL or a 403 of a web
application firewall; the
install scripts ask for a new token only on 4. They decide whether a machine is enrolled
with `status --json` (`"credentials": "readable"`), not by the existence of the state file:
an enrollment that cannot be read any more is enrolled again with a new token (`--force`).
`enroll --hooks=off|scripts|any` sets the hook policy of a new enrollment (default off;
a new enrollment of an enrolled machine keeps its policy).
`enroll --allow-insecure-http` exists for local development only and is refused by the
install scripts unless `RESTOW_ALLOW_INSECURE_HTTP=1` is set; it makes the agent accept
`http://` URLs and prints a warning every time.

On Windows every command except `status` and `version` needs a PowerShell or Command Prompt
started as administrator (an administrator without elevation is refused), or SYSTEM.
`run --service` only runs under the service control manager; `run` without it runs the
agent in the current window for troubleshooting (Ctrl+C stops it).

## What the agent does

**Service loop.** At start, and then every 5 minutes (plus or minus 60 seconds), the agent
sends a heartbeat and receives tasks. While the instance is unreachable it retries after
30 seconds, doubling up to 5 minutes, so a laptop that just got network is noticed
quickly; a system suspend (clock jump) triggers an immediate check. The configuration is
fetched at start, hourly, on an `update_config` task and before every backup.

**Schedule.**

| Kind | Behavior |
| --- | --- |
| `daily` | Runs at `timeOfDay` in `timeZone` (DST-correct). A missed slot (machine off) is caught up once when the machine is back. A fresh enrollment waits for the next slot. Each endpoint starts 0 to 10 minutes late, derived from its id, so many servers do not hit the instance in the same second. |
| `interval` | Every `intervalMinutes` (minimum 5). The first run starts right after enrollment. |
| `on_connect` | Starts as soon as the instance is reachable, at most once per 4 hours (`intervalMinutes`, if the server sends it, overrides the 4 hours). |
| `none` | Server 0.2.1 and later: the machine is in no backup job. Nothing starts on its own (no slot, no retry, no resumption); a backup request from the server is ignored and `restow-agent backup-now` refuses. Heartbeats, restores and self-updates go on. `restow-agent status` shows "waiting for a backup job". The server sends no paths and no hooks with it, so an older agent, which does not know the kind and falls back to its profile's default, stops such a run with `no_paths` before restic or a hook starts. |

A backup that was interrupted (agent stopped, machine slept, connection lost) resumes as
soon as the instance is reachable, without waiting for the next slot. After a failed run
the agent retries after 5, 15, 30, 60 and 60 minutes, then waits for the next regular
slot. A failure that is caused by a lost connection counts as an interruption, not as a
failure.

**Backup run.** Pre hook, `restic backup`, sample of up to 20 files, post hook, report.
Configured paths that do not exist are skipped and logged; if none exists the run fails
with an explanation. A path that is a symbolic link is backed up through its target
(restic would otherwise store the link itself; on macOS `/etc` and `/var` are links). The
agent always excludes its own cache and temporary folders, its state file with the agent
secret (see [Secrets are not backed up](#secrets-are-not-backed-up)) and every folder named
`Restow-Restore-*`, so earlier restores are not backed up again. Snapshots carry the
host name recorded at enrollment and the tag `restow-agent`.

- `bandwidthKbps` is read as **kilobits per second** (as the name says) and converted to
  restic's `--limit-upload` in KiB/s, rounded up. Null or 0 means unlimited. The server
  works out which time window of the machine's job is active when the agent asks for its
  configuration, so `bandwidthKbps` is already the limit that applies at that moment and
  the agent knows nothing about windows. A backup reads the configuration again when it
  starts and keeps the limit it found for its whole run; a window that begins or ends
  during the run changes nothing for it.
- `excludeLargerThanBytes` (optional, sent only when the machine's job sets a size limit)
  is passed to restic as `--exclude-larger-than <bytes>`; files above it are not backed up
  and the run's log says so. Absent or 0 means no limit (restic would read a literal 0 as
  "skip every file with content", so the agent never passes it). Agents older than 0.2.0
  ignore the field.
- `hooks.pre` / `hooks.post` run only as far as the machine allows (see [Hooks](#hooks)).
- `onlyOnAcPower` is checked before a scheduled start and, if the device is on battery,
  the backup waits (see the limits below). An administrator's "Back up now" is not held
  back. A running backup is not stopped when the charger is unplugged.
- `useVss` (Windows; on by default, switched per machine in the Restow UI) backs up from a
  volume shadow copy: restic `--use-fs-snapshot -o vss.timeout=5m`, with removable drives,
  FAT and exFAT volumes passed as `-o vss.exclude-volumes` (read live, noted in the run
  log). The result is file consistent, not application consistent (restic asks for a copy
  backup without writer components). For SQL Server use the
  [native SQL Server backup](#sql-server-native-backup-preview). A pre hook with `sqlcmd`
  is no way around it without a login: hooks run as SYSTEM, and SQL Server 2012 and later
  give neither SYSTEM nor the Administrators sysadmin, so such a hook needs a login for the
  agent's service SID `NT SERVICE\RestowAgent`. On Linux and macOS `useVss` has no effect
  (it is logged).
- **When the snapshot fails** the policy `snapshotOnFailure` decides (the same setting for
  VSS, LVM, btrfs and APFS). restic ends with exit code 0 when a shadow copy fails and reads
  that volume live; the agent tells from restic's error entries (`failed to create snapshot
  for [c:\]: ...`). `continue` (default): the run ends `partial` with `snapshot_failed` for
  each such volume; when VSS cannot be used at all (service disabled, COM, no rights,
  restic's `VSS error` before any progress) the agent runs restic once more without
  `--use-fs-snapshot` and reports `snapshot_unavailable` when that run succeeds (when it
  fails, its error is the cause). Any other early failure, a network or repository error
  among them, is an ordinary failure; it is never blamed on VSS. `fail`: the agent stops restic
  (CTRL_BREAK) at the first failed volume, or does not back up at all; the run ends
  `failed`. A volume the provider does not support (`Snapshots are not supported for
  volume`) is only a note in the run log, under both policies. A shadow copy restic could
  not delete is reported as `snapshot_cleanup_failed`, which does not change the status.
  Every backup report carries `consistency: { method, state, liveFilesystems }` (`state`
  is `used`, `partial`, `unavailable` or `off`).
- On Windows the agent also excludes `pagefile.sys`, `hiberfil.sys`, `swapfile.sys`,
  `System Volume Information`, `$Recycle.Bin` and its own `C:\ProgramData\Restow`,
  compares exclusion patterns without case (`--iexclude-file`), skips online-only cloud
  files (`--exclude-cloud-files`, so OneDrive does not download anything) and writes the
  drive letter of every source in capitals (restic stores `C:\Users` as `/C/Users`).
  Paths of the other system in a mixed job (`/etc` on Windows, `C:\Users` on Linux) are
  skipped with one log line.
- A backup is limited to 72 hours; a wedged restic is then stopped and the run fails.

### Whole machine (preview)

With `RESTOW_BAREMETAL_PREVIEW` on the instance, a backup job can back up the **whole
machine** (`wholeMachine` in the configuration, server and agent 0.5.0; Linux machines
that are not containers). The job's folders stay in the job (older agents back them up);
an agent 0.5.0 instead backs up every local file system:

- Before restic it triggers automount points (10 s each) and captures the **disk layout**
  (2 minutes at most): disks and partition tables, md arrays, LUKS and plain dm-crypt
  (header metadata only, never keys, salts, digests or tokens), LVM, file systems with
  their creation parameters, btrfs subvolumes, mounts, `fstab`, swap, firmware boot
  entries and Secure Boot state, boot loader, initramfs and keymap, kernels, network
  interfaces. `lsblk`, `blkid` and `sfdisk` are required; every other tool is optional
  (a missing part is a warning in the manifest). The result is the canonical JSON
  manifest `restow-layout-v1` with a verdict (`supported`, `supported_with_warnings`,
  `unsupported`) and the reasons.
- The sources are every mounted file system of a supported type on a local device (each
  mount point once), the local `fstab` entries including `noauto` and automount ones, and
  every btrfs subvolume below a mounted path except snapper, timeshift and the agent's own
  snapshots. restic runs with `--one-file-system`, `--group-by host` and the additional
  tag `restow-baremetal`. Swap files and snapper/timeshift folders are excluded.
- The manifest is written to `/var/lib/restow-agent/baremetal/layout.json` (folder 0700,
  sanitized tool outputs below `raw/`) **before** the snapshots are taken, so it is part
  of the snapshot it describes, and the same bytes go to the instance with the run report
  (`layout`, at most 512 KiB; a larger one stays in the snapshot only, `layout_too_large`).
  A failed capture still backs up the mounted file systems (`layout_capture_failed`, run
  `partial`).
- `restow-agent baremetal capture` shows what a whole-machine backup would record.
- `restow-agent baremetal plan` computes the restore plan of a manifest (contract
  `restow-plan-v1`): which disk goes where, partition and LV sizes in bytes and target
  sectors, the `mkfs` arguments from the recorded parameters, the driver and Secure Boot
  checks and the steps a restore would take. It is a pure function: it starts no program,
  reads only its arguments (and standard input) and, on Linux, limits itself (data segment
  512 MiB, CPU 30 s). The Restow server runs it in a sandbox after each whole-machine
  backup to check the layout (stage 1) and to show the minimum disk sizes.

  ```
  restow-agent baremetal plan --manifest layout.json --target same --json
  restow-agent baremetal plan --manifest - --facts - --target minimal --json < manifest-then-facts
  ```

  `--target` is `same` (the recorded hardware), `minimal` (every disk at its minimum size,
  shrinking allowed), `other-controller` (NVMe and SATA swapped, for the driver check) or a
  target file (`restow-plan-target-v1`). `--facts` (`restow-plan-facts-v1`) holds the
  kernel module lists and the restore sizes per mount point from the snapshot; without it
  the sizes are estimated from the space in use and drivers are not checked. With both
  `--manifest -` and `--facts -`, standard input carries the manifest and then the facts.
  `--choices FILE` sets the operator's decisions (disk mapping, adoption, shrinking, raw
  LVs, Secure Boot off), `--snapshot ID` the snapshot of the restore step. Exit codes: `0`
  a plan was computed (problems are part of it: `ok` is false), `1` the input was refused
  or the planner failed (with `--json` an `error` object with a code on standard output),
  `2` usage.

macOS and Windows machines ignore `wholeMachine` and back up their folders (one log line).

### Recovery ISO (preview)

The bare-metal restore runs from the Restow recovery ISO, a separate work under the GPL
(GPL-3.0-or-later) in `integrations/recovery/` of the repository: Debian trixie with the
Debian kernel and shim, the tools of `restow-agent recover --list-tools`, this agent and
restic in `/usr/lib/restow-recovery/`, and a fixed list of non-free firmware packages
whose licences are in `restow-recovery_<version>_FIRMWARE-LICENSES.txt`. The ISO is built
reproducibly in CI (twice, on different runners; the release lists it only when both
builds give the same bytes). The sources of every package are attached to the release
(`restow-recovery_<version>_sources.tar`, split into parts of 1900 MiB when large).

**Verify the ISO before you start a machine from it.** Its SHA-256 is a line of the
release's signed `SHA256SUMS` (`recovery/restow-recovery_<version>_amd64.iso`):

```sh
scripts/release/verify-agent-signature.sh agent-SHA256SUMS agent-SHA256SUMS.sig release-signing.pub
grep ' recovery/restow-recovery_0.5.0_amd64.iso$' agent-SHA256SUMS
sha256sum restow-recovery_0.5.0_amd64.iso
```

Take `release-signing.pub` from the Git tag of the release (not from the instance) and
compare its fingerprint with the one in the repository's README.

**The restore.** Start the machine from the ISO, then `restow-agent recover` runs on the
console (`tty1`; `restow.console=ttyS0|ttyS1` on the kernel command line moves it to a
serial console): keyboard layout and language, network (DHCP, or a static address and an
HTTP proxy), the address of the instance and its certificate (system CAs, the instance's
own CA from a second USB stick, or the whole check value of the code dialog typed in), the
recovery code, the match code to compare with the web interface, the approval there, the
snapshot, the plan with every command (`p`), the confirmation (the last four characters of
the identity of each disk that is erased, then `ERASE` or `LÖSCHEN`), the execution, the
check after the restore, the report to the instance, optionally the reconnection of the
restored machine with a reconnect token, and the restart. `?` opens the menu at any prompt
(network, clock, shell, remote access over SSH, log, restart, power off); `a` and Enter,
Ctrl+C, or the web interface cancel a running restore cleanly, and a later run with a new
code offers to continue it without partitioning.

Programs of the restored system (initramfs generators, `grub-install`, `bootctl`,
`vgimportdevices`, `restorecon`) run through the hidden helper `restow-agent chroot-exec`:
new mount, PID, network, IPC, UTS and cgroup namespaces, `pivot_root` into the target, a
fresh `/proc` (with `/proc/sys`, `/proc/sysrq-trigger`, `/proc/irq`, `/proc/bus` and `/proc/fs`
read-only and `kcore`, `kallsyms` and the other kernel views masked, so a program cannot set a
core pattern that runs outside the isolation), `/sys` read-only, a `/dev` with only the null
devices and the target devices,
a reduced capability bounding set (`CAP_SYS_ADMIN` only for the boot loader and LVM tools
when a device-mapper volume is among the target devices), no new privileges, a new session
without a controlling terminal and a seccomp filter (no `mount` or other mount API call
including `open_tree_attr`, `mknod`, `chroot`, module loading, `ptrace`, `kexec`, namespaces,
file handles, system calls newer than its table, device-mapper commands that change mappings,
NVMe passthrough, `TIOCSTI`). The
repository password is cleared and the session's read access ends before the first of
them runs; the passphrases are cleared after the key files are written.

`--answers FILE` (and fw_cfg in QEMU, or a medium labelled `RESTOWANS` with
`restow.answers=media`) runs unattended (`restow-answers-v1`); without `confirmErase`
naming exactly the disks that are erased, nothing is erased. `--plan-only` shows the plan
and changes nothing. `recover` runs only as root and only on the ISO
(`--i-know-this-is-not-the-iso` for tests); this release restores amd64 machines.

**Recovery code (preview, server side only).** The instance can issue a one-time
**recovery code** for a Linux machine (`RC-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX`, valid for 4
hours by default, at most 48, read-only access to that machine's repository only). The
recovery ISO redeems it: it never sends the code itself, only
`SHA-256("restow-recovery-code:" + origin + ":" + code)` for the address it actually
connects to, so a code typed into a look-alike address opens nothing. An administrator
then approves the session in the Restow UI after comparing a six-digit match code, the
ISO collects the repository credentials once, releases its read access before the
machine restarts and reports the result; a prune of the repository waits while a session
runs. The agent contains the code math and the client of this API (`internal/recovery`),
but the recovery ISO with `recover` is not shipped yet, so the UI keeps the code dialog
hidden until a release contains a verified ISO. After a recovery the machine is
reconnected with a separate reconnect token (see "Reconnect a reinstalled machine").

### File system snapshots on Linux (LVM, btrfs)

`fsSnapshot` (per machine in the Restow UI, `auto` or `off`; default `auto` for whole-machine
backups, `off` otherwise) lets the agent back up from snapshots instead of the live file
systems:

- **LVM:** a thick snapshot `<lv>_restowsnap` with the tag `restow-agent-snapshot` and a
  copy-on-write area of 10 percent of the LV (at least 1 GiB, at most 32 GiB), all
  snapshots of a volume group together at most 90 percent of its free space; with less
  than 1 GiB free the LV is read live and the machine's page says how much space to
  leave. Thin LVs get a thin snapshot while the pool's data and metadata are below 80
  percent. While restic runs the agent checks every 30 seconds and stops reading from the
  snapshots when a thin pool passes 90 percent or a snapshot 95 percent (under the policy
  `continue` it backs up again from the live file systems).
- **btrfs:** one read-only snapshot per subvolume below `.restow-snapshots/<run>/` of the
  file system's top level, when at least 5 percent and 2 GiB are free.
- Partitions, md arrays, FAT, LUKS on an LV and other file systems have no snapshot method
  and are read live; that is not an error.
- restic reads the snapshots under the **real paths**: the hidden helper
  `restow-agent snapshot-exec` builds the snapshot tree in a private mount namespace
  (read-only mounts, `noauto` entries mounted read-only only there) and starts restic in it
  with `chroot`. Nothing is mounted on the host; the helper dies with the agent. The sample
  hashes and the ransomware entropy are measured in the same tree.
- Snapshots are removed after the backup; leftovers of a crash are removed when the agent
  starts and before every backup (only LVs with both the tag and the suffix, only
  subvolumes below `.restow-snapshots/`).
- `snapshotOnFailure` applies as for VSS: a snapshot that failed is `snapshot_failed`, no
  snapshot possible at all (tools missing, no rights) is `snapshot_unavailable`. The report's
  `consistency.method` is `lvm`, `btrfs` or `mixed`.

**Restore task.** Restores into `targetDir`, or by default into
`<first backed-up folder>/Restow-Restore-<yyyyMMdd-HHmmss>` (the first backed-up folder
that only root can change; else `/` on Linux, `/Users` on macOS). The target must be a
plain absolute path (no `..`, `.`, double or trailing slash; code `invalid_task`), its
parent must exist and, like every folder above it, be changeable by root only (a
world-writable folder with the sticky bit such as `/tmp` is fine; code `target_unusable`):
a user who owns a folder on the way could swap the new folder for a link while root
restores into it. The target must not exist or must be an empty folder owned by root,
otherwise the run fails with code `target_not_empty` and nothing is touched. A new target
is created with mode 0700 (the restored files keep their own modes and owners). restic is
additionally told `--overwrite never` and `--verify`. Selected paths are escaped so that
file names with `*`, `?` or `[` match exactly.

**verify_sample task.** Restores the listed files into a temporary folder below the
agent's data directory, compares SHA-256, deletes the copy and reports per file
(`hash_mismatch`, `missing`, ...).

**Sample rule.** Up to 20 random regular, non-empty files of the snapshot, none larger
than 256 MiB, at most 1 GiB in total. The hash is taken from the file on disk, but only
for files that are provably unchanged since the snapshot (same size and modification time
before and after hashing). A later mismatch therefore points at the backup, not at an edit
made afterwards.

**Run reporting.** `POST /agent/v1/runs` at start, progress every 5 seconds (best effort;
restic is asked for a status message every 2 seconds, `RESTIC_PROGRESS_FPS=0.5`, so each
report is fresh; 0.1.x agents reported every 10 seconds), and a finish report with status (`succeeded`, `partial`, `failed`),
snapshot id, statistics, errors (at most 100), the sample and the last 200 log lines with
secrets masked. If the instance cannot be reached when a run ends, the report is kept in
an outbox on disk and delivered with a later heartbeat. A run that was in progress when
the agent or machine died is reported as `failed` with code `interrupted` at the next
start.

**Self-update.** Every 6 hours (and one minute after start) the agent asks
`GET /agent/v1/update`. For a newer version it first downloads the release's
`SHA256SUMS` and `SHA256SUMS.sig` from the instance and checks the signature against the
key compiled into the agent; nothing of an unsigned or wrongly signed release is used.
Then it downloads the agent (and restic, when the release pins another one) and the
release's license notices from the same host, checks each file against its signed SHA-256
(the notices are installed first, mode 0644; a release without them updates as before), stages it with
`O_CREATE|O_EXCL|O_NOFOLLOW` under a random name in the root-owned bin folder, runs the
new agent's `version` (only after the checks) and renames it over the current binary
(the old one stays as `restow-agent.prev`). The service manager then restarts the agent.
Updates are only applied while no run is active. Development builds (`0.0.0-dev`) and
builds without a release key (a checkout whose `release-signing.pub` is only a
placeholder, such as a fork before its own key ceremony) never update. An administrator can pause automatic agent
updates for a whole tenant (Servers & clients › Inventory; `PUT /api/v1/endpoints/agent-updates`).

**Start-up check.** The service only works from the root-owned location: before anything
else the agent checks that its binary, restic and every folder above them belong to root
and are not writable by group or others. An agent that starts from `/usr/local/bin`,
where pre-release builds installed it, installs its own signature-checked release into
the root-owned location, points the systemd unit or LaunchDaemon at it (launchd is
reloaded by a one-shot job, `com.restowbackup.agent.reload`, outside the agent's own job)
and lets the service manager start it from there; that process removes the old files. While the installation is not safe the agent runs no backup, no
task and no hook and says why in its log, every 30 minutes; re-running the install
command repairs it. The service definition is rewritten when it differs from what the
running version installs (location, hardening).

### SQL Server (native backup, preview)

On Windows the backup job can switch on a native backup of SQL Server (`config.sql`,
docs/BAREMETAL-WINDOWS.md 5.1, stage W2a). It changes no backup chain of the customer:

- **Sign-in.** The agent connects over Shared Memory (`lpc:.\<instance>`) with integrated
  authentication as its service SID `NT SERVICE\RestowAgent`; no SQL credential is stored
  anywhere. A database administrator creates the login once per instance (the installer
  prints the lines, the Restow UI shows them with a variant with smaller rights):
  `CREATE LOGIN [NT SERVICE\RestowAgent] FROM WINDOWS;` and
  `ALTER SERVER ROLE [sysadmin] ADD MEMBER [NT SERVICE\RestowAgent];`.
- **Script.** The T-SQL runs in Windows PowerShell 5.1 with `System.Data.SqlClient`, from a
  script compiled into the agent (`internal/sqlserver/sql.ps1`), written to
  `C:\ProgramData\Restow\data\tmp` with a DACL for SYSTEM and Administrators and checked
  against the embedded copy before each start; no hook permission is needed. Every T-SQL
  text is fixed (`internal/sqlserver/statements.go`); names and paths go in as parameters,
  or through `QUOTENAME` on the server for commands that take no variable.
- **Backup.** After the file run of a slot (also after a failed one; without paths only
  these runs start) one run of kind `sql` per instance: `BACKUP DATABASE ... WITH
  COPY_ONLY, CHECKSUM, NO_COMPRESSION` of each selected database into
  `C:\ProgramData\Restow\data\staging\sql\<instance>` (or the job's `stagingDir`), written by
  SQL Server itself under its service SID, which gets Modify on that folder only. A job's
  `stagingDir` must have a trusted parent and be new or empty: the agent takes it over (owner
  Administrators, protected DACL, the marker `.restow-sql-staging`); a folder with other files
  in it is refused (`sql_staging_unusable`) and never re-permitted or emptied. The space is
  planned first (`sql_staging_too_small`, never a silent fallback). Then one restic snapshot
  of the folder with the tags `restow-sql` and `restow-sql-instance=<name>`, without a shadow
  copy. The staging files are deleted after the snapshot, and on every other way out of the
  run too (a failed or partial `BACKUP`, a stop, a failed snapshot): the next run writes them
  again. The report carries the facts of each backup from `RESTORE HEADERONLY`
  and `RESTORE FILELISTONLY` of the file (LSNs as decimal strings), its SHA-256 and size.
  While the native backup covers a database, the file backup leaves its files out.
  `tempdb`, database snapshots and databases that are not `ONLINE` are not backed up.
- **Check** (task `sql_verify`, planned by the server). The newest full of each database is
  fetched from the repository, its SHA-256 compared, restored as
  `<db>__restow_verify_<time>` with `MOVE` targets from `FILELISTONLY` of the fetched file,
  cut off the Service Broker (`SET NEW_BROKER`), checked with `DBCC CHECKDB ... WITH
  NO_INFOMSGS, ALL_ERRORMSGS, TABLERESULTS` (`PHYSICAL_ONLY` above `maxGiB`) and dropped.
  The planned name goes into `data\sql-verify-journal.json` before the `RESTORE`; a copy
  left by a crash is dropped before the next check, and only a name from that journal. The
  agent reports facts only; the server decides green, red or incomplete. What a CHECKDB
  proves is decided in the agent (`internal/sqlserver/checkdb.go`): its TABLERESULTS rows and
  raised consistency errors are evidence; anything that only stopped it (tempdb or log full,
  out of memory, a broken connection) makes the check incomplete, never red. Restore and
  check keep a reserve free on every volume they write to: 1 GiB, and on the volumes of the
  data and log files the larger of 1 GiB and a tenth of the volume.
- **Restore under a new name** (task `sql_restore`): fetched, hash checked, restored into the
  target instance's default folders, optionally checked with `CHECKDB`. A name that exists
  is refused, also in the batch of the `RESTORE` itself; the existing database is never
  touched. After a `RESTORE` that failed or did not end (time limit, crash, stop) the new
  name is dropped only while it is in `RESTORING`; anything else that is left is named in
  the run with its state and files.
- **Inventory.** Every 6 hours while the native backup is on, or once when the Restow UI
  asks for it ("Check sign-in"), the heartbeat carries the SQL inventory (at most 64 KiB).
  Without the native backup the agent never connects on its own: a connection without a
  login writes a failed login into the instance's error log.
- Heartbeat and enrollment announce the capability `sql_native_v1`; the server offers no
  SQL Server action to an agent without it. On Linux and macOS the setting is logged once
  and ignored.

## Hooks

Hooks are commands the Restow server asks the agent to run before and after a backup, for
example a database dump. They run as root, so **the machine decides** whether it runs them,
and only root on the machine can change that. The policy is stored in `state.json`; the
server cannot write it, it only sees it in the heartbeat and refuses hook settings the
machine would not run.

| Policy | Set with | What runs |
| --- | --- | --- |
| `off` (default) | `restow-agent hooks off` | Nothing. A configured hook is skipped; the backup runs and is `partial` with code `hooks_not_allowed`. |
| `scripts` | `restow-agent hooks scripts`, installer `--hooks=scripts` | Only a script named in the hook (for example `db-dump`) in `/etc/restow-agent/hooks.d`: a regular executable file owned by root, not writable by others, in a folder only root can change. It runs directly, without a shell and without arguments. |
| `any` | `restow-agent hooks any`, installer `--hooks=any` | Any command, through `/bin/sh -c`. Whoever can change the endpoint's settings in Restow (and signed in within the last ten minutes) can then run commands as root on the machine. |

Hooks run in a reduced environment (plus `RESTOW_ENDPOINT_ID`, `RESTOW_RUN_ID`,
`RESTOW_HOOK`, and `RESTOW_BACKUP_STATUS` for the post hook). Timeouts: 60 minutes (pre)
and 30 minutes (post); on a timeout the whole process group is stopped. Their output goes
into the run log. A failing pre hook stops the backup (the data may be inconsistent); the
post hook still runs. A failing post hook turns a successful backup into `partial`. Hooks
must not print secrets: the agent masks its own secrets and common secret patterns,
nothing more. The policy is read at every backup, so a change applies without a restart;
the server learns it with the next heartbeat (within five minutes).

**Windows.** Hooks run as SYSTEM in Windows PowerShell 5.1
(`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand`, from
the system folder). Every command is wrapped so the exit code means something: a failing
cmdlet stops the hook with 1, a native program keeps its code (`cmd /c exit 7` gives 7), an
own `exit 5` gives 5. A native program failing in the middle of a command does not stop it
(as `sh -c` without `set -e`). The `scripts` policy runs `.ps1` (through the same wrapper)
and `.exe` files from `C:\ProgramData\Restow\state\hooks.d` that only SYSTEM,
Administrators and TrustedInstaller can change and that one of them owns (where
administrators own what they create, run `icacls <file> /setowner *S-1-5-32-544` on a script
you copied there); `.cmd` and `.bat` are not run (call them from a `.ps1`). A group policy with the execution policy `AllSigned` or `Restricted` wins
over `-ExecutionPolicy Bypass`; the run log then names it. Each hook runs in its own Job
Object: a timeout or a cancelled run ends the hook and everything it started at once,
without a grace period; after a normal end, background processes it started live on.

**Networking.** HTTPS only (TLS 1.2 or newer, system trust store, redirects to `http://`
refused). Calls have timeouts and retry with exponential backoff and jitter, honoring
`Retry-After`; requests that are not safe to repeat are only retried when they cannot
have reached the server. Errors say what to do: expired or used token ("create a new one
in the UI"), revoked endpoint, untrusted certificate, DNS and firewall problems. Proxy
settings (`HTTPS_PROXY`, `NO_PROXY`) and a private CA bundle (`SSL_CERT_FILE` on Linux)
are passed on when they are set in the service environment, for example with
`systemctl edit restow-agent`.

## Security model

- **Outbound only.** No listening socket. The instance never connects to the endpoint;
  tasks travel in the answer to the agent's heartbeat.
- **Append-only is enforced by the instance**, not by the agent: the agent authenticates
  to the restic REST endpoint with its own secret, and that endpoint refuses deletes and
  overwrites (except for lock files). The agent also never calls `forget`, `prune` or any
  delete operation. The integration tests run the real agent against restic's
  `rest-server --append-only` and assert that `restic forget --prune` with the agent's
  credentials fails and leaves the snapshots in place.
- **The agent never holds credentials of the storage target.** It only knows its agent
  secret and the repository password of its own repository.
- **One repository and one password per endpoint.** The password is generated by the
  server, stored there encrypted with the tenant's key (so an administrator can restore
  even if the endpoint is gone) and given to the agent at enrollment.
- **Secrets at rest.** `/etc/restow-agent/state.json` (mode 0600, directory 0700, owner
  root) holds the agent secret and the repository password in plain text; the agent
  corrects looser permissions and refuses a file owned by someone else. Nothing else
  secret is stored. `status.json` is world-readable and contains no secrets.
- <a id="secrets-are-not-backed-up"></a>**Secrets are not backed up.** Every backup, on every
  system and with or without whole machine, excludes the agent's state file and its
  temporary copies (`/etc/restow-agent/state.json` and `.state-*.tmp`; macOS also in the
  `/private/etc` and `/System/Volumes/Data` spellings; Windows
  `C:\ProgramData\Restow\state\state.json`), and on Linux the state of restow-pve
  (`/etc/restow-pve/state.json`, `.state.json.*`). Older snapshots may still contain it;
  the restore dialog of the instance hides it.
- **Secrets in use.** The enrollment token is read from the environment, never from a
  flag or URL, and removed from the environment at once. restic receives the repository
  password and the REST credentials only through environment variables, never on a
  command line. Child processes (restic, hooks) inherit only an allowlist of variables.
- **Secrets in logs.** Everything the agent logs, the run log tail sent to the server and
  error messages pass a redactor: exact secret values (and their URL-encoded forms),
  `rsea_`/`rset_` tokens, `Authorization` headers, credentials inside URLs and
  `NAME=value` pairs whose name suggests a secret. The integration tests check the
  agent log, the command output and the log tail for the real secrets.
- **Signed releases.** Every agent release is signed by the maintainer with an Ed25519
  key that never leaves the maintainer's machine (see [Release signing](#release-signing)).
  The signature covers the release's `SHA256SUMS`, which lists the SHA-256 of every agent
  and restic binary and of the license notices installed with them. The public key is compiled into the agent and written into the
  install scripts, so a compromised Restow instance cannot make an installed agent run a
  binary of its own: the self-update refuses anything that is not signed with that key.
  Limit: the first installation trusts the install script the instance serves (as any
  `curl | sh`); to rule out a compromised instance there, compare the key fingerprint the
  script prints with the published one, or check the release by hand. restic itself is
  pinned in `tools.env` with checksums that were verified against the GPG-signed
  `SHA256SUMS` of the official release.
- **Root-owned installation.** The binaries live in `/opt/restow-agent/bin` (Linux) or
  `/Library/Application Support/Restow/bin` (macOS). The installer and the agent refuse a
  location that a user other than root could change (owner root, no group or other write
  permission, along the whole path). That is why the agent does not live below
  `/usr/local`, which belongs to a user on Intel Macs with Homebrew.
- **Hooks need the machine's consent** (see [Hooks](#hooks)). With the policy `any`,
  whoever can change the endpoint's configuration in Restow can run commands as root on
  that machine; with `off` (default) or `scripts` they cannot.
- **The repository is on the instance.** The agent sends its secret to the restic
  repository, so it only accepts a repository URL on the instance's own host (scheme and
  host name), whatever the enrollment answer or `state.json` says.
- **The enrollment token** never appears in a command line, URL or log: the installer
  reads it with hidden input or from a root-only file and hands it to `enroll` in the
  environment of that one process.
- **Service hardening.** The agent runs as root and must read everything and restore
  anywhere, so the file system stays fully visible and writable. The systemd unit adds
  what that still allows: `NoNewPrivileges`, `ProtectKernelTunables`,
  `ProtectKernelLogs`, `ProtectControlGroups`, `ProtectHostname`, no kernel module loading
  (`CapabilityBoundingSet=~CAP_SYS_MODULE`, `SystemCallFilter=~@module`),
  `RestrictNamespaces=mnt` (only the snapshot helper's mount namespace), `RestrictRealtime`, `LockPersonality`,
  `SystemCallArchitectures=native` and `UMask=0077` (launchd: `Umask` 077). Not used, on
  purpose: `ProtectSystem`, `ProtectHome`, `PrivateTmp` (backups of arbitrary paths and
  restores into them), `ProtectKernelModules` (hides `/usr/lib/modules` from a backup of
  `/`), `PrivateDevices` and `ProtectClock` (device access for LVM or fsfreeze hooks and
  restores of device nodes). Hooks inherit the hardening: a hook that needs namespaces
  (rootless containers) does not work.
- The service runs with low CPU and I/O priority and is restarted by systemd / launchd if
  it stops.
- **Windows (preview).** The service `RestowAgent` runs as LocalSystem with a reduced list of
  privileges (backup, restore, security, take ownership, symbolic links, change notify,
  impersonate, create global, manage volume): the service control manager removes all
  others, so restic and hooks never hold `SeDebugPrivilege` or `SeTcbPrivilege`. The
  folders below `C:\ProgramData\Restow` have a protected DACL (SYSTEM and Administrators;
  `status.json` readable by Users). The agent secret and the repository password are
  additionally encrypted with DPAPI for the machine; that only protects a copy of the file
  alone: any process on the machine that can read the file can decrypt it, so the DACL is
  the boundary. The trust check reads owner and DACL of every folder from the file up to the
  drive root (SYSTEM, Administrators and TrustedInstaller are trusted; nobody else may
  write, delete or change permissions; adding entries to `C:\` or `C:\ProgramData` is
  allowed above the folder itself) and refuses links, junctions and mount points. restic and
  hooks run in Job Objects, so they end with the agent. Security-relevant events go to the
  Application event log, source `Restow`.

## Files

| Path | Content |
| --- | --- |
| `/opt/restow-agent/bin/{restow-agent,restic}` (macOS: `/Library/Application Support/Restow/bin/`) | Binaries, owned by root (`restow-agent.prev`: previous agent after an update) |
| `/opt/restow-agent/THIRD_PARTY_NOTICES.txt` (macOS: `/Library/Application Support/Restow/THIRD_PARTY_NOTICES.txt`) | License notices of the agent, Go, restic and the modules in restic (mode 0644) |
| `/usr/local/bin/restow-agent` | Link to the agent for administrators, only where `/usr/local/bin` belongs to root |
| `/etc/restow-agent/hooks.d/` | Hook scripts root allowed for the `scripts` policy |
| `/etc/restow-agent/state.json` | Enrollment: instance URL, endpoint id, agent secret, repository URL and password, hook policy (0600) |
| `/var/lib/restow-agent/status.json` | Runtime status for `restow-agent status` (no secrets) |
| `/var/lib/restow-agent/cache` | restic cache (metadata of the repository; can grow to a few GB for large repositories and can be deleted) |
| `/var/lib/restow-agent/baremetal/` | Layout manifest `layout.json` and sanitized `raw/` tool outputs of the last whole-machine backup (0700; Linux, preview) |
| `/var/lib/restow-agent/{tmp,restic-tmp,outbox}` | Temporary restore copies, restic option files, undelivered run reports |
| `/var/log/restow-agent/agent.log` | Agent log, rotated at 5 MB, 3 files kept (Linux: also in the journal; macOS: `launchd.log` for crash traces) |
| `/etc/systemd/system/restow-agent.service` | systemd unit (Linux) |
| `/Library/LaunchDaemons/com.restowbackup.agent.plist` | LaunchDaemon (macOS) |
| `C:\Program Files\Restow\bin\{restow-agent.exe,restic.exe}` | Binaries (Windows; `restow-agent.exe.prev`: previous agent after an update) |
| `C:\Program Files\Restow\THIRD_PARTY_NOTICES.txt` | License notices (Windows) |
| `C:\ProgramData\Restow\state\state.json`, `hooks.d\` | Enrollment with DPAPI-protected secrets, hook scripts (Windows; SYSTEM and Administrators only) |
| `C:\ProgramData\Restow\data\{status.json,cache,tmp,restic-tmp,outbox,run.lock}` | Status (readable by Users), restic cache, temporary files, run lock (Windows) |
| `C:\ProgramData\Restow\logs\agent.log` | Agent log (Windows); security events also in the Application event log, source `Restow` |
| `HKLM\SYSTEM\CurrentControlSet\Services\RestowAgent` | The Windows service; `Environment` holds the proxy set with `-Proxy` |

## Build

Go is not required on the host; the scripts use the pinned `golang` image (`GO_IMAGE` in
`tools.env`) when no `go` is on the PATH. The Go version is 1.26 or newer (`go.mod`).

```sh
./build.sh                          # development build 0.0.0-dev, all five targets into dist/<os>-<arch>/
./build.sh --version 0.1.0          # a release build (needs the release key in release-signing.pub; signed separately)
```

`build.sh` cross-compiles `linux/amd64`, `linux/arm64`, `darwin/amd64`, `darwin/arm64` and
`windows/amd64` (a preview, see below; the files are `restow-agent.exe` and `restic.exe`, restic
from the pinned `.zip`) with `CGO_ENABLED=0 -trimpath -buildvcs=false` and the version injected through
`-ldflags`, downloads the pinned restic release for every target and verifies its SHA-256
against `tools.env` before unpacking, and writes checksums:

```
dist/<os>-<arch>/restow-agent
dist/<os>-<arch>/restic
dist/<os>-<arch>/SHA256SUMS
dist/SHA256SUMS                  <- all files, relative paths: the file the maintainer signs
dist/SHA256SUMS.sig              <- added by the release (see Release signing)
dist/VERSION  dist/RESTIC_VERSION
```

Options: `--version X.Y.Z` (or `RESTOW_VERSION`), `--out DIR`, `--targets "linux-amd64 ..."`,
`--no-restic`. `RESTOW_COMMIT` and `SOURCE_DATE_EPOCH` make the embedded commit and date
explicit. The restic version and all checksums live in `tools.env`;
`scripts/pin-tools.sh restic <version>` prints updated lines after verifying the release
signature.

The Restow server serves `dist/` as `/install/agent/<version>/...` (`SHA256SUMS` and
`SHA256SUMS.sig` byte for byte) and the files in `install/` as `/install/linux.sh` and
`/install/macos.sh`, replacing the placeholders `__RESTOW_URL__` (the public URL of the
instance), `__RESTOW_VERSION__` and `__RESTOW_RELEASE_KEY__` (the key line of
`release-signing.pub`, empty for the placeholder). It offers only signed releases as
updates.

## Release signing

Agent releases are signed with an Ed25519 key that only the maintainer holds, in the
OpenSSH signature format (`ssh-keygen -Y sign`, namespace `restow-agent-release`) over
the release's `SHA256SUMS`. Why this format: the stock `ssh-keygen` of every supported
macOS and of current Linux distributions creates and checks it, so neither the maintainer
nor an operator needs extra tools (macOS's LibreSSL cannot do Ed25519; minisign or
signify are not installed anywhere by default); OpenSSL 3 can check the same signature on
Linux; and the agent checks it with the Go standard library. The signature covers the
checksum list, which in turn covers every binary of the release.

The public key lives in `release-signing.pub` at the root of this folder (fingerprint
`SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o`, ED25519, `restow-agent-release`). It is
compiled into the agent (`go:embed`) and written into the install scripts by the server. The
file in this repository has held that key since 0.1.0. In a checkout where it is only a
placeholder (a fork before its own key ceremony), release builds fail (`build.sh` refuses
any version but a development build, `*-dev`), agents install no updates and the install
scripts only install development builds (and only with `RESTOW_ALLOW_UNSIGNED_DEV=1`, which
a release version ignores).

### Key ceremony (once)

Done for 0.1.0: the key with the fingerprint above was created this way, its public half is
committed as `release-signing.pub` and the fingerprint is in the release notes. The steps
stay here for a key replacement (see below) and for forks with their own key.

On the maintainer's own machine, not on a server or CI runner:

```sh
scripts/release/sign-agent.sh --keygen ~/restow-keys/restow-agent-release
# the same by hand:
ssh-keygen -t ed25519 -a 100 -C restow-agent-release -f ~/restow-keys/restow-agent-release
```

1. Choose a long passphrase and keep it in the password manager.
2. Copy `~/restow-keys/restow-agent-release.pub` over `agent/release-signing.pub` (one
   line, `ssh-ed25519 AAAA... restow-agent-release`), commit it and publish its
   fingerprint (`ssh-keygen -l -f agent/release-signing.pub`) in the release notes.
3. Back up the private key file offline, at least twice (for example an encrypted USB
   stick in a safe and a password-manager attachment); never into a repository, a cloud
   drive without end-to-end encryption or CI. Without it no further agent update can be
   installed by the agents in the field, only by re-running the installer with a new key.
4. Test once: `scripts/release/sign-agent.sh` signs nothing without a draft, so sign a
   scratch file: `ssh-keygen -Y sign -f <key> -n restow-agent-release <file>` and check it
   with `scripts/release/verify-agent-signature.sh <file> <file>.sig agent/release-signing.pub`.

If the key is lost or leaks: create a new one, commit the new public key and release a
new version. Agents in the field only accept the key compiled into them, so after a
**leak** every machine must be re-installed with the install command (the old key could
sign a malicious update); after a **loss** the same is needed to move them to the new key.

### Signing a release

The release workflow (`.github/workflows/release.yml`) builds the agent for every target,
puts its `SHA256SUMS` on the draft GitHub release as `agent-SHA256SUMS` and waits in the
environment `agent-release-signing` (configure it with the maintainer as required
reviewer). On the signing machine:

```sh
scripts/release/sign-agent.sh v0.1.0 --key ~/restow-keys/restow-agent-release
```

A release with the recovery ISO (its line `recovery/restow-recovery_<v>_amd64.iso` in
`agent-SHA256SUMS`) is signed only after a third build of the ISO outside GitHub matched it.
On a Linux amd64 Docker host (no signing key there), in a clone checked out at the tag:

```sh
git clone --branch v0.5.0 --depth 1 https://github.com/restow-backup/restow.git && cd restow
sh scripts/release/rebuild-iso.sh v0.5.0
```

It takes the agent build of the release run, checks it against the draft's list, builds the
ISO, compares it and prints the SHA-256. On the signing machine, pass that value:
`scripts/release/sign-agent.sh v0.5.0 --key <key> --iso-sha256 <SHA-256>` (or `--iso <path>`
with the ISO itself). The ISO is built the same on hosts started with UEFI and with BIOS
(integrations/recovery/README.md, "Reproducible build").

The script downloads `agent-SHA256SUMS` with `gh`, shows it (repository, release with the
short commit, the fingerprint of the release key and the checksum list), signs it with
`ssh-keygen` (asks for the passphrase), verifies the signature against
`agent/release-signing.pub` as committed at the tag, uploads `agent-SHA256SUMS.sig` to the
draft and lets the workflow continue (approves the waiting job, or re-runs it when the
environment is not set up). The workflow checks that the signature covers exactly its
build, builds the images with the signed agent (the Dockerfile checks the signature
again), runs the release smoke, checks the signature once more and only then publishes
the draft. The private key never enters the repository or CI.

### The storage node's Secure Boot key

The storage node appliance (docs/STORAGE-NODE.md) starts under Secure Boot through shim, and
shim takes RSA certificates only; the release key above is Ed25519. Its kernel image (UKI) is
therefore signed with a key of its own, kept next to the release key and used by the same
script. A release builds a storage node only when
`integrations/storage-node/secureboot.crt` is committed at its tag; without it the storage
node jobs are skipped.

Once, on the signing machine (needs `openssl` and `brew install osslsigncode`):

```sh
scripts/release/sign-agent.sh --keygen-secureboot ~/restow-keys/restow-secureboot
```

It asks for a passphrase and writes `restow-secureboot.key` (RSA 2048, encrypted) and
`restow-secureboot.crt` (self-signed, ten years, code signing). Commit the certificate as
`integrations/storage-node/secureboot.crt`, put its SHA-256 fingerprint (printed) into the
README, and back the key up offline like the release key. A leaked key needs a new one and a
new enrolment on every node (MokManager), a lost one only a new enrolment.

Per release with a storage node, the workflow first builds the UKI unsigned and puts it on
the draft (`restow-node_<v>_amd64-unsigned.efi`), then waits in the environment
`agent-release-signing`. Start `scripts/release/rebuild-iso.sh <tag>` on the Docker host
right away and leave it running: it builds the UKI from the tag, compares it and prints

```sh
scripts/release/sign-agent.sh <tag> --uki --uki-sha256 <SHA-256> --secureboot-key ~/restow-keys/restow-secureboot.key
```

Run that on the signing machine: it signs the UKI with `osslsigncode` (asks for the
passphrase) only when it equals the rebuilt one, checks the signature against the committed
certificate, uploads it detached (`restow-node_<v>_amd64.efi.sig`) and lets the workflow go
on. The workflow builds the installer ISO with the signature twice, starts it under Secure
Boot with the committed certificate as MOK, and lists it in `agent-SHA256SUMS` as
`node/restow-node-installer_<v>_amd64.iso`, together with the parts of an update that installed
nodes fetch (`node/restow-node-root_<v>_amd64.erofs`, `-verity_<v>_amd64.img`, `_<v>_amd64.roothash`,
`_<v>_amd64.efi`; docs/STORAGE-NODE.md 9), only when both builds made the same five files.
`rebuild-iso.sh` meanwhile builds them a third time with the same signature and, with the
recovery ISO, prints the command for the agent signature with `--node-sha256` added: one hash
over the five `node/` lines, which `sign-agent.sh` computes again from the list it signs.

**Windows preview: Defender submission.** `restow-agent.exe` and `restic.exe` carry no
Authenticode signature. Before signing every prerelease and release, submit both files
(SHA-256 in the request to sign from the job `agent-sums`) at Microsoft's "Submit a file for
malware analysis" as a software developer, and wait for a clean verdict; the builds are
reproducible, so the hashes are final once the job `agent` ran. This is a manual step of the
maintainer.

The script runs from any directory and needs no clone of the repository with the tag. The
repository is `--repo <owner/name>`; without it the script uses the GitHub repository of the
clone it lives in (as `gh repo view` reports it) and otherwise `restow-backup/restow`.
It reads the tag, its commit and `agent/release-signing.pub` at the tag from that clone
when the clone belongs to the repository and has the tag (after a `git fetch --tags`
that it tries first). In every other case (a clone without the tag, a copy of the
source tree without a GitHub remote, no repository at all) it reads them from GitHub
with `gh api`: the tag is resolved to its commit (an annotated tag is dereferenced)
and the public key is read at that commit. The new signature is always checked against the
key committed at the tag, never against a key file from the working directory, and `gh`
needs to be logged in with push rights to the repository either way.

```sh
# from anywhere, for a release of another repository (a fork with its own key)
scripts/release/sign-agent.sh v0.2.0 --repo my-org/restow --key ~/restow-keys/restow-agent-release
```

### Signing a rebuild of the recovery ISO

A rebuild of the recovery ISO of a published release against a newer Debian snapshot (tag
`recovery-v<version>.<n>`, workflow `recovery-rebuild.yml`, docs/CI.md "Recovery ISO rebuilds")
is signed with the same key and the same script, in the same namespace:

```sh
scripts/release/sign-agent.sh recovery-v0.5.0.1 --key ~/restow-keys/restow-agent-release --iso <rebuilt ISO>
```

The draft carries `recovery-SHA256SUMS` with exactly two lines: the rebuilt ISO
(`recovery/restow-recovery_0.5.0.1_amd64.iso`) and `release/agent-SHA256SUMS`, the SHA-256 of
the signed checksums of `v0.5.0`. The script refuses anything else, checks that `v0.5.0` is
published and its `agent-SHA256SUMS` verifies against the key at the tag, compares the binding
line with it, compares the ISO rebuilt on your machine (`--iso` is required here), signs, uploads
`recovery-SHA256SUMS.sig` and approves the waiting job. Installations of 0.5.0 take only a
rebuild whose signed list names their own release (docs/BAREMETAL.md 26.13).

### Checking a release by hand

```sh
scripts/release/verify-agent-signature.sh SHA256SUMS SHA256SUMS.sig agent/release-signing.pub
# or with ssh-keygen alone:
printf 'restow-agent-release %s\n' "$(cut -d ' ' -f 1-2 agent/release-signing.pub)" > allowed_signers
ssh-keygen -Y verify -f allowed_signers -I restow-agent-release -n restow-agent-release -s SHA256SUMS.sig < SHA256SUMS
```

`SHA256SUMS` and `SHA256SUMS.sig` of a release are on the GitHub release
(`agent-SHA256SUMS`, `agent-SHA256SUMS.sig`) and on every instance at
`/install/agent/<version>/`. For a machine without `ssh-keygen` 8.1+ or OpenSSL 3, check
on another machine and pass the SHA-256 of the checked `SHA256SUMS` to the installer
(`RESTOW_SHA256SUMS_SHA256`).

## Tests

```sh
scripts/test.sh                 # gofmt, go vet for all five targets, unit tests with the race detector, build.sh test, ShellCheck
scripts/test-build.sh           # build.sh with a stand-in go (layout, checksums, --no-restic); no Go, Docker or network
scripts/integration.sh          # real restic + rest-server (append-only) on Linux, in Docker
scripts/integration.sh --native # the same natively on this machine (macOS or Linux)
scripts/test-install.sh         # install/linux.sh end to end in a container (fake systemd)
scripts/test-install-macos.sh   # install/macos.sh on a Mac, unprivileged, relocated root
scripts/test-systemd.sh         # real systemd (privileged container): hardening and the move of an older installation (RESTOW_TEST_OLD_REF)
scripts/lint.sh                 # ShellCheck only
go run ./scripts/sigdiff -n 400 # Ed25519 vectors for the differential test of the Windows installer
# on Windows (CI job agent-windows):
go test -tags windowsintegration ./internal/...   # service, DPAPI, ACLs, Job Objects, hooks (as administrator)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-install-windows.ps1
```

The Windows installer checks the release signature with its own Ed25519 code in
PowerShell. `scripts/sigdiff/ref.go` is the same algorithm in Go (`math/big`); `go test`
compares it with `crypto/ed25519` on the RFC 8032 vectors and 600 mutated signatures (bit
flips in R and S, S + L, high bits, non-canonical R, other message or key, wrong length).
On Windows, `test-install-windows.ps1` compares the PowerShell code itself with Go on the
committed vectors and 300 new ones, checks the SSHSIG fixtures in `install/testdata/sshsig`
(regenerate with `go run ./scripts/sigdiff -sshsig install/testdata/sshsig`) and a signature
made by `ssh-keygen`, and installs, repairs and removes the agent against the fake instance
below a prefix.

The install test builds a release from a copy of the checkout with a throwaway signing
key and checks: the signature (ssh-keygen and OpenSSL 3), a re-hashed `SHA256SUMS`, an
unsigned release, systems without a verifier and the manual pin, the root-owned layout
and its refusal of a folder others can write to, `--hooks`, the token file, and the move
of an installation below `/usr/local` without running its binary. `test-systemd.sh` runs the
integration tests as a transient service with exactly the unit's hardening, checks that
the hardening holds (no privileges from setuid binaries, no kernel modules, no namespaces,
`/proc/sys` read-only, umask 077) while a backup and restore of `/etc` and `/usr/lib` stays
complete, and lets an older agent (built from `RESTOW_TEST_OLD_REF`, installed by its own
installer below `/usr/local`) self-update to a signed build of the checkout and move
itself to `/opt/restow-agent`.

The integration tests download restic and rest-server with the pinned checksums. They
prove: backup with exclusions and hooks, an incremental backup, restore of a folder and of
a whole snapshot into new folders (hash comparison, symlinks, unicode and glob characters
in names), refusal to restore into a non-empty folder, `verify_sample` with matching and
wrong hashes, the append-only guarantee, interruption and automatic resume, and the
shipped binary through `enroll`, `status`, `backup-now`, `run` and `uninstall`.

What was and was not exercised for 0.1.0, as limits you should know before you roll the
agent out:

- The unit and integration tests ran on Linux (Debian, arm64, in Docker) and natively on
  macOS 26 (Apple Silicon) with restic 0.19.1 and rest-server 0.14.0.
- `scripts/test-install.sh` ran `install/linux.sh` end to end in a Linux container,
  `scripts/test-install-macos.sh` ran `install/macos.sh` natively on macOS 26 as a normal
  user in a relocated root (signature check with the stock `ssh-keygen`, paths with
  spaces, the move of a `/usr/local` layout), and the release smoke (check 10) runs the
  real install script through the instance's Caddy edge.
- `scripts/test-systemd.sh` ran under a real systemd 252 (Debian 12, privileged
  container): the integration tests inside the unit's hardening, and an older
  installation below `/usr/local` that self-updated to a signed build and moved itself
  to `/opt/restow-agent`.
- Not exercised: a real launchd (the LaunchDaemon, its reload job and the `launchctl`
  sequences are tested with recorders), the amd64 binaries (cross-compiled and vetted,
  not run), and RHEL-family systems with OpenSSH 8.0 (simulated with stand-in tools).
  Treat the first installation on each platform as a pilot:
  one test machine (on macOS, if you have one, an Intel Mac with Homebrew), then
  `restow-agent status`, `restow-agent backup-now` and a restore of a folder before you roll
  it out.

## Dependencies

The agent uses the Go standard library (BSD-3-Clause, part of the Go toolchain) and, from 0.6.0,
the SQLite library `modernc.org/sqlite` (BSD-3-Clause; the SQLite C library it translates to Go is
public domain) with the nine modules it needs (MIT and BSD-3-Clause), for the online backup of
SQLite databases (docs/DATABASES.md 4.1). `go.mod` and `go.sum` pin them; their license texts are
vendored in `licenses/agent-deps/` by `node scripts/restic-licenses.mjs vendor --agent`, and
`scripts/ci/check-go-deps.mjs` fails as soon as the agent compiles any other module or another
version. A new module needs its license checked against `scripts/ci/license-policy.json` first.

| Component | License | How it is used |
| --- | --- | --- |
| [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) 1.63.0 with modernc.org/libc, memory and mathutil, golang.org/x/sys, and five small modules (`licenses/agent-deps/modules.json`) | BSD-3-Clause, MIT; SQLite public domain | Compiled into restow-agent (pure Go, no cgo): SQLite backups and restores |
| [restic](https://github.com/restic/restic) 0.19.1 | BSD-2-Clause; the Go modules compiled into it (79 or 80 per target, 82 in all) are Apache-2.0, MIT, BSD-3-Clause, BSD-2-Clause and, for `github.com/hashicorp/golang-lru/v2`, MPL-2.0 (used unmodified) | External binary shipped next to the agent and executed with `RESTIC_*` environment variables |
| [rest-server](https://github.com/restic/rest-server) 0.14.0 | BSD-2-Clause | Integration tests only, not shipped |
| Go toolchain (`golang` image) | BSD-3-Clause | Build and tests only |
| [ShellCheck](https://www.shellcheck.net) | GPL-3.0 | Linting only, run from its Docker image, not part of any build output |

The modules compiled into the agent are listed in `THIRD_PARTY_NOTICES.md` (section "Go modules
compiled into restow-agent"), checked against the built binaries by
`scripts/restic-licenses.mjs check --agent` in CI. restic and every Go module compiled into it are
listed in the same file (section
"Go modules compiled into the restic binary"; the license and NOTICE files, taken from each
module at the version in the binary, are in `licenses/restic-deps/`, checked against the pinned
binaries by `scripts/restic-licenses.mjs check` in CI). Their texts ship in the Restow image and on
every machine: each release target carries `THIRD_PARTY_NOTICES.txt` (built by `build.sh` from
`agent/THIRD_PARTY_NOTICES.txt`: the agent's own license with the copyright line of `NOTICE`,
Go's, restic's and those of the modules in restic), listed in the signed `SHA256SUMS`, installed
readable for all at `/opt/restow-agent/THIRD_PARTY_NOTICES.txt` or
`/Library/Application Support/Restow/THIRD_PARTY_NOTICES.txt`, replaced by every self-update and
removed by the uninstall. The GitHub release attaches it as
`restow-agent-THIRD_PARTY_NOTICES.txt`.

## License

The agent is part of the Restow core and is licensed under the Apache License,
Version 2.0 (SPDX: `Apache-2.0`); the license text is `LICENSE` and the
attributions are `NOTICE`, both in the repository root. It has no third-party
Go modules, which CI checks on every change (`scripts/ci/check-go-deps.mjs`).
restic, which the agent drives, keeps its own license, and so do the modules compiled
into it (see Dependencies); `THIRD_PARTY_NOTICES.txt` next to the installed binaries
carries all of them.

## Known limits

- **No mTLS yet.** v1 authenticates each agent with a per-agent secret over HTTPS. A
  stolen secret (root on the endpoint) allows writing new backups to that endpoint's
  repository and reading it; it does not allow deleting anything.
- **No ZFS or APFS snapshots yet.** LVM and btrfs snapshots on Linux need `fsSnapshot: auto`;
  file systems without a snapshot method (partitions, md, FAT, ZFS) and macOS are read live.
  Consistency there comes from the optional pre/post hooks (database dumps, `fsfreeze`, and so
  on). Files that change while they are read can end up inconsistent in the snapshot.
- **Windows shadow copies are file consistent, not application consistent.** Open
  databases (SQL Server, Exchange) are crash consistent and their logs are not truncated;
  for SQL Server use the native backup. restic makes the shadow copy of each volume on its
  own, at its own time: a database with its data on one volume and its log on another is
  not of one moment in a file backup (CI job `windows-multivolume`). The run warns
  (`app_files_not_app_backup`) on a machine with SQL Server, Exchange, Active Directory or
  Hyper-V.
- **Native SQL Server backup is a preview (W2a).** Only COPY_ONLY fulls: no log chain, no
  point-in-time restore, no restore over the existing database, no automatic restore of
  `master`, no failover cluster instances (`sql_fci_unsupported`), strict encryption (TDS
  8.0) and Constrained Language Mode are detected, not worked around
  (`sql_strict_encryption`, `sql_powershell_constrained`). A long check delays the next
  scheduled backup (one job at a time). TDE certificates are not backed up. Files listed under
  `HKLM\SYSTEM\CurrentControlSet\Control\BackupRestore\FilesNotToSnapshot` (by default
  Outlook OST files) are missing from the snapshot.
- **File-based backups; bare metal for Linux only, as a preview.** No disk images. A whole
  Linux machine (amd64) can be restored from the recovery ISO onto new disks; macOS and
  Windows machines are reinstalled and their files restored. The bare-metal restore keeps
  the storage stack as it was (no change of RAID level, file system or BIOS to UEFI); a
  machine backed up in BIOS mode needs replacement hardware with CSM. TPM2, FIDO2 and
  Clevis bindings of LUKS volumes are set up again after the start; LVM VG and LV UUIDs
  and btrfs subvolume IDs are new; file attributes (`chattr`) other than `+C` are not
  restored; LUKS on an LV is backed up live; LVs without a file system (`raw`) are not
  backed up; the initramfs of older kernels stays unchanged when `/boot` is short of
  space; a Secure Boot chain the new firmware has revoked needs Secure Boot off or an
  update after the start. Distributions that are not tested are restored with a warning
  in the plan.
- **Windows is a preview in 0.5.0.** Backups with shadow copies, restores and the service
  work as described in docs/WINDOWS-AGENT.md, but are tested on real machines only by the
  maintainer's checklist there. No Windows on ARM (installer and server refuse it). No
  Authenticode for `restow-agent.exe`, `restic.exe` or `windows.ps1`: Defender may flag a new
  build until Microsoft has cleared it (the maintainer submits every prerelease), ASR rules
  may block it, and Smart App Control (fresh Windows 11) blocks the agent, which the
  installer detects. In evaluation mode (the start of a fresh Windows 11) Smart App Control
  blocks nothing yet, but Windows may switch it on later and then block the agent and its
  updates without the agent being able to report it (the machine only shows as offline); the
  installer warns about this and says how to switch it off (for good: only a reset of Windows
  switches it on again). No alternate data streams (so no Mark of the Web after a restore), no
  EFS files of other users (read errors), online-only cloud files are left out, junctions
  inside a backed-up folder are backed up as links (a junction configured as a path is
  followed), no system state or registry, no bare-metal restore: restoring a Windows machine
  means reinstalling Windows, then restoring the files. Further data drives
  (`D:\`) are not reported as data folders yet. Hooks under
  Windows: only `.ps1` and `.exe` in the `scripts` policy, no grace period on a timeout. The
  proxy is a fixed URL without credentials (no WPAD/PAC, no NTLM or Kerberos). After an
  uninstall through the agent itself, `restow-agent.exe` stays, renamed to
  `restow-agent.exe.old-<hex>`, until the next restart (the installer's `-Uninstall` removes
  everything); installing again before that restart is safe. The restore target defaults to
  `C:\Restow-Restore-<time>`, not into a backed-up folder as on Unix. Tests that use `/bin/sh`
  stand-ins carry `//go:build unix`; new Linux-only code needs `//go:build linux`, new
  macOS-only code `//go:build darwin`, or `GOOS=windows go vet` fails.
- **Power detection is best effort.** Linux reads `/sys/class/power_supply`; macOS reads
  `pmset -g batt` (a UPS counts as battery). When the state cannot be determined the agent
  assumes AC power so that a detection failure never blocks backups, and logs that once a
  day. The check happens before a scheduled start; a running backup is not interrupted.
  Systems without battery information count as AC.
- **Private CAs** must be in the operating system's trust store (or `SSL_CERT_FILE` on
  Linux); the agent has no setting of its own. The machine's clock must be correct.
- **Linux without systemd** is not supported by the installer and `service` commands; you
  can still run `restow-agent run` under another supervisor.
- **The first installation trusts the instance's install script** (see the security
  model); signatures protect the self-update and the binaries.
- **Signature tools on old systems.** RHEL, Rocky and Alma Linux 8 and Amazon Linux 2 have
  neither OpenSSH 8.1+ nor OpenSSL 3: the installer needs the manual pin there.
- **Hooks with the `any` policy** run any command the endpoint's settings in Restow name,
  as root; prefer `scripts`.
- **No second run at the same time.** A machine runs one backup, restore or restore test
  at a time; tasks queue.
- The Linux binaries are static and run on any distribution; the macOS binaries declare
  macOS 13 as the minimum (restic itself declares 12).

## Protocol notes for the server implementation

The agent implements the shared endpoint specification. Where the specification left room
the agent does this, and the server should expect it:

- Request bodies are JSON; identifiers (`endpointId`, `taskId`, `runId`, `configVersion`)
  are accepted as JSON strings or numbers and echoed in the form they arrived.
- `nextRunAt` in the heartbeat is an RFC 3339 time or `null` (for `on_connect` and when
  unknown). `configVersion` is `0` until the first configuration was fetched.
- `waiting` in the heartbeat (agent 0.4.0) says what a due backup waits for:
  `backup_window`, `update_pause`, `ac_power`, `catch_up_next_window` or
  `catch_up_skipped` (a missed backup the policy does not catch up; the next regular slot
  is `nextRunAt`); `""` when nothing waits. An agent of an earlier release leaves the
  field out, which the server keeps as "unknown". The same reason is in `restow-agent
  status` ("Waiting").
- `finish.errors` is always an array. `sample[].path` is the path as stored in the
  snapshot (an absolute path on Linux and macOS); send it back unchanged in
  `verify_sample.files[].path`. Finishing an already finished run (HTTP 409) counts as
  success for the agent.
- Runs of kind `verify_sample` report `failed` when any file is missing or differs, with
  one error per file (`code`: `hash_mismatch`, `missing`, `not_regular`, `read_error`).
- `update_config` and `uninstall` tasks have no run (the specification has no run kind
  for them). The agent fetches the configuration on `update_config`; after `uninstall` it
  removes itself and sends nothing further.
- `GET /agent/v1/update` is called without parameters; the answer may carry a relative
  `url`, which must resolve to the instance's own host. The agent installs only what
  `/install/agent/<version>/SHA256SUMS` and its signature `SHA256SUMS.sig` cover.
- The agent sends `hooks` (`off`, `scripts` or `any`, the machine's hook policy) with the
  enrollment and `hooks` plus `hookScripts` (the script names in
  `/etc/restow-agent/hooks.d`, scripts policy) with every heartbeat. The server treats an
  agent that reports no policy (a pre-release build) like `off` and refuses hooks for it.
- A task id that was already handled is ignored (the last 100 ids are remembered).
- The enrollment answer may carry `rebound: true` (server 0.5.0, a reconnect token): the
  instance issued a new agent secret for an existing endpoint. The agent stores the
  answer like an enrollment and says that the machine was reconnected.
- The recovery API (`/agent/v1/recovery/sessions`, `internal/recovery`): the exchange
  carries `codeProof` (hex SHA-256 of `"restow-recovery-code:" + canonical origin + ":" +
  code`) and `sessionSecretSha256`; the session secret (64 lower-case hex characters) only
  travels in the Basic header `sessionId:sessionSecret`. The client sends
  `Cache-Control: no-store`, retries only 429 and 503 answers with `Retry-After`, refuses
  credentials whose repository is not `rest:<origin>/agent/recovery/restic/<sessionId>/`
  and refuses an exchange answer whose `matchCode` differs from its own.
