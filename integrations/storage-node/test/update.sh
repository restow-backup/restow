#!/bin/sh
# Updates the appliance in QEMU the way a node does it on its own (docs/STORAGE-NODE.md 9),
# from a mirror on the host with checksums signed by a test release key the programs of this
# build carry:
#
#   1. the installed version <v1> starts through shim, systemd-boot and its UKI and is marked
#      good after a clean start;
#   2. at the console: the mirror as update source, "look now": <v2> is written into the other
#      slot; "restart now": <v2> starts and is marked good;
#   3. a broken <v3> (its verity hash tree damaged) is written the same way; it cannot start,
#      every try restarts, and after the third systemd-boot starts <v2> again, which records
#      that <v3> fell back and does not try it again.
#
#   sh integrations/storage-node/test/update.sh <v1 out> <v1> <v2 out> <v2> <signing key> <work>
#
# <v1 out> holds the image of <v1> (build.sh), <v2 out> the update parts of <v2>
# (build.sh --no-iso); <signing key> is the OpenSSH Ed25519 key whose public half replaced
# agent/release-signing.pub for both builds. Without Secure Boot (test/secureboot.sh and
# test/install.sh cover the signed chain). Needs qemu-system-x86_64, OVMF, ssh-keygen, nc and
# python3; uses KVM when /dev/kvm is there.
set -eu

v1dir=$1 v1=$2 v2dir=$3 v2=$4 key=$5 work=$6
HERE=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$work"
work=$(cd "$work" && pwd -P)
v3="$v2.3"
code=/usr/share/OVMF/OVMF_CODE_4M.fd
[ -f "$code" ] || { echo "OVMF is missing ($code)"; exit 1; }
accel=tcg
[ -w /dev/kvm ] && accel=kvm
mport=$((20000 + $$ % 20000))

fail() {
  echo "FAIL: $*"
  if python3 "$HERE/vmkeys.py" "$work/mon.sock" "<shot:$work/screen.ppm>" 2>/dev/null; then
    convert "$work/screen.ppm" "$work/screen-failed.png" 2>/dev/null || true
  fi
  echo "== serial"; tail -60 "$work/serial.log" 2>/dev/null || true
  stop
  exit 1
}
pass() { echo "ok: $*"; }

# The mirror: the release page's layout, served on the host.
mirror=$work/mirror/o/r
rm -rf "$work/mirror"
mkdir -p "$mirror/releases/latest/download"
# publish <version> <dir with the parts, named for <version>>: the newest release
publish() {
  v=$1 dir=$2
  rel=$mirror/releases/download/v$v
  mkdir -p "$rel"
  sums=$mirror/releases/latest/download/agent-SHA256SUMS
  : >"$sums"
  for f in "restow-node-root_${v}_amd64.erofs" "restow-node-verity_${v}_amd64.img" \
    "restow-node_${v}_amd64.roothash" "restow-node_${v}_amd64.efi"; do
    cp "$dir/$f" "$rel/$f"
    echo "$(sha256sum "$rel/$f" | cut -c1-64)  node/$f" >>"$sums"
  done
  rm -f "$sums.sig"
  ssh-keygen -q -Y sign -f "$key" -n restow-agent-release "$sums"
}
publish "$v2" "$v2dir"
(cd "$work/mirror" && exec python3 -m http.server --bind 127.0.0.1 "$mport") >"$work/mirror.log" 2>&1 &
mirror_pid=$!

cp --sparse=always "$v1dir/restow-node_${v1}_amd64.img" "$work/sys.img"
truncate -s 8G "$work/sys.img"
cp /usr/share/OVMF/OVMF_VARS_4M.fd "$work/vars.fd"
rm -f "$work/mon.sock" "$work/serial.log"
# No -no-reboot: the machine restarts itself through systemd-boot, which counts the tries. A
# connection to 10.0.2.100:443 reaches the mirror (the node's firewall lets HTTPS's port out).
qemu-system-x86_64 -machine q35 -m 2048 -smp 2 -accel "$accel" -nographic \
  -drive "if=pflash,format=raw,readonly=on,file=$code" -drive "if=pflash,format=raw,file=$work/vars.fd" \
  -drive "if=none,id=sys,format=raw,file=$work/sys.img" -device virtio-blk-pci,drive=sys,serial=SYS0001 \
  -netdev "user,id=n0,guestfwd=tcp:10.0.2.100:443-cmd:nc 127.0.0.1 $mport" -device virtio-net-pci,netdev=n0 \
  -serial "file:$work/serial.log" -monitor "unix:$work/mon.sock,server,nowait" -display none \
  >"$work/qemu.out" 2>&1 &
echo $! >"$work/qemu.pid"
stop() {
  if [ -f "$work/qemu.pid" ]; then
    kill "$(cat "$work/qemu.pid")" 2>/dev/null || true
    rm -f "$work/qemu.pid"
  fi
  kill "$mirror_pid" 2>/dev/null || true
}
trap stop EXIT
plain() { tr -d '\r' <"$work/serial.log" 2>/dev/null | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g'; }
# wait_serial <pattern> <seconds> [<count>]: the pattern appears <count> times (default 1)
wait_serial() {
  i=0 want=${3:-1}
  while [ "$i" -lt "$2" ]; do
    if [ "$(plain | grep -c "$1" || true)" -ge "$want" ]; then return 0; fi
    sleep 5; i=$((i + 5))
  done
  return 1
}
keys() { python3 "$HERE/vmkeys.py" "$work/mon.sock" "$1"; }
pw=correct-horse-battery

echo "== 1. $v1 starts and is marked good ($accel)"
wait_serial "version $v1 started cleanly and is marked good" 900 || fail "$v1 was not marked good"
pass "$v1 started and is marked good"

# claim: NODE-013
echo "== 2. update to $v2 from the mirror"
keys "$pw<ret><wait:2>$pw<ret><wait:5>u<ret><wait:3>s<ret><wait:2>http://10.0.2.100:443/o/r<ret><wait:3>u<ret><wait:3>c<ret>"
wait_serial "version $v2 is written to" 900 || fail "$v2 was not written"
pass "$v2 written into the other slot"
keys "<wait:5>u<ret><wait:3>r<ret><wait:2>RESTART<ret>"
wait_serial "version $v2 started cleanly and is marked good" 900 || fail "$v2 was not marked good"
pass "$v2 started from the other slot and is marked good"

# claim: NODE-014
echo "== 3. a broken $v3 falls back to $v2"
broken=$work/broken
rm -rf "$broken" && mkdir -p "$broken"
# The installed version's parts under a newer name, with the verity superblock damaged: the
# initrd cannot open the root, every try restarts.
cp "$v1dir/restow-node-root_${v1}_amd64.erofs" "$broken/restow-node-root_${v3}_amd64.erofs"
cp "$v1dir/restow-node-verity_${v1}_amd64.img" "$broken/restow-node-verity_${v3}_amd64.img"
printf 'XXXXXXXX' | dd of="$broken/restow-node-verity_${v3}_amd64.img" bs=1 seek=0 conv=notrunc 2>/dev/null
cp "$v1dir/restow-node_${v1}_amd64.roothash" "$broken/restow-node_${v3}_amd64.roothash"
cp "$v1dir/restow-node_${v1}_amd64.efi" "$broken/restow-node_${v3}_amd64.efi"
publish "$v3" "$broken"
keys "$pw<ret><wait:5>u<ret><wait:3>c<ret>"
wait_serial "version $v3 is written to" 900 || fail "$v3 was not written"
keys "<wait:5>u<ret><wait:3>r<ret><wait:2>RESTART<ret>"
wait_serial "version $v3 did not start cleanly 3 times; the node runs $v2 again" 1800 ||
  fail "no fallback from $v3 to $v2"
pass "$v3 failed three times and the node runs $v2 again"
keys "$pw<ret><wait:5>u<ret><wait:3>c<ret>"
wait_serial "version $v3 did not start here before; it is not tried again" 600 ||
  fail "$v3 was tried again"
pass "$v3 is not tried again"
stop
echo "all update checks passed"
