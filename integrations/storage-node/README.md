# Restow storage node appliance: hardening files

The system files of the storage node appliance (docs/STORAGE-NODE.md, section 8) that the ISO
build (still to come) copies into the image as they are:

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
| `usr/lib/modprobe.d/restow-node.conf` | No FireWire, Thunderbolt, USB storage or Bluetooth |
| `etc/apparmor.d/*` | Profiles of the service and of the care |

`test/unit.sh` checks them without building anything: systemd verifies the units and scores the
sandbox of the service (exposure at most 1.5) and of the care (at most 4.0), the masks and kernel
settings are there, and AppArmor parses the profiles. The firewall rules are made by
`restow-node-console` and checked with `nft -c` in its Go test. Both run in the CI job
`storage-node-hardening`.

The console itself is root: it sets up disks, network and the reset, and mounts the pool, which
a sandbox with its own mount namespace would hide from the rest of the system. It has no shell
and starts no program the user names.
