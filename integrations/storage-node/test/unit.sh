#!/bin/sh
# Checks the hardening files of the storage node appliance (docs/STORAGE-NODE.md 8) without
# building it: systemd accepts the units, the service's sandbox stays tight, the ways around the
# console are masked, the kernel settings are there and AppArmor takes the profiles.
#
#   sh integrations/storage-node/test/unit.sh
#
# Needs systemd-analyze (systemd 250 or later) and apparmor_parser.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd -P)
ROOTFS=$HERE/rootfs
UNITS=$ROOTFS/usr/lib/systemd/system
failed=0
fail() { echo "FAIL: $*"; failed=1; }
ok() { echo "ok: $*"; }

# 1. systemd accepts every unit; the node's own programs are not installed here.
out=$(systemd-analyze verify --man=no "$UNITS"/* 2>&1 |
  grep -v 'Command /usr/lib/restow-node/[a-z-]* is not executable' || true)
if [ -n "$out" ]; then fail "systemd-analyze verify:"; echo "$out"; else ok "units verify"; fi

# 2. The sandbox of the service and of the care of the disks (exposure, lower is tighter).
for spec in restow-store.service:1.5 restow-node-maintain.service:4.0 restow-node-update.service:5.0 \
  restow-node-bless.service:4.0 restow-node-restart.service:4.5; do
  unit=${spec%%:*} limit=${spec#*:}
  level=$(systemd-analyze security --offline=yes "$UNITS/$unit" 2>/dev/null |
    sed -n 's/.*Overall exposure level for [^:]*: \([0-9.]*\).*/\1/p')
  if [ -z "$level" ]; then
    fail "$unit: no exposure level"
  elif awk -v l="$level" -v m="$limit" 'BEGIN { exit !(l > m) }'; then
    fail "$unit: exposure $level above $limit"
  else
    ok "$unit: exposure $level (at most $limit)"
  fi
done

# 3. The service runs without root and writes only into the data area.
store=$UNITS/restow-store.service
for line in 'User=restow-store' 'NoNewPrivileges=yes' 'CapabilityBoundingSet=' 'ProtectSystem=strict' \
  'ReadWritePaths=/srv/restow/data' 'AppArmorProfile=restow-store' 'PrivateDevices=yes'; do
  grep -qx "$line" "$store" || fail "restow-store.service lacks $line"
done
[ "$(grep -c '^ReadWritePaths=' "$store")" = 1 ] || fail "restow-store.service has more than one ReadWritePaths"
grep -qx 'PrivateNetwork=yes' "$UNITS/restow-node-maintain.service" || fail "the care of the disks has network"
# Of the updater's units only the one that fetches has network; the restart has no devices.
for unit in restow-node-bless.service restow-node-restart.service; do
  grep -qx 'PrivateNetwork=yes' "$UNITS/$unit" || fail "$unit has network"
done
grep -qx 'PrivateDevices=yes' "$UNITS/restow-node-restart.service" || fail "the restart sees the devices"
ok "service and care lines"

# claim: NODE-010
# 4. No way around the console: logins, rescue and debug shells are masked.
for unit in getty@.service serial-getty@.service autovt@.service console-getty.service \
  container-getty@.service rescue.service rescue.target emergency.service emergency.target \
  debug-shell.service ctrl-alt-del.target ssh.service sshd.service; do
  link=$ROOTFS/etc/systemd/system/$unit
  if [ ! -L "$link" ] || [ "$(readlink "$link")" != /dev/null ]; then fail "$unit is not masked"; fi
done
ok "masked units"

# 5. The kernel settings of the design.
sysctl=$ROOTFS/usr/lib/sysctl.d/90-restow-node.conf
for setting in 'kernel.kptr_restrict = 2' 'kernel.dmesg_restrict = 1' 'kernel.unprivileged_bpf_disabled = 1' \
  'kernel.yama.ptrace_scope = 3' 'kernel.kexec_load_disabled = 1' 'kernel.sysrq = 0'; do
  grep -qx "$setting" "$sysctl" || fail "sysctl lacks $setting"
done
grep -q 'kernel.modules_disabled=1' "$UNITS/restow-node-lockdown.service" || fail "no module lockdown"
ok "kernel settings"

# 6. AppArmor takes the profiles (parse only, nothing is loaded).
for profile in "$ROOTFS"/etc/apparmor.d/*; do
  if apparmor_parser -Q -K "$profile" >/dev/null 2>&1; then ok "AppArmor $(basename "$profile")"
  else fail "AppArmor rejects $(basename "$profile")"; apparmor_parser -Q -K "$profile" || true; fi
done

if [ "$failed" = 0 ]; then echo "all checks passed"; fi
exit "$failed"
