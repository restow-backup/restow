#!/bin/sh
# Builds the storage node appliance's disk image (README.md, docs/STORAGE-NODE.md 8) in the
# pinned debian:trixie container of snapshot.env, with the tools from the same snapshot.
#
#   integrations/storage-node/build.sh --version <v> --out <dir> [--bin <dir>]
#
#   --version <v>  the release version (it goes into the two programs and the image's name)
#   --out <dir>    where restow-node_<v>_amd64.img, its UKI (unsigned) and the root hash go
#   --bin <dir>    restow-store and restow-node-console already built (linux-amd64); without it
#                  they are built here with the Go of the caller (CGO off, -trimpath)
#
# Needs Docker with --privileged (the build chroots and mounts /proc in it). The container gets
# only the version and the snapshot time, never the environment of the caller.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=snapshot.env
. "$HERE/snapshot.env"
die() { echo "build.sh: $*" >&2; exit 1; }
usage() { awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"; }

version='' out='' bin=''
while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || die "--version needs a value"; version=$2; shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out needs a value"; out=$2; shift 2 ;;
    --bin) [ $# -ge 2 ] || die "--bin needs a value"; bin=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
if [ -z "$version" ] || [ -z "$out" ]; then usage >&2; exit 2; fi
case "$version" in *[!0-9A-Za-z.+-]*) die "version $version" ;; esac
command -v docker >/dev/null 2>&1 || die "docker is needed"

mkdir -p "$out"
out=$(cd "$out" && pwd -P)
work=$out/build
rm -rf "$work"
mkdir -p "$work/bin"
if [ -n "$bin" ]; then
  cp "$bin/restow-store" "$bin/restow-node-console" "$work/bin/"
else
  command -v go >/dev/null 2>&1 || die "go is needed without --bin"
  for program in restow-store restow-node-console; do
    (cd "$HERE/../../agent" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false \
      -ldflags "-s -w -X github.com/restow-backup/restow/agent/internal/buildinfo.Version=$version" \
      -o "$work/bin/$program" "./cmd/$program")
  done
fi
chmod 0755 "$work/bin/restow-store" "$work/bin/restow-node-console"

echo "Building restow-node_${version}_amd64.img from snapshot $SNAPSHOT_TIMESTAMP in $DEBIAN_IMAGE_DIGEST"
docker run --rm --privileged --hostname restow-node-build \
  --env "SNAPSHOT_TIMESTAMP=$SNAPSHOT_TIMESTAMP" --env "VERSION=$version" --env TZ=UTC --env LC_ALL=C.UTF-8 \
  --volume "$HERE:/src:ro" --volume "$work:/work" --volume "$out:/out" \
  "$DEBIAN_IMAGE_DIGEST" sh -euc '
    printf "deb http://snapshot.debian.org/archive/debian/%s trixie main\n" "$SNAPSHOT_TIMESTAMP" > /etc/apt/sources.list
    printf "deb http://snapshot.debian.org/archive/debian-security/%s trixie-security main\n" "$SNAPSHOT_TIMESTAMP" >> /etc/apt/sources.list
    rm -f /etc/apt/sources.list.d/*
    apt-get -o Acquire::Check-Valid-Until=false -o Acquire::Retries=3 -o Acquire::http::Timeout=60 update -qq
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=60 install -y -qq --no-install-recommends \
      mmdebstrap debian-archive-keyring erofs-utils cryptsetup-bin systemd-ukify systemd-repart \
      systemd-boot-efi dosfstools mtools fdisk ca-certificates >/dev/null
    sh /src/build-inner.sh --bin /work/bin --version "$VERSION" --out /out --work /work/tmp
    rm -rf /work/tmp
  '
rm -rf "$work"
