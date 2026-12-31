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
# Steps 1 and 2 also check NODE-018: at its start the service tries to write outside its data
# area, in its own sandbox, and must find nothing writable (its log, forwarded to the serial
# console); and from a network of its own (a tap device with a DHCP server, as root) a scan of
# every TCP and UDP port over IPv4 and IPv6 finds only the service's port, and with the status
# page turned on at the console, that port too.
#
#   sh integrations/storage-node/test/boot.sh <image> <uki> <workdir>
#
# Steps 1 and 3 start the UKI directly (-kernel) with the boot status on the serial console, to
# see when the console is up; without Secure Boot the UKI takes that command line. Needs
# qemu-system-x86_64, OVMF, openssl and python3, and for the scan sudo, ip, dnsmasq and nmap;
# uses KVM when /dev/kvm is there.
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

# start <name> <direct|chain> <disks> [stick] [tap]
start() {
  name=$1 how=$2 disks=$3 stick=${4:-} tap=${5:-}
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
  if [ -n "$tap" ]; then
    set -- "$@" -netdev "tap,id=n1,ifname=$tap,script=no,downscript=no" -device "virtio-net-pci,netdev=n1,mac=$tapmac"
  fi
  if [ "$how" = direct ]; then
    set -- "$@" -kernel "$uki" -append "roothash=$roothash root=/dev/mapper/root rootfstype=erofs ro systemd.gpt_auto=0 console=ttyS0,115200 systemd.show_status=1 systemd.journald.forward_to_console=1 loglevel=4"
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
# The scan's own network: a tap device, the host at .1 and a DHCP server that gives the node .50
# (no router, no DNS).
tap=rstw$(($$ % 10000))
tapmac=52:54:00:12:34:99
net=192.168.213
node=$net.50
net_up() {
  sudo ip tuntap add dev "$tap" mode tap user "$(id -un)"
  sudo ip addr add "$net.1/24" dev "$tap"
  sudo ip link set "$tap" up
  sudo dnsmasq --interface="$tap" --bind-interfaces --except-interface=lo --port=0 \
    --dhcp-range="$node,$node,255.255.255.0,1h" --dhcp-option=3 --dhcp-option=6 \
    --dhcp-leasefile="$work/dnsmasq.leases" --pid-file="$work/dnsmasq.pid" --log-dhcp \
    --log-facility="$work/dnsmasq.log"
}
net_down() {
  [ -f "$work/dnsmasq.pid" ] && sudo kill "$(cat "$work/dnsmasq.pid")" 2>/dev/null
  rm -f "$work/dnsmasq.pid"
  sudo ip link del "$tap" 2>/dev/null || true
}
cleanup() {
  stop
  net_down
}
trap cleanup EXIT
# open_ports <tcp|udp> <address> [ports]: the open ports a scan of the node finds, one per line
# (UDP: only ports that answered; behind a dropping firewall every other port stays
# "open|filtered").
open_ports() {
  kind=-sS
  [ "$1" = udp ] && kind=-sU
  six=
  case $2 in *:*) six="-6 -e $tap" ;; esac
  # shellcheck disable=SC2086
  out=$(sudo nmap $six -Pn -n "$kind" -p "${3:-1-65535}" --min-rate 4000 --max-retries 2 -oG - "$2" 2>&1 || true)
  printf '%s\n' "$out" >"$work/nmap-$1-$(echo "$2" | tr ':.%' '___').txt"
  printf '%s\n' "$out" | grep -o "[0-9]*/open/$1" | cut -d/ -f1 | sort -n
}
# expect_ports <tcp|udp> <address> <wanted, space separated>
expect_ports() {
  found=$(open_ports "$1" "$2" | tr '\n' ' ' | sed 's/ $//')
  [ "$found" = "$3" ] || fail "$1 ports open on $2: '$found', want '$3'"
  pass "$1 on $2: open ports '$found'"
}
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
# claim: NODE-018
wait_serial first 'the service cannot write outside its data area\|the service can write outside its data area\|could not write into the data area' 120 ||
  fail "the service logged no confinement check"
if plain first | grep -q 'the service can write outside its data area\|could not write into the data area'; then
  plain first | grep 'outside its data area\|into the data area' | tail -3
  fail "the service is not confined"
fi
plain first | grep -o '"msg":"the service cannot write outside its data area","tried":[0-9]*' | head -n 1
pass "the service, in its own sandbox, could write nowhere outside its data area"
# claim: NODE-019
keys "<wait:5>6<ret><wait:3>NEW<ret><wait:5>USB<ret><wait:3>https://10.0.2.15:8443<ret><wait:20>"
stop
access=$(mdir -b -i "$work/stick.img" :: 2>/dev/null | grep 'restow-node-access-.*\.json' | head -n 1 || true)
[ -n "$access" ] || fail "no access file on the USB stick"
mtype -i "$work/stick.img" "$access" | grep -q '"kind": "restow-node-access"' || fail "the file on the stick is no access"
pass "the console showed a code and wrote the access file onto the USB stick"

echo "== 2. restart through shim, systemd-boot and the UKI, with a network of its own"
net_up
start chain chain 2 "" "$tap"
wait_service 900 || fail "no service after a restart through the boot chain"
pass "verified root, pool mounted at start, service running"
if plain chain | grep -q 'FAILED'; then
  fail "a unit failed"
fi
pass "no unit failed"

# claim: NODE-018
i=0
until grep -q "$node" "$work/dnsmasq.leases" 2>/dev/null && echo | timeout 10 openssl s_client -connect "$node:8443" >/dev/null 2>&1; do
  i=$((i + 5))
  [ "$i" -lt 300 ] || fail "the node took no address on the scan network ($(tail -5 "$work/dnsmasq.log" 2>/dev/null))"
  sleep 5
done
pass "the node took $node on the scan network"
sudo ping -6 -c 3 -I "$tap" ff02::1 >/dev/null 2>&1 || true
node6=$(ip -6 neigh show dev "$tap" | awk '/^fe80:/ {print $1; exit}')
[ -n "$node6" ] || fail "the node has no IPv6 address on the scan network"
node6="$node6%$tap"
expect_ports tcp "$node" 8443
expect_ports udp "$node" ""
expect_ports tcp "$node6" 8443
expect_ports udp "$node6" ""
keys "correct-horse-battery<ret><wait:3>8<ret><wait:3>8444<ret><wait:3>status-page-reader<ret><wait:10>"
i=0
until [ "$(open_ports tcp "$node" 8444)" = 8444 ]; do
  i=$((i + 5))
  [ "$i" -lt 120 ] || fail "the status page did not open on 8444"
  sleep 5
done
expect_ports tcp "$node" "8443 8444"
expect_ports tcp "$node6" "8443 8444"
pass "only the service's port is open, and the status page's once it is on"
stop
net_down

# claim: NODE-017
echo "== 3. restart with one data disk missing"
start degraded direct 1
wait_serial degraded 'restow-node: the data pool is mounted degraded' 900 || fail "no degraded mount"
pass "the pool was mounted degraded and the node says so"
wait_service 300 || fail "no service with a disk missing"
pass "the service runs with a disk missing"
stop
echo "all boot checks passed"
