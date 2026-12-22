#!/bin/sh
# Builds the installer ISO of the storage node appliance (docs/STORAGE-NODE.md 9.1): a live
# system from the same Debian snapshot that starts through shim, GRUB and the kernel as Debian
# signs them, so it starts under Secure Boot without a key of Restow's, and runs
# restow-node-install on its first terminal with the appliance's image inside.
#
#   build-iso-inner.sh --bin <dir> --image <img> --cert <pem> --version <v> --out <dir> [--work <dir>]
#
#   --bin <dir>     restow-node-install (linux-amd64)
#   --image <img>   the appliance's disk image (build-inner.sh)
#   --cert <pem>    the Secure Boot certificate its kernel image is signed with
#   --out <dir>     where restow-node-installer_<v>_amd64.iso goes
#
# Runs as root; needs mmdebstrap, squashfs-tools, xorriso, dosfstools and mtools.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=snapshot.env
. "$HERE/snapshot.env"
die() { echo "build-iso-inner.sh: $*" >&2; exit 1; }
bin='' image='' cert='' version='' out='' work=''
while [ $# -gt 0 ]; do
  case "$1" in
    --bin) bin=$2; shift 2 ;;
    --image) image=$2; shift 2 ;;
    --cert) cert=$2; shift 2 ;;
    --version) version=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --work) work=$2; shift 2 ;;
    *) die "unknown argument $1" ;;
  esac
done
if [ -z "$bin" ] || [ -z "$image" ] || [ -z "$cert" ] || [ -z "$version" ] || [ -z "$out" ]; then
  die "--bin, --image, --cert, --version and --out are needed"
fi
case "$version" in *[!0-9A-Za-z.+-]*) die "version $version" ;; esac
[ -x "$bin/restow-node-install" ] || die "$bin/restow-node-install is missing"
[ -f "$image" ] || die "$image is missing"
grep -q 'BEGIN CERTIFICATE' "$cert" || die "$cert is no PEM certificate"
[ "$(id -u)" = 0 ] || die "needs root"
mkdir -p "$out"
work=${work:-$(mktemp -d)}
root=$work/live
iso=$work/iso
rm -rf "$root" "$iso"
mkdir -p "$root" "$iso/live" "$iso/boot/grub" "$iso/.disk"

SOURCE_DATE_EPOCH=$(date -u -d "$(echo "$SNAPSHOT_TIMESTAMP" | sed 's/^\(....\)\(..\)\(..\)T\(..\)\(..\)\(..\)Z$/\1-\2-\3 \4:\5:\6/')" +%s)
export SOURCE_DATE_EPOCH
mirror="http://snapshot.debian.org/archive/debian/$SNAPSHOT_TIMESTAMP"
security="http://snapshot.debian.org/archive/debian-security/$SNAPSHOT_TIMESTAMP"
packages=$(grep -v '^#' "$HERE/installer/packages.list" | grep . | paste -sd, -)

echo "==> The installer's live system from $SNAPSHOT_TIMESTAMP"
mmdebstrap --variant=minbase --mode=root --format=directory \
  --keyring=/usr/share/keyrings/debian-archive-keyring.gpg \
  --aptopt='Acquire::Check-Valid-Until "false"' --aptopt='Acquire::Retries "3"' --aptopt='Acquire::http::Timeout "60"' \
  --dpkgopt='path-exclude=/usr/share/man/*' --dpkgopt='path-exclude=/usr/share/locale/*' \
  --dpkgopt='path-exclude=/usr/share/doc/*' --dpkgopt='path-include=/usr/share/doc/*/copyright' \
  --components=main --include="$packages" \
  trixie "$root" \
  "deb $mirror trixie main" \
  "deb $security trixie-security main"

echo "==> The installer and the appliance"
cp -a "$HERE/installer/rootfs/." "$root/"
# The same masks as the appliance: no login, no rescue or debug shell.
cp -a "$HERE/rootfs/etc/systemd/system/." "$root/etc/systemd/system/"
install -d -m 0755 "$root/usr/lib/restow-node" "$root/usr/share/restow-node"
install -m 0755 "$bin/restow-node-install" "$root/usr/lib/restow-node/restow-node-install"
cp --sparse=always "$image" "$root/usr/share/restow-node/restow-node.img"
(cd "$root/usr/share/restow-node" && sha256sum restow-node.img > restow-node.img.sha256)
install -m 0644 "$cert" "$root/usr/share/restow-node/restow-node.crt"
echo "$version" > "$root/usr/share/restow-node/VERSION"
: > "$root/etc/machine-id"
chroot "$root" systemctl enable restow-node-install.service

echo "==> The initrd (starts from the ISO)"
kver=$(basename "$(ls -d "$root"/usr/lib/modules/*)")
mount --bind /proc "$root/proc"
mount --bind /sys "$root/sys"
mount --bind /dev "$root/dev"
trap 'umount "$root/dev" "$root/sys" "$root/proc" 2>/dev/null || true' EXIT
chroot "$root" dracut --force --no-hostonly --reproducible --no-hostonly-cmdline \
  --add "dmsquash-live" --omit "plymouth" \
  --add-drivers "squashfs iso9660 sr_mod cdrom loop overlay ahci nvme sd_mod virtio_blk virtio_scsi virtio_pci usb_storage uas xhci_pci" \
  /boot/restow-installer-initrd.img "$kver"
umount "$root/dev" "$root/sys" "$root/proc"
trap - EXIT
cp "$root/boot/vmlinuz-$kver" "$iso/live/vmlinuz"
cp "$root/boot/restow-installer-initrd.img" "$iso/live/initrd.img"

echo "==> The ESP of the ISO: shim, GRUB for CDs, MokManager"
esp=$work/esp.img
rm -f "$esp"
truncate -s 16M "$esp"
mkfs.vfat -n RESTOWBOOT --invariant "$esp" >/dev/null
mmd -i "$esp" ::/EFI ::/EFI/BOOT
mcopy -m -i "$esp" "$root/usr/lib/shim/shimx64.efi.signed" ::/EFI/BOOT/BOOTX64.EFI
mcopy -m -i "$esp" "$root/usr/lib/grub/x86_64-efi-signed/gcdx64.efi.signed" ::/EFI/BOOT/grubx64.efi
mcopy -m -i "$esp" "$root/usr/lib/shim/mmx64.efi.signed" ::/EFI/BOOT/mmx64.efi

# GRUB for CDs finds the medium by /.disk/info and reads /boot/grub/grub.cfg.
echo "Restow storage node $version installer" > "$iso/.disk/info"
sed "s|@VERSION@|$version|" "$HERE/installer/grub.cfg" > "$iso/boot/grub/grub.cfg"
rm -rf "${root:?}"/boot/*

echo "==> The live root (squashfs)"
install -d "$iso/LiveOS"
# mksquashfs takes the time of every file and of the file system from SOURCE_DATE_EPOCH.
mksquashfs "$root" "$iso/LiveOS/squashfs.img" -comp zstd -noappend -no-progress -quiet >/dev/null
find "$iso" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +

echo "==> The ISO"
target=$out/restow-node-installer_${version}_amd64.iso
rm -f "$target"
xorriso -as mkisofs -iso-level 3 -full-iso9660-filenames -joliet -rational-rock \
  -volid RESTOW_NODE -appid "Restow storage node installer" \
  --modification-date="$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y%m%d%H%M%S00)" \
  -append_partition 2 0xef "$esp" -appended_part_as_gpt \
  -e --interval:appended_partition_2:all:: -no-emul-boot \
  -o "$target" "$iso" 2>&1 | grep -v '^xorriso : UPDATE' || true
[ -s "$target" ] || die "no ISO"
(cd "$out" && sha256sum "$(basename "$target")")
