#!/bin/sh
# Rebuilds the recovery ISO of a release on a Linux amd64 Docker host of your own and
# compares it with the ISO the two CI builds agreed on (the third build before the
# release is signed, docs/BAREMETAL.md 21.4 item 20). It needs no signing key; it
# prints the SHA-256 that scripts/release/sign-agent.sh takes on the signing machine
# with --iso-sha256, so the ISO never has to be copied there.
#
#   scripts/release/rebuild-iso.sh <tag> [--repo <owner/name>] [--out <dir>]
#
#   <tag>               the release tag (v1.2.3); this clone must be checked out at it
#   --repo <owner/name> the repository of the release (default restow-backup/restow)
#   --out <dir>         where the agent build and the ISO go (default ./rebuild-<tag>)
#
# What it does:
#   1. finds the release workflow run of <tag> and checks that it built this commit;
#   2. when the tag has a storage node (integrations/storage-node/secureboot.crt): builds the
#      appliance with integrations/storage-node/build.sh, compares its kernel image (UKI) with
#      the unsigned one on the draft and prints the command that signs it on the signing
#      machine (sign-agent.sh --uki); then waits for the signature on the draft and builds the
#      installer ISO with it;
#   3. waits for agent-SHA256SUMS on the DRAFT release, downloads the run's agent build
#      (artifact agent-dist), and checks the linux-amd64 files against the list;
#   4. builds the recovery ISO with integrations/recovery/build.sh from this clone;
#   5. compares the recovery ISO with the list's recovery/ line and the storage node's files
#      (installer and update parts) with its node/ lines, and prints the command
#      that signs the release.
# On a difference the ISO stays in <dir>/iso (or <dir>/node) for a comparison
# (integrations/recovery/README.md). Start it once the draft has the unsigned UKI (some
# minutes after the tag) and leave it running: it waits for the signing machine and the
# release run.
#
# Needs: Linux on amd64, Docker with --privileged (run as root or as a member of the
# docker group), gh logged in with read access to the repository and its drafts, git,
# sha256sum. The agent build is an artifact of the run and expires after 7 days.
set -eu

DEFAULT_REPO=restow-backup/restow
ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

usage() {
  awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

tag=''
repo=$DEFAULT_REPO
out=''
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --repo)
      [ $# -ge 2 ] || die "--repo needs owner/name"
      repo="$2"
      shift
      ;;
    --out)
      [ $# -ge 2 ] || die "--out needs a directory"
      out="$2"
      shift
      ;;
    -*)
      printf 'error: unknown option %s\n\n' "$1" >&2
      usage >&2
      exit 2
      ;;
    *)
      [ -z "$tag" ] || die "unexpected argument $1 (the tag is $tag already)"
      tag="$1"
      shift
      continue
      ;;
  esac
  shift
done
[ -n "$tag" ] || {
  usage >&2
  exit 2
}
printf '%s' "$tag" | grep -Eqx 'v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?' ||
  die "$tag is not a release tag (expected something like v1.2.3)"
printf '%s' "$repo" | grep -Eqx '[A-Za-z0-9._-]+/[A-Za-z0-9._-]+' ||
  die "the repository must look like owner/name, not '$repo'"
version=${tag#v}
[ "$(uname -s)" = Linux ] || die "the ISO builds on Linux only (live-build in a privileged container)"
case "$(uname -m)" in
  x86_64 | amd64) ;;
  *) die "the ISO builds on amd64 only, not on $(uname -m) (emulation does not rebuild it bit for bit)" ;;
esac
for tool in gh git docker sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is needed"
done

# This clone, at the tag: the build recipe that runs here is the one of the release.
commit=$(git -C "$ROOT" rev-parse "$tag^{commit}" 2>/dev/null) ||
  die "this clone has no tag $tag (git fetch --tags, or clone with --branch $tag)"
[ "$(git -C "$ROOT" rev-parse HEAD)" = "$commit" ] ||
  die "this clone is not checked out at $tag (git checkout $tag)"

out=${out:-rebuild-$tag}
mkdir -p "$out"
out=$(cd "$out" && pwd -P)
rm -rf "$out/agent-dist" "$out/iso" "$out/agent-SHA256SUMS" "$out/node-unsigned" "$out/node"

run=$(gh run list -R "$repo" --workflow release.yml --branch "$tag" --limit 1 \
  --json databaseId,headSha --jq '.[0] | "\(.databaseId) \(.headSha)"' 2>/dev/null) || run=''
if [ -z "$run" ] || [ "$run" = "null null" ]; then
  die "no run of release.yml for $tag in $repo"
fi
run_id=${run%% *}
[ "${run#* }" = "$commit" ] || die "the release run $run_id of $tag built ${run#* }, not $commit"
echo "Release run:  $run_id ($tag, $(printf '%.7s' "$commit"))"

# wait_asset <name>: waits (up to 12 hours) until the draft has the asset, then downloads it.
wait_asset() {
  waited=0
  until gh release download "$tag" -R "$repo" --dir "$out" --clobber --pattern "$1" 2>/dev/null; do
    [ "$waited" -lt 43200 ] || die "the draft $tag has no $1 after 12 hours"
    [ "$waited" -gt 0 ] || echo "Waiting for $1 on the draft $tag ..."
    sleep 60
    waited=$((waited + 60))
  done
}

node_have=''
if [ -f "$ROOT/integrations/storage-node/secureboot.crt" ]; then
  uki="restow-node_${version}_amd64"
  echo
  echo "Storage node: building the appliance from this clone (unsigned UKI)"
  sh "$ROOT/integrations/storage-node/build.sh" --version "$version" --out "$out/node-unsigned" \
    --cert "$ROOT/integrations/storage-node/secureboot.crt"
  uki_have=$(sha256sum "$out/node-unsigned/$uki.efi" | cut -d ' ' -f 1)
  wait_asset "$uki-unsigned.efi"
  uki_want=$(sha256sum "$out/$uki-unsigned.efi" | cut -d ' ' -f 1)
  echo
  echo "Storage node UKI: $uki.efi"
  echo "  CI build:   $uki_want"
  echo "  rebuilt:    $uki_have"
  if [ "$uki_have" != "$uki_want" ]; then
    echo
    echo "DIFFERENT: do not sign. The UKI built here is $out/node-unsigned/$uki.efi."
    exit 1
  fi
  echo
  echo "EQUAL. Sign the UKI on the signing machine (with --secureboot-key, unless RESTOW_SECUREBOOT_KEY is set):"
  echo
  echo "  sh scripts/release/sign-agent.sh $tag --uki --uki-sha256 $uki_have"
  echo
  wait_asset "$uki.efi.sig"
  echo "Storage node: building the installer ISO with the signature"
  sh "$ROOT/integrations/storage-node/build.sh" --version "$version" --out "$out/node" \
    --cert "$ROOT/integrations/storage-node/secureboot.crt" --uki-signature "$out/$uki.efi.sig"
  # The installer and the parts of an update, as agent-SHA256SUMS lists them (node/...).
  node_have=$(cd "$out/node" && sha256sum -- "restow-node-installer_${version}_amd64.iso" \
    "restow-node-root_${version}_amd64.erofs" "restow-node-verity_${version}_amd64.img" \
    "restow-node_${version}_amd64.roothash" "restow-node_${version}_amd64.efi" |
    sed 's#  #  node/#' | LC_ALL=C sort -k 2)
fi

wait_asset agent-SHA256SUMS
name="restow-recovery_${version}_amd64.iso"
want=$(sed -n "s#^\\([0-9a-f]\\{64\\}\\)  recovery/$name\$#\\1#p" "$out/agent-SHA256SUMS")
[ -n "$want" ] || die "agent-SHA256SUMS of $tag lists no recovery/$name"

gh run download "$run_id" -R "$repo" -n agent-dist -D "$out/agent-dist" ||
  die "cannot download the agent build of run $run_id (artifacts expire after 7 days)"
# The files the ISO takes must be the ones the list (and so the signature) names.
for file in restow-agent restic THIRD_PARTY_NOTICES.txt; do
  line=$(grep -E "^[0-9a-f]{64}  linux-amd64/$file\$" "$out/agent-SHA256SUMS") ||
    die "agent-SHA256SUMS lists no linux-amd64/$file"
  [ "$(sha256sum "$out/agent-dist/linux-amd64/$file" | cut -d ' ' -f 1)" = "${line%% *}" ] ||
    die "linux-amd64/$file of run $run_id differs from agent-SHA256SUMS on the draft"
done
chmod 0755 "$out/agent-dist/linux-amd64/restow-agent" "$out/agent-dist/linux-amd64/restic"

sh "$ROOT/integrations/recovery/build.sh" --agent-dist "$out/agent-dist/linux-amd64" \
  --version "$version" --out "$out/iso"
have=$(sha256sum "$out/iso/$name" | cut -d ' ' -f 1)

echo
echo "Recovery ISO: recovery/$name"
echo "  CI builds:  $want"
echo "  rebuilt:    $have"
if [ "$have" != "$want" ]; then
  echo
  echo "DIFFERENT: do not sign. The ISO built here is $out/iso/$name."
  exit 1
fi
node_flag=''
if [ -n "$node_have" ]; then
  node_want=$(grep '  node/' "$out/agent-SHA256SUMS" | LC_ALL=C sort -k 2 || true)
  [ -n "$node_want" ] || die "agent-SHA256SUMS of $tag lists no node/ files"
  echo
  echo "Storage node (installer and update parts):"
  echo "  CI builds:"
  printf '%s\n' "$node_want" | sed 's/^/    /'
  echo "  rebuilt:"
  printf '%s\n' "$node_have" | sed 's/^/    /'
  if [ "$node_have" != "$node_want" ]; then
    echo
    echo "DIFFERENT: do not sign. The files built here are in $out/node."
    exit 1
  fi
  # One hash over the node/ lines: sign-agent.sh computes it from the list it signs.
  node_flag=" --node-sha256 $(printf '%s\n' "$node_have" | sha256sum | cut -d ' ' -f 1)"
fi
echo
echo "EQUAL. Sign on the signing machine (with --key, unless RESTOW_AGENT_SIGNING_KEY is set):"
echo
echo "  sh scripts/release/sign-agent.sh $tag --iso-sha256 $have$node_flag"
