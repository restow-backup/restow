# Restow storage node appliance

The build of the storage node appliance (docs/STORAGE-NODE.md, sections 7 and 8) and its
system files.

## The image and the installer

`build.sh --version <v> --out <dir> --cert <pem> [--sign-key <key>]` builds, in the pinned `debian:trixie` container of
`snapshot.env` and from the same snapshot of snapshot.debian.org:

- `restow-node_<v>_amd64.img`: a GPT disk image with the ESP (shim and systemd-boot as Debian
  signs them, the UKI) and slot A (the root as erofs, its dm-verity hashes); written to the
  system disk, the first start adds slot B (empty, for updates) and the state partition
  (`/var`) with systemd-repart (`rootfs/usr/lib/repart.d`);
- `restow-node_<v>_amd64.efi`: the unified kernel image (kernel, a dracut initrd with systemd
  and dm-verity, the command line with the root hash), not yet signed;
- `restow-node_<v>_amd64.roothash`;
- `restow-node-installer_<v>_amd64.iso`: the installer (`build-iso-inner.sh`, `installer/`), a
  live system from the same snapshot that starts through shim, GRUB and the kernel as Debian
  signs them, so it starts under Secure Boot without a key of Restow's. On its first terminal,
  `restow-node-install` shows the fingerprint of the Secure Boot certificate (`--cert`) and
  wants its first four characters typed, writes the image onto the system disk after ERASE,
  reads it back and compares its SHA-256, and asks shim to enrol the certificate at the next
  start with a one-time password it shows (MokManager). The certificate is also on the
  appliance's ESP (`EFI/restow/restow-node.cer`) for MokManager's "Enroll key from disk".

`--sign-key` signs the UKI with the key of `--cert` (test builds with a throwaway key);
`--uki-signature` attaches a release's detached signature instead and stops when it does not
verify against `--cert`. The three programs are built in the pinned Go container of
`snapshot.env`, so the CI and a rebuild on another host build the same files.

`secureboot.crt` (not committed yet) is the release's Secure Boot certificate; with it, a
release builds the installer (agent/README.md, "The storage node's Secure Boot key").

The partitions of the image are in `image-repart.d`, the packages in `packages.list`; the programs `restow-store` and `restow-node-console` are
built from `agent/` with the version. `build-inner.sh` is the part that runs in the container.

`test/boot.sh` starts the image in QEMU with OVMF and walks it through the console: password,
the pool from two disks, the emergency access as a code and as a file on a USB stick, a restart through shim, systemd-boot and the UKI, a restart with one
disk missing. `test/secureboot.sh` starts it under Secure Boot with Microsoft's keys: the UKI
signed with a throwaway key enrolled as MOK starts, the unsigned one is refused.
`test/install.sh` installs from the ISO under Secure Boot: with the key enrolled, the node then
starts from its disk; without, MokManager comes up to enrol it. `test/update.sh` updates a node
in QEMU from a mirror on the host to a second build, with checksums signed by a throwaway release
key the CI build carries instead of the real one; then a broken third version fails three times
and the node falls back to the second. The CI job `storage-node-image` runs all of them.

## Updates

The node fetches its updates itself (docs/STORAGE-NODE.md 9; `agent/internal/appliance/nodeupdate`,
run as `restow-node-console update ...`):

- `restow-node-update.timer` looks an hour after the start and then daily at a random time:
  the release page's `agent-SHA256SUMS`, checked against the release key compiled into the
  programs, names the parts of the newest version (root, verity hash tree, root hash, signed
  UKI). A newer one is written into the slot that is not running, read back, and its partitions
  get the root hash's UUIDs and the label `restow-node_<v>`; its UKI goes onto the ESP as
  `restow-node_<v>+3.efi`.
- `restow-node-restart.timer` restarts into it in the restart window (03:30 by default; the
  console sets another time or off).
- `restow-node-bless.timer`, three minutes after every start: a version on trial is marked good
  (renamed to `restow-node_<v>.efi`) once systemd reports a clean start, otherwise the node
  restarts. After three tries systemd-boot starts the version that ran before; that one records
  the fallback and does not try the version again.
- The console's "Updates" menu shows the state, looks now, restarts now, sets the restart window
  and a mirror of the release page for nodes without internet (checked the same way).

## The system files

The files under `rootfs/` that the build copies into the image as they are:

| File | What it does |
|---|---|
| `usr/lib/systemd/system/restow-store.service` | The service, as the user `restow-store` without root, capabilities or devices, writing only into `/srv/restow/data`, under the AppArmor profile `restow-store` |
| `usr/lib/systemd/system/restow-node-maintain.service` | The care of the disks (`restow-store maintain`: scrub, SMART, snapshots) with root but no network; it publishes the pool status to `/run/restow-node/pool.json` |
| `usr/lib/systemd/system/restow-node-console.service` | The console on tty1 instead of a login (`restow-node-console`), started again whenever it ends |
| `usr/lib/systemd/system/restow-node-firewall.service` | The nftables rules from the settings (`restow-node-console firewall`), before the network |
| `usr/lib/systemd/system/restow-node-network.service` | Copies the network set at the console to `/run/systemd/network`; without one, DHCP |
| `usr/lib/systemd/system/restow-node-lockdown.service` | `kernel.modules_disabled=1` once disks, network and clock are up |
| `etc/fstab` | The state partition at `/var` |
| `usr/lib/systemd/system/restow-node-pool.service` | Mounts the data pool at `/srv/restow`: waits up to 90 seconds for every disk, then mounts `degraded` with the ones present, so a broken disk does not stop the node (udev holds a btrfs pool with a missing disk back, so a line in fstab would never mount it) |
| `usr/lib/modules-load.d/restow-node.conf` | btrfs, nftables and keyboard modules, loaded before the module lockdown |
| `etc/systemd/system/*` | Masks: no getty, no serial or container login, no rescue, emergency or debug shell, no Ctrl+Alt+Del, no SSH |
| `usr/lib/sysctl.d/90-restow-node.conf` | Kernel settings of section 8 |
| `usr/lib/modprobe.d/restow-node.conf` | No FireWire, Thunderbolt or Bluetooth; USB storage only for the emergency access file the console writes on request |
| `etc/apparmor.d/*` | Profiles of the service and of the care |

`test/unit.sh` checks them without building anything: systemd verifies the units and scores the
sandbox of the service (exposure at most 1.5) and of the care (at most 4.0), the masks and kernel
settings are there, and AppArmor parses the profiles. The firewall rules are made by
`restow-node-console` and checked with `nft -c` in its Go test. Both run in the CI job
`storage-node-hardening`.

The console itself is root: it sets up disks, network and the reset, and mounts the pool, which
a sandbox with its own mount namespace would hide from the rest of the system. It has no shell
and starts no program the user names.
