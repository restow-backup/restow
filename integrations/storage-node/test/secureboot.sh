#!/bin/sh
# Secure Boot with the appliance image (docs/STORAGE-NODE.md 8), in QEMU with OVMF and the
# Microsoft keys enrolled, as on a usual machine:
#
#   1. the UKI signed with a key that is enrolled as MOK starts, through shim (signed for
#      Microsoft's key) and systemd-boot (signed for Debian's), up to the console;
#   2. the same image with the UKI unsigned does not start: systemd-boot refuses it.
#
#   sh integrations/storage-node/test/secureboot.sh <image> <uki> <workdir>
#
# A throwaway RSA key stands in for the release's Secure Boot key; the MOK is written into the
# firmware variables with virt-fw-vars (virt-firmware) instead of through MokManager. Needs
# qemu-system-x86_64, OVMF (with OVMF_CODE_4M.secboot.fd and OVMF_VARS_4M.ms.fd), sbsigntool,
# osslsigncode, mtools, openssl, python3, ImageMagick (convert) and virt-fw-vars.
#
# The UKI's command line says "quiet" and cannot be changed under Secure Boot, so the kernel
# says nothing on the serial console; that the node is up shows on its screen instead: the
# console's text at the top left (a refused UKI leaves that corner dark, its error is in the
# middle).
set -eu

image=$1 uki=$2 work=$3
mkdir -p "$work"
work=$(cd "$work" && pwd -P)
code=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd
vars=/usr/share/OVMF/OVMF_VARS_4M.ms.fd
for f in "$code" "$vars"; do [ -f "$f" ] || { echo "missing $f"; exit 1; }; done
accel=tcg
[ -w /dev/kvm ] && accel=kvm
pid=''
stop() { [ -z "$pid" ] || kill "$pid" 2>/dev/null || true; pid=''; sleep 2; }
trap stop EXIT
fail() { echo "FAIL: $*"; stop; exit 1; }

openssl req -new -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -subj "/CN=Restow storage node test key/" \
  -keyout "$work/test.key" -out "$work/test.crt" 2>/dev/null
# The UKI may come signed already (a build with --sign-key): start from it without signatures.
cp "$uki" "$work/uki-unsigned.efi"
sbattach --remove "$work/uki-unsigned.efi" >/dev/null 2>&1 || true
# The release's way: osslsigncode signs (on the signing machine), the signature travels
# detached, and the build attaches it to the UKI it made.
osslsigncode sign -certs "$work/test.crt" -key "$work/test.key" -h sha256 \
  -in "$work/uki-unsigned.efi" -out "$work/uki-signed-here.efi" >/dev/null
osslsigncode extract-signature -in "$work/uki-signed-here.efi" -out "$work/uki.sig" >/dev/null
osslsigncode attach-signature -CAfile "$work/test.crt" -sigin "$work/uki.sig" \
  -in "$work/uki-unsigned.efi" -out "$work/uki-signed.efi" >/dev/null
cmp -s "$work/uki-signed-here.efi" "$work/uki-signed.efi" || fail "the attached signature gives another file"
virt-fw-vars --input "$vars" --output "$work/vars-mok.fd" \
  --add-mok 605dab50-e046-4300-abb6-3dd810dd8b23 "$work/test.crt" >/dev/null 2>&1
# The UKI on the ESP (the first partition, at 1 MiB) under the name it has in the image.
entry=$(mdir -b -i "$image@@1M" ::/EFI/Linux | sed 's|.*/||' | grep '\.efi$' | head -1)
[ -n "$entry" ] || fail "no UKI on the ESP"

# boot <name> <uki to put on the ESP>; leaves the screen in <name>.ppm after a while
boot() {
  cp --sparse=always "$image" "$work/$1.img"
  truncate -s 8G "$work/$1.img"
  mcopy -o -i "$work/$1.img@@1M" "$2" "::/EFI/Linux/$entry"
  cp "$work/vars-mok.fd" "$work/$1-vars.fd"
  rm -f "$work/$1.sock"
  qemu-system-x86_64 -machine q35,smm=on -global driver=cfi.pflash01,property=secure,value=on \
    -m 2048 -smp 2 -accel "$accel" -nographic -no-reboot \
    -drive "if=pflash,format=raw,unit=0,readonly=on,file=$code" -drive "if=pflash,format=raw,unit=1,file=$work/$1-vars.fd" \
    -drive "if=none,id=sys,format=raw,file=$work/$1.img" -device virtio-blk-pci,drive=sys \
    -netdev user,id=n0 -device virtio-net-pci,netdev=n0 \
    -serial "file:$work/serial-$1.log" -monitor "unix:$work/$1.sock,server,nowait" -display none \
    >"$work/qemu-$1.out" 2>&1 &
  pid=$!
}
# console_up <name> <seconds>: text at the top left of the screen
console_up() {
  i=0
  while [ "$i" -lt "$2" ]; do
    python3 - "$work/$1.sock" "$work/$1.ppm" <<'PY' >/dev/null 2>&1 || true
import socket, sys, time
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); time.sleep(0.3); s.recv(65536)
s.send(("screendump " + sys.argv[2] + "\n").encode()); time.sleep(1.5); s.close()
PY
    if [ -f "$work/$1.ppm" ]; then
      lit=$(convert "$work/$1.ppm" -crop 640x36+0+0 -colorspace Gray -format '%[fx:mean>0.01]' info: 2>/dev/null || echo 0)
      [ "$lit" = 1 ] && return 0
    fi
    sleep 10; i=$((i + 10))
  done
  return 1
}
plain() {
  [ -f "$work/serial-$1.log" ] || return 0
  tr -d '\r' <"$work/serial-$1.log" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g'
}
wait_for() {
  i=0
  while [ "$i" -lt "$3" ]; do
    if plain "$1" | grep -q "$2"; then return 0; fi
    sleep 5; i=$((i + 5))
  done
  return 1
}

echo "== 1. signed UKI, its key enrolled as MOK ($accel)"
boot signed "$work/uki-signed.efi"
console_up signed 600 || fail "the signed UKI did not start under Secure Boot"
if plain signed | grep -q 'Security Policy Violation\|Verification failed'; then fail "a refusal on the way"; fi
echo "ok: the node started under Secure Boot up to its console"
stop

# claim: NODE-012
echo "== 2. unsigned UKI"
boot unsigned "$work/uki-unsigned.efi"
wait_for unsigned 'Security Policy Violation\|Security Violation\|Verification failed' 300 ||
  fail "the unsigned UKI was not refused"
if plain unsigned | grep -q 'Linux version'; then fail "a kernel started from the unsigned UKI"; fi
echo "ok: the unsigned UKI was refused"
stop
echo "all Secure Boot checks passed"
