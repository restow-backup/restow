#!/bin/sh
# Builds the storage node appliance's disk image (README.md, docs/STORAGE-NODE.md 8) in the
# pinned debian:trixie container of snapshot.env, with the tools from the same snapshot.
#
#   integrations/storage-node/build.sh --version <v> --out <dir> --cert <pem>
#                                      [--sign-key <key> | --uki-signature <file>] [--bin <dir>]
#                                      [--no-iso]
#
#   --version <v>    the release version (it goes into the programs and the files' names)
#   --out <dir>      where restow-node_<v>_amd64.img, its UKI, the root hash, the parts of an
#                    update (restow-node-root_<v>_amd64.erofs, restow-node-verity_<v>_amd64.img)
#                    and the installer restow-node-installer_<v>_amd64.iso go
#   --cert <pem>     the Secure Boot certificate the installer shows and enrols
#   --sign-key <key> sign the UKI with the key of --cert (test builds, with a throwaway key)
#   --uki-signature <file>  attach the release's detached signature of the UKI instead (it
#                    must verify against --cert); with neither, the UKI stays unsigned
#   --bin <dir>      restow-store, restow-node-console and restow-node-install already built
#                    (linux-amd64); without it they are built from agent/ in the pinned Go
#                    container of snapshot.env, so every host builds the same files
#   --no-iso         leave the installer out (a second version for the update test)
#
# Needs Docker with --privileged (the build chroots and mounts /proc in it). The container gets
# only the version and the snapshot time, never the environment of the caller.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=snapshot.env
. "$HERE/snapshot.env"
die() { echo "build.sh: $*" >&2; exit 1; }
usage() { awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"; }

version='' out='' bin='' cert='' signer_file='' uki_signature='' iso=yes
while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || die "--version needs a value"; version=$2; shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out needs a value"; out=$2; shift 2 ;;
    --bin) [ $# -ge 2 ] || die "--bin needs a value"; bin=$2; shift 2 ;;
    --cert) [ $# -ge 2 ] || die "--cert needs a value"; cert=$2; shift 2 ;;
    --sign-key) [ $# -ge 2 ] || die "--sign-key needs a value"; signer_file=$2; shift 2 ;;
    --uki-signature) [ $# -ge 2 ] || die "--uki-signature needs a value"; uki_signature=$2; shift 2 ;;
    --no-iso) iso=no; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
if [ -z "$version" ] || [ -z "$out" ] || [ -z "$cert" ]; then usage >&2; exit 2; fi
grep -q 'BEGIN CERTIFICATE' "$cert" || die "$cert is no PEM certificate"
case "$version" in *[!0-9A-Za-z.+-]*) die "version $version" ;; esac
command -v docker >/dev/null 2>&1 || die "docker is needed"

mkdir -p "$out"
out=$(cd "$out" && pwd -P)
work=$out/build
rm -rf "$work"
mkdir -p "$work/bin" "$work/keys"
cp "$cert" "$work/keys/secureboot.crt"
[ -z "$signer_file" ] || cp "$signer_file" "$work/keys/secureboot.key"
[ -z "$uki_signature" ] || cp "$uki_signature" "$work/keys/uki.sig"
if [ -n "$signer_file" ] && [ -n "$uki_signature" ]; then die "give --sign-key or --uki-signature, not both"; fi
programs="restow-store restow-node-console restow-node-install"
if [ -n "$bin" ]; then
  for program in $programs; do cp "$bin/$program" "$work/bin/"; done
else
  agent=$(cd "$HERE/../../agent" && pwd -P)
  echo "Building $programs with $GO_IMAGE_DIGEST"
  docker run --rm --env "VERSION=$version" --env "PROGRAMS=$programs" --env CGO_ENABLED=0 \
    --env GOOS=linux --env GOARCH=amd64 --env GOFLAGS=-mod=readonly --env GOTOOLCHAIN=local \
    --volume "$agent:/src:ro" --volume "$work/bin:/out" --workdir /src \
    "$GO_IMAGE_DIGEST" sh -euc '
      for program in $PROGRAMS; do
        go build -trimpath -buildvcs=false \
          -ldflags "-s -w -X github.com/restow-backup/restow/agent/internal/buildinfo.Version=$VERSION" \
          -o "/out/$program" "./cmd/$program"
      done
      chown -R "$(stat -c %u:%g /out)" /out
    '
fi
for program in $programs; do chmod 0755 "$work/bin/$program"; done

echo "Building restow-node_${version}_amd64.img from snapshot $SNAPSHOT_TIMESTAMP in $DEBIAN_IMAGE_DIGEST"
docker run --rm --privileged --hostname restow-node-build \
  --env "SNAPSHOT_TIMESTAMP=$SNAPSHOT_TIMESTAMP" --env "VERSION=$version" --env "ISO=$iso" --env TZ=UTC --env LC_ALL=C.UTF-8 \
  --volume "$HERE:/src:ro" --volume "$work:/work" --volume "$out:/out" \
  "$DEBIAN_IMAGE_DIGEST" sh -euc '
    printf "deb http://snapshot.debian.org/archive/debian/%s trixie main\n" "$SNAPSHOT_TIMESTAMP" > /etc/apt/sources.list
    printf "deb http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n" "$SNAPSHOT_TIMESTAMP" >> /etc/apt/sources.list
    rm -f /etc/apt/sources.list.d/*
    apt-get -o Acquire::Check-Valid-Until=false -o Acquire::Retries=3 -o Acquire::http::Timeout=60 update -qq
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=60 install -y -qq --no-install-recommends \
      mmdebstrap debian-archive-keyring erofs-utils cryptsetup-bin systemd-ukify systemd-repart \
      systemd-boot-efi dosfstools mtools fdisk ca-certificates sbsigntool osslsigncode openssl \
      squashfs-tools xorriso >/dev/null
    sign=""
    [ ! -f /work/keys/secureboot.key ] || sign="--sign-key /work/keys/secureboot.key --sign-cert /work/keys/secureboot.crt"
    [ ! -f /work/keys/uki.sig ] || sign="--uki-signature /work/keys/uki.sig"
    # shellcheck disable=SC2086 # empty or two options
    sh /src/build-inner.sh --bin /work/bin --version "$VERSION" --out /out --work /work/tmp \
      --cert /work/keys/secureboot.crt $sign
    if [ "$ISO" = yes ]; then
      sh /src/build-iso-inner.sh --bin /work/bin --image "/out/restow-node_${VERSION}_amd64.img" \
        --cert /work/keys/secureboot.crt --version "$VERSION" --out /out --work /work/iso
    fi
    rm -rf /work/tmp /work/iso
  '
rm -rf "$work"
