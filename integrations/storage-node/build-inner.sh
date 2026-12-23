#!/bin/sh
# Builds the storage node appliance's disk image (docs/STORAGE-NODE.md 8): Debian 13 from
# snapshot.env, the files of rootfs/ and the two programs, as a read-only erofs root under
# dm-verity, booted by one unified kernel image (UKI) through shim and systemd-boot. The image
# holds the ESP and slot A; the first boot adds slot B (empty) and the state partition.
#
#   build-inner.sh --bin <dir> --version <v> --out <dir> [--work <dir>] [--cert <pem>]
#                  [--sign-key <key> --sign-cert <pem> | --uki-signature <file>]
#
#   --bin <dir>      restow-store and restow-node-console (linux-amd64)
#   --version <v>    the release version
#   --out <dir>      where restow-node_<v>_amd64.img, its UKI and the root hash go
#   --cert <pem>     the Secure Boot certificate, put on the ESP as EFI/restow/restow-node.cer
#                    (DER) for MokManager's "Enroll key from disk"
#   --sign-key, --sign-cert  sign the UKI for Secure Boot with this key (sbsign); for test
#                    builds with a throwaway key. Without them the UKI stays unsigned.
#   --uki-signature <file>  attach this detached Authenticode signature of the UKI (made by
#                    scripts/release/sign-agent.sh --uki with the release's Secure Boot key);
#                    it must verify against --cert, or the build stops
#
# Runs as root (mmdebstrap --mode=root, chroot); nothing is mounted but /proc, /sys and /dev
# in the chroot. Needs mmdebstrap, erofs-utils, cryptsetup-bin (veritysetup), systemd-ukify,
# systemd-repart, dosfstools and mtools. build.sh runs it in the pinned container.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=snapshot.env
. "$HERE/snapshot.env"

die() { echo "build-inner.sh: $*" >&2; exit 1; }
bin='' version='' out='' work='' sign_key='' sign_cert='' cert='' uki_signature=''
while [ $# -gt 0 ]; do
  case "$1" in
    --bin) bin=$2; shift 2 ;;
    --version) version=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --work) work=$2; shift 2 ;;
    --cert) cert=$2; shift 2 ;;
    --uki-signature) uki_signature=$2; shift 2 ;;
    --sign-key) sign_key=$2; shift 2 ;;
    --sign-cert) sign_cert=$2; shift 2 ;;
    *) die "unknown argument $1" ;;
  esac
done
if [ -z "$bin" ] || [ -z "$version" ] || [ -z "$out" ]; then die "--bin, --version and --out are needed"; fi
case "$version" in *[!0-9A-Za-z.+-]*|'') die "version $version" ;; esac
for program in restow-store restow-node-console; do
  [ -x "$bin/$program" ] || die "$bin/$program is missing"
done
[ "$(id -u)" = 0 ] || die "needs root"
mkdir -p "$out"
work=${work:-$(mktemp -d)}
root=$work/root
rm -rf "$root" "$work/esp"
mkdir -p "$root" "$work/esp"

# Everything that carries a time gets the snapshot's.
SOURCE_DATE_EPOCH=$(date -u -d "$(echo "$SNAPSHOT_TIMESTAMP" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3 \4:\5:\6/')" +%s)
export SOURCE_DATE_EPOCH
mirror="http://snapshot.debian.org/archive/debian/$SNAPSHOT_TIMESTAMP"
security="http://snapshot.debian.org/archive/debian-security/$SNAPSHOT_TIMESTAMP"
packages=$(grep -v '^#' "$HERE/packages.list" | grep . | paste -sd, -)

echo "==> Debian 13 from $SNAPSHOT_TIMESTAMP"
mmdebstrap --variant=minbase --mode=root --format=directory \
  --keyring=/usr/share/keyrings/debian-archive-keyring.gpg \
  --aptopt='Acquire::Check-Valid-Until "false"' --aptopt='Acquire::Retries "3"' --aptopt='Acquire::http::Timeout "60"' \
  --dpkgopt='path-exclude=/usr/share/man/*' --dpkgopt='path-exclude=/usr/share/locale/*' \
  --dpkgopt='path-exclude=/usr/share/doc/*' --dpkgopt='path-include=/usr/share/doc/*/copyright' \
  --components=main,non-free-firmware --include="$packages" \
  trixie "$root" \
  "deb $mirror trixie main non-free-firmware" \
  "deb $security trixie-security main non-free-firmware"

echo "==> The appliance's files"
cp -a "$HERE/rootfs/." "$root/"
install -d -m 0755 "$root/usr/lib/restow-node"
for program in restow-store restow-node-console; do
  install -m 0755 "$bin/$program" "$root/usr/lib/restow-node/$program"
done
ln -sfn ../run/systemd/resolve/stub-resolv.conf "$root/etc/resolv.conf"
: > "$root/etc/machine-id"
# /etc is read-only on the node: every system user exists from the build on.
chroot "$root" systemd-sysusers
chroot "$root" systemctl enable restow-store.service restow-node-maintain.service \
  restow-node-console.service restow-node-firewall.service restow-node-network.service \
  restow-node-lockdown.service restow-node-pool.service restow-node-update.timer \
  restow-node-bless.timer restow-node-restart.timer systemd-networkd.service \
  systemd-resolved.service systemd-timesyncd.service apparmor.service
# systemd-networkd-persistent-storage only keeps leases and the like on /var; the node does not
# need them, and in the boot checks it failed now and then on a restart.
chroot "$root" systemctl mask apt-daily.timer apt-daily-upgrade.timer e2scrub_all.timer \
  e2scrub_reap.service systemd-networkd-persistent-storage.service

echo "==> The initrd (systemd, dm-verity, erofs)"
kver=$(basename "$(ls -d "$root"/usr/lib/modules/*)")
mount --bind /proc "$root/proc"
mount --bind /sys "$root/sys"
mount --bind /dev "$root/dev"
trap 'umount "$root/dev" "$root/sys" "$root/proc" 2>/dev/null || true' EXIT
chroot "$root" dracut --force --no-hostonly --reproducible --no-hostonly-cmdline \
  --add "systemd-veritysetup dm" --omit "systemd-repart plymouth" \
  --add-drivers "erofs dm-verity ext4 btrfs ahci nvme sd_mod virtio_blk virtio_scsi virtio_pci usb_storage uas xhci_pci" \
  /boot/restow-initrd.img "$kver"
umount "$root/dev" "$root/sys" "$root/proc"
trap - EXIT
cp "$root/boot/vmlinuz-$kver" "$work/vmlinuz"
cp "$root/boot/restow-initrd.img" "$work/initrd"
rm -rf "${root:?}"/boot/*
# /var is the state partition; what the image keeps there is hidden under it.
find "$root/var" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
# Mount points for the units that start before /var is mounted (PrivateTmp binds /var/tmp).
install -d -m 0755 "$root/var/lib" "$root/var/log" "$root/var/cache"
install -d -m 1777 "$root/var/tmp"
# The mount point of the data pool (the root is read-only; the console cannot make it).
install -d -m 0755 "$root/srv/restow"

echo "==> The root file system and its verity hashes"
rm -f "$work/root.erofs" "$work/root.verity"
mkfs.erofs -zlz4hc -T"$SOURCE_DATE_EPOCH" -U 00000000-0000-0000-0000-000000000000 \
  "$work/root.erofs" "$root" >/dev/null
salt=$(printf 'restow-node %s' "$version" | sha256sum | cut -c1-64)
roothash=$(veritysetup format --salt="$salt" --uuid=00000000-0000-0000-0000-000000000000 \
  "$work/root.erofs" "$work/root.verity" | sed -n 's/^Root hash:[[:space:]]*//p')
[ "${#roothash}" = 64 ] || die "no root hash"
uuid() { echo "$1" | sed 's/^\(........\)\(....\)\(....\)\(....\)\(............\)$/\1-\2-\3-\4-\5/'; }
root_uuid=$(uuid "$(echo "$roothash" | cut -c1-32)")
verity_uuid=$(uuid "$(echo "$roothash" | cut -c33-64)")

echo "==> The unified kernel image"
# rd.emergency=reboot, rd.shell=0 and panic=10: a start that fails (a damaged slot after an
# update) restarts instead of waiting at a shell, so systemd-boot counts the try and falls back.
cmdline="roothash=$roothash root=/dev/mapper/root rootfstype=erofs ro systemd.gpt_auto=0 lockdown=integrity rd.shell=0 rd.emergency=reboot panic=10 console=tty0 console=ttyS0,115200 quiet"
uki=$out/restow-node_${version}_amd64.efi
ukify build --linux="$work/vmlinuz" --initrd="$work/initrd" --cmdline="$cmdline" \
  --os-release=@"$root/usr/lib/os-release" --uname="$kver" \
  --stub="$root/usr/lib/systemd/boot/efi/linuxx64.efi.stub" --output="$uki"
if [ -n "$uki_signature" ]; then
  [ -n "$cert" ] || die "--uki-signature needs --cert"
  [ -z "$sign_key" ] || die "give --uki-signature or --sign-key, not both"
  # The release's signature: attached to the UKI built here, checked against the certificate.
  osslsigncode attach-signature -CAfile "$cert" -sigin "$uki_signature" -in "$uki" -out "$uki.signed" >/dev/null ||
    die "the UKI signature $uki_signature does not verify against $cert for this UKI"
  mv "$uki.signed" "$uki"
  echo "attached the release signature ($(openssl x509 -noout -subject -in "$cert"))"
fi
if [ -n "$sign_key" ]; then
  sbsign --key "$sign_key" --cert "$sign_cert" --output "$uki.signed" "$uki" >/dev/null
  mv "$uki.signed" "$uki"
  echo "signed with $(openssl x509 -noout -subject -in "$sign_cert")"
fi

echo "==> The ESP: shim, systemd-boot, the UKI"
esp=$work/esp
install -d "$esp/EFI/BOOT" "$esp/EFI/Linux" "$esp/loader"
cp "$root/usr/lib/shim/shimx64.efi.signed" "$esp/EFI/BOOT/BOOTX64.EFI"
cp "$root/usr/lib/shim/mmx64.efi.signed" "$esp/EFI/BOOT/mmx64.efi"
# shim starts grubx64.efi; here that is systemd-boot, signed by Debian like shim trusts.
cp "$root/usr/lib/systemd/boot/efi/systemd-bootx64.efi.signed" "$esp/EFI/BOOT/grubx64.efi"
# Three tries before systemd-boot falls back to the other slot (boot counting).
cp "$uki" "$esp/EFI/Linux/restow-node_${version}+3.efi"
printf 'timeout 0\neditor no\nauto-entries no\nauto-firmware no\n' > "$esp/loader/loader.conf"
# The key for MokManager's "Enroll key from disk", when the enrolment at the first start was
# missed (shim opens MokManager when the kernel image is refused).
if [ -n "$cert" ]; then
  install -d "$esp/EFI/restow"
  openssl x509 -in "$cert" -outform DER -out "$esp/EFI/restow/restow-node.cer"
fi
find "$esp" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
# FAT without mounting it: mkfs.vfat with a fixed volume id, mcopy keeps the times.
rm -f "$work/esp.img"
truncate -s 256M "$work/esp.img"
mkfs.vfat -F 32 -n ESP -i "$(echo "$roothash" | cut -c1-8)" --invariant "$work/esp.img" >/dev/null
mcopy -s -m -i "$work/esp.img" "$esp"/* ::/

echo "==> The disk image"
defs=$work/repart.d
rm -rf "$defs" && mkdir -p "$defs"
for f in "$HERE"/image-repart.d/*.conf; do
  sed -e "s|@VERSION@|$version|" -e "s|@ROOT_UUID@|$root_uuid|" -e "s|@VERITY_UUID@|$verity_uuid|" \
    -e "s|^CopyBlocks=/esp.img|CopyBlocks=$work/esp.img|" -e "s|^CopyBlocks=/root.erofs|CopyBlocks=$work/root.erofs|" \
    -e "s|^CopyBlocks=/root.verity|CopyBlocks=$work/root.verity|" "$f" > "$defs/$(basename "$f")"
done
image=$out/restow-node_${version}_amd64.img
rm -f "$image"
systemd-repart --empty=create --size=auto --dry-run=no --definitions="$defs" \
  --seed="$root_uuid" \
  --no-pager "$image" >/dev/null
echo "$roothash" > "$out/restow-node_${version}_amd64.roothash"
# The parts of an update (docs/STORAGE-NODE.md 9): the node writes the root and its hash tree
# into its other slot and puts the UKI (with the root hash) into its boot menu.
install -m 0644 "$work/root.erofs" "$out/restow-node-root_${version}_amd64.erofs"
install -m 0644 "$work/root.verity" "$out/restow-node-verity_${version}_amd64.img"
(cd "$out" && sha256sum "$(basename "$image")" "$(basename "$uki")")
