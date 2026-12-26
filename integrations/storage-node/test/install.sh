#!/bin/sh
# Installs the storage node from its installer ISO in QEMU under Secure Boot (OVMF with
# Microsoft's keys), as an owner does on a machine (docs/STORAGE-NODE.md 9.1):
#
#   A. the Restow key is enrolled already: the ISO starts (shim, GRUB and kernel as Debian
#      signs them), the installer writes the appliance onto the empty system disk after the
#      fingerprint and ERASE, restarts, and the node starts from the disk up to its console;
#   B. the key is not enrolled: after the installation shim starts MokManager to enrol it.
#
#   sh integrations/storage-node/test/install.sh <iso> <cert.pem> <workdir>
#
# <cert.pem> is the certificate the ISO's appliance is signed with (a throwaway key in CI).
# Needs qemu-system-x86_64, OVMF (OVMF_CODE_4M.secboot.fd, OVMF_VARS_4M.ms.fd), openssl,
# python3, ImageMagick (convert) and virt-fw-vars.
set -eu

iso=$1 cert=$2 work=$3
HERE=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$work"
work=$(cd "$work" && pwd -P)
code=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd
vars=/usr/share/OVMF/OVMF_VARS_4M.ms.fd
accel=tcg
[ -w /dev/kvm ] && accel=kvm
pid=''
stop() { [ -z "$pid" ] || kill "$pid" 2>/dev/null || true; pid=''; sleep 2; }
trap stop EXIT
fail() {
  echo "FAIL: $*"
  [ ! -f "$work/screen.ppm" ] || convert "$work/screen.ppm" "$work/screen-failed.png" 2>/dev/null || true
  stop
  exit 1
}
fingerprint=$(openssl x509 -in "$cert" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g' | cut -c1-4)

# vm <name> <vars> <with iso: yes|no>
vm() {
  set -- "$1" "$2" "$3"
  name=$1
  rm -f "$work/mon.sock"
  if [ "$3" = yes ]; then
    cdrom="-drive if=none,id=cd,format=raw,media=cdrom,readonly=on,file=$iso -device ide-cd,drive=cd,bootindex=0"
  else
    cdrom=''
  fi
  # shellcheck disable=SC2086 # cdrom: empty or the CD's options
  qemu-system-x86_64 -machine q35,smm=on -global driver=cfi.pflash01,property=secure,value=on \
    -m 2048 -smp 2 -accel "$accel" -nographic -no-reboot \
    -drive "if=pflash,format=raw,unit=0,readonly=on,file=$code" -drive "if=pflash,format=raw,unit=1,file=$2" \
    -drive "if=none,id=sys,format=raw,file=$work/sys.img" -device virtio-blk-pci,drive=sys,serial=SYS0001,bootindex=1 \
    -drive "if=none,id=d1,format=raw,file=$work/d1.img" -device virtio-blk-pci,drive=d1,serial=DATA0001 \
    $cdrom -netdev user,id=n0 -device virtio-net-pci,netdev=n0 \
    -serial "file:$work/serial-$name.log" -monitor "unix:$work/mon.sock,server,nowait" -display none \
    >"$work/qemu-$name.out" 2>&1 &
  pid=$!
}
shot() { python3 "$HERE/vmkeys.py" "$work/mon.sock" "<shot:$work/screen.ppm>" >/dev/null 2>&1 || true; }
# text_up <seconds>: text at the top left of the screen (installer or console)
text_up() {
  i=0
  while [ "$i" -lt "$1" ]; do
    shot
    if [ -f "$work/screen.ppm" ] &&
      [ "$(convert "$work/screen.ppm" -crop 640x36+0+0 -colorspace Gray -format '%[fx:mean>0.01]' info: 2>/dev/null)" = 1 ]; then
      return 0
    fi
    sleep 10; i=$((i + 10))
  done
  return 1
}
# exited <seconds>: QEMU ended (the machine restarted; -no-reboot ends QEMU)
exited() {
  i=0
  while [ "$i" -lt "$1" ]; do
    kill -0 "$pid" 2>/dev/null || { pid=''; return 0; }
    sleep 5; i=$((i + 5))
  done
  return 1
}
keys() { python3 "$HERE/vmkeys.py" "$work/mon.sock" "$1"; }
fresh() {
  rm -f "$work/sys.img" "$work/d1.img" "$work/screen.ppm"
  truncate -s 32G "$work/sys.img"
  truncate -s 16G "$work/d1.img"
}

virt-fw-vars --input "$vars" --output "$work/vars-mok.fd" \
  --add-mok 605dab50-e046-4300-abb6-3dd810dd8b23 "$cert" >/dev/null 2>&1

# claim: NODE-011, NODE-012
echo "== A. key enrolled already ($accel)"
fresh
cp "$work/vars-mok.fd" "$work/vars-a.fd"
vm install-a "$work/vars-a.fd" yes
text_up 900 || fail "the installer did not show up"
echo "ok: the installer started from the ISO under Secure Boot"
sleep 3
# The fingerprint, the first disk (the system disk), ERASE; the last Enter waits in the terminal
# for the question after the writing ("press Enter to restart").
keys "$fingerprint<ret><wait:3>1<ret><wait:3>ERASE<ret><wait:2><ret>"
exited 1200 || fail "the installer did not restart the machine"
echo "ok: written, checked and restarted"
vm node-a "$work/vars-a.fd" no
text_up 900 || fail "the installed node did not start up to its console under Secure Boot"
if tr -d '\r' <"$work/serial-node-a.log" | grep -q 'Security Policy Violation\|Verification failed'; then
  fail "a refusal while starting the installed node"
fi
echo "ok: the installed node started from its disk under Secure Boot"
stop

echo "== B. key not enrolled"
fresh
cp "$vars" "$work/vars-b.fd"
vm install-b "$work/vars-b.fd" yes
text_up 900 || fail "the installer did not show up"
sleep 3
keys "$fingerprint<ret><wait:3>1<ret><wait:3>ERASE<ret><wait:2><ret>"
exited 1200 || fail "the installer did not restart the machine"
vm mok-b "$work/vars-b.fd" no
# MokManager draws a blue box in the middle of the screen some seconds into the start.
i=0 blue=0
while [ "$i" -lt 300 ]; do
  shot
  if [ -f "$work/screen.ppm" ]; then
    blue=$(convert "$work/screen.ppm" -format '%[fx:mean.b>0.1 && mean.b>5*mean.r]' info: 2>/dev/null || echo 0)
    [ "$blue" = 1 ] && break
  fi
  sleep 3; i=$((i + 3))
done
[ "$blue" = 1 ] || fail "MokManager did not come up to enrol the key"
echo "ok: MokManager asks to enrol the key after the installation"
stop
echo "all installation checks passed"
