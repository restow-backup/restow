#!/bin/sh
# Starts the appliance image in QEMU (UEFI, OVMF) and walks it through what an owner does:
#
#   1. first start: the console asks for a password; the pool is made from two disks at the
#      console; the service answers on 8443 with its own certificate;
#   2. a restart through shim, systemd-boot and the UKI: the root is verified, the pool is
#      mounted at start and the service runs;
#   3. a restart with one data disk missing: the pool is mounted degraded after the wait, the
#      node says so on its console, and the service runs.
#
#   sh integrations/storage-node/test/boot.sh <image> <uki> <workdir>
#
# Steps 1 and 3 start the UKI directly (-kernel) with the boot status on the serial console, to
# see when the console is up; without Secure Boot the UKI takes that command line. Needs
# qemu-system-x86_64, OVMF, openssl and python3; uses KVM when /dev/kvm is there.
set -eu

image=$1 uki=$2 work=$3
HERE=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$work"
work=$(cd "$work" && pwd -P)
roothash=$(cat "${image%.img}.roothash")
code=/usr/share/OVMF/OVMF_CODE_4M.fd
[ -f "$code" ] || { echo "OVMF is missing ($code)"; exit 1; }
accel=tcg
[ -w /dev/kvm ] && accel=kvm
port=$((20000 + $$ % 20000))
fail() {
  echo "FAIL: $*"
  # What the console shows on its screen, kept as a picture (the CI uploads the work folder's
  # logs and pictures).
  if python3 "$HERE/vmkeys.py" "$work/mon.sock" "<shot:$work/screen.ppm>" 2>/dev/null; then
    convert "$work/screen.ppm" "$work/screen-failed.png" 2>/dev/null || true
  fi
  # And the console's status (the service's state and its last log lines): the password first
  # (at the menu it is only a wrong choice), then item 1.
  if python3 "$HERE/vmkeys.py" "$work/mon.sock" "correct-horse-battery<ret><wait:3>1<ret><wait:5><shot:$work/status.ppm>" 2>/dev/null; then
    convert "$work/status.ppm" "$work/screen-status.png" 2>/dev/null || true
  fi
  for log in "$work"/serial-*.log; do echo "== $log"; tail -40 "$log"; done
  stop
  exit 1
}
pass() { echo "ok: $*"; }

cp --sparse=always "$image" "$work/sys.img"
truncate -s 8G "$work/sys.img"
rm -f "$work/d1.img" "$work/d2.img"
truncate -s 16G "$work/d1.img" "$work/d2.img"
cp /usr/share/OVMF/OVMF_VARS_4M.fd "$work/vars.fd"

# start <name> <direct|chain> <disks> [stick]
start() {
  name=$1 how=$2 disks=$3 stick=${4:-}
  set -- -machine q35 -m 2048 -smp 2 -accel "$accel" -nographic -no-reboot \
    -drive "if=pflash,format=raw,readonly=on,file=$code" -drive "if=pflash,format=raw,file=$work/vars.fd" \
    -drive "if=none,id=sys,format=raw,file=$work/sys.img" -device virtio-blk-pci,drive=sys,serial=SYS0001 \
    -netdev "user,id=n0,hostfwd=tcp:127.0.0.1:$port-:8443" -device virtio-net-pci,netdev=n0 \
    -serial "file:$work/serial-$name.log" -monitor "unix:$work/mon.sock,server,nowait" -display none
  for n in $(seq 1 "$disks"); do
    set -- "$@" -drive "if=none,id=d$n,format=raw,file=$work/d$n.img" -device "virtio-blk-pci,drive=d$n,serial=DATA000$n"
  done
  if [ -n "$stick" ]; then
    set -- "$@" -device qemu-xhci,id=xhci -drive "if=none,id=stick,format=raw,file=$work/stick.img" \
      -device usb-storage,bus=xhci.0,drive=stick,removable=on
  fi
  if [ "$how" = direct ]; then
    set -- "$@" -kernel "$uki" -append "roothash=$roothash root=/dev/mapper/root rootfstype=erofs ro systemd.gpt_auto=0 console=ttyS0,115200 systemd.show_status=1"
  fi
  rm -f "$work/mon.sock"
  qemu-system-x86_64 "$@" >"$work/qemu-$name.out" 2>&1 &
  echo $! >"$work/qemu.pid"
}
stop() {
  [ -f "$work/qemu.pid" ] || return 0
  kill "$(cat "$work/qemu.pid")" 2>/dev/null || true
  sleep 2
  rm -f "$work/qemu.pid"
}
trap stop EXIT
# plain <name>: the serial log without carriage returns and colours
plain() {
  [ -f "$work/serial-$1.log" ] || return 0
  tr -d '\r' <"$work/serial-$1.log" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g'
}
# wait_serial <name> <pattern> <seconds>
wait_serial() {
  i=0
  while [ "$i" -lt "$3" ]; do
    if plain "$1" | grep -q "$2"; then return 0; fi
    sleep 5; i=$((i + 5))
  done
  return 1
}
# wait_service <seconds>: the node's certificate on the forwarded port
wait_service() {
  i=0
  while [ "$i" -lt "$1" ]; do
    if echo | timeout 10 openssl s_client -connect "127.0.0.1:$port" 2>/dev/null | grep -q 'CN *= *restow-store'; then return 0; fi
    sleep 5; i=$((i + 5))
  done
  return 1
}
keys() { python3 "$HERE/vmkeys.py" "$work/mon.sock" "$1"; }

# A USB stick with FAT, without partitions, for the emergency access file.
rm -f "$work/stick.img"
truncate -s 64M "$work/stick.img"
mformat -i "$work/stick.img" -F -v STICK ::

echo "== 1. first start ($accel)"
start first direct 2 stick
wait_serial first 'Started restow-node-console.service' 900 || fail "the console did not start"
pass "the console started"
if plain first | grep -q 'Started restow-store.service'; then
  fail "the service started without a pool"
fi
sleep 5
keys "correct-horse-battery<ret><wait:2>correct-horse-battery<ret><wait:10>4<ret><wait:10>1 2<ret><wait:5>ERASE<ret>"
wait_service 600 || fail "no service on 8443 after the pool was made"
pass "pool made at the console, the service answers with its certificate"
# claim: NODE-019
keys "<wait:5>6<ret><wait:3>NEW<ret><wait:5>USB<ret><wait:3>https://10.0.2.15:8443<ret><wait:20>"
stop
access=$(mdir -b -i "$work/stick.img" :: 2>/dev/null | grep 'restow-node-access-.*\.json' | head -n 1 || true)
[ -n "$access" ] || fail "no access file on the USB stick"
mtype -i "$work/stick.img" "$access" | grep -q '"kind": "restow-node-access"' || fail "the file on the stick is no access"
pass "the console showed a code and wrote the access file onto the USB stick"

echo "== 2. restart through shim, systemd-boot and the UKI"
start chain chain 2
wait_service 900 || fail "no service after a restart through the boot chain"
pass "verified root, pool mounted at start, service running"
if plain chain | grep -q 'FAILED'; then
  fail "a unit failed"
fi
pass "no unit failed"
stop

# claim: NODE-017
echo "== 3. restart with one data disk missing"
start degraded direct 1
wait_serial degraded 'restow-node: the data pool is mounted degraded' 900 || fail "no degraded mount"
pass "the pool was mounted degraded and the node says so"
wait_service 300 || fail "no service with a disk missing"
pass "the service runs with a disk missing"
stop
echo "all boot checks passed"
