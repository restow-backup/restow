#!/bin/sh
# Signs the endpoint agent of a release, on the maintainer's own machine. The
# private key never leaves it and never enters the repository or CI
# (agent/README.md, "Release signing").
#
#   scripts/release/sign-agent.sh --keygen <path>        create the key pair (once)
#   scripts/release/sign-agent.sh --keygen-secureboot <path>
#                                                        create the Secure Boot key of the
#                                                        storage node appliance (once)
#   scripts/release/sign-agent.sh <tag> --uki --uki-sha256 <hex> [--secureboot-key <path>] [--repo <owner/name>] [--yes]
#                                                        sign the storage node's kernel image
#                                                        (first, when the release has one)
#   scripts/release/sign-agent.sh <tag> --key <path> [--iso <path> | --iso-sha256 <hex>]
#                                 [--node-sha256 <hex>] [--repo <owner/name>] [--yes]
#                                                        sign the agent of a release
#   scripts/release/sign-agent.sh recovery-v<v>.<n> --key <path> --iso <path> | --iso-sha256 <hex> [--repo <owner/name>] [--yes]
#                                                        sign a rebuild of the recovery ISO of
#                                                        release <v> (docs/BAREMETAL.md 26.13)
#
#   --key <path>        the private key (default: $RESTOW_AGENT_SIGNING_KEY)
#   --iso <path>        the recovery ISO rebuilt on this machine from <tag>
#                       (docs/BAREMETAL.md 8.5). Needed when agent-SHA256SUMS lists
#                       recovery/restow-recovery_<version>_amd64.iso: the script
#                       signs only when the SHA-256 of this file equals that line
#   --iso-sha256 <hex>  instead of --iso: the SHA-256 of the ISO rebuilt on another
#                       machine, as scripts/release/rebuild-iso.sh printed it there
#                       (the signing machine need not hold the ISO, nor build it)
#   --repo <owner/name> the GitHub repository that holds the release (default:
#                       the repository of the clone this script lives in, as
#                       `gh repo view` reports it, else restow-backup/restow)
#   --node-sha256 <hex>  one SHA-256 over the storage node's files (installer ISO and update
#                       parts) rebuilt on another machine, as scripts/release/rebuild-iso.sh
#                       prints it. Needed when agent-SHA256SUMS lists node/ files
#   --uki               sign the storage node's kernel image (UKI) for Secure Boot instead:
#                       the draft holds restow-node_<version>_amd64-unsigned.efi; this signs it
#                       with osslsigncode and the Secure Boot key, only when its SHA-256 equals
#                       --uki-sha256 (the UKI rebuilt by rebuild-iso.sh), checks the signature
#                       against integrations/storage-node/secureboot.crt at <tag>, uploads it
#                       detached (restow-node_<version>_amd64.efi.sig) and lets the workflow go
#                       on; it builds the appliance and its installer ISO with it
#   --secureboot-key <path>  the Secure Boot key (default: $RESTOW_SECUREBOOT_KEY)
#   --yes               do not ask before signing
#
# The storage node (docs/STORAGE-NODE.md): Secure Boot takes RSA certificates only, so its
# kernel image is signed with a key of its own, kept next to the release key; a release with a
# storage node is signed in two runs of this script: --uki first, the agent when the workflow
# asks for it.
#
# Signing a release:
#   1. the release workflow of <tag> built the agent and put its checksum list
#      (agent-SHA256SUMS) on the DRAFT release <tag>, then waits;
#   2. this script downloads agent-SHA256SUMS with `gh`, shows what it signs,
#      signs it with ssh-keygen (namespace restow-agent-release), verifies the
#      signature against agent/release-signing.pub as committed at <tag>,
#      uploads agent-SHA256SUMS.sig to the draft
#      (with --iso first comparing the ISO rebuilt here with the line the two
#      CI builds agreed on, and refusing on any difference)
#   3. and lets the workflow continue (approves the waiting job of the
#      environment agent-release-signing, or re-runs the failed signature job).
#      The workflow then builds the images with the signed agent, runs the
#      release smoke, checks the signature once more and publishes the draft.
#
# It runs from any directory and needs no clone with the tag. The tag, its
# commit and agent/release-signing.pub at it are read from the clone this
# script lives in when that clone belongs to the repository and has the tag
# (a `git fetch --tags` is tried first); otherwise (a clone without the tag,
# a copy of the tree without a GitHub remote, no repository at all) they are
# read from GitHub with `gh api`. Nothing is cloned or changed locally.
#
# Rebuilding the recovery ISO before signing (the release gate of
# docs/BAREMETAL.md 21.4, item 20): check out <tag>, take the CI agent build of
# that tag (its linux-amd64 folder; the hashes of its files are in the same
# agent-SHA256SUMS, so it is the build being signed), and run the build recipe
# of the recovery ISO (integrations/recovery/build.sh --agent-dist <that
# folder> --version <version> --out <dir>) on a Docker host of your own. Then
# pass the ISO it wrote with --iso. A runner that produced the same tampered
# ISO twice is caught here, because this host builds it a third time.
# scripts/release/rebuild-iso.sh <tag> does all of that on a Linux amd64 Docker host
# (it needs no signing key) and prints the SHA-256 to pass here with --iso-sha256.
#
# Signing a rebuild of the recovery ISO (tag recovery-v<v>.<n>, the workflow
# recovery-rebuild.yml; docs/BAREMETAL.md 26.13, docs/CI.md):
#   1. the workflow rebuilt only the ISO of the published release v<v> against the
#      newer Debian snapshot committed at the tag, twice, and put recovery-SHA256SUMS
#      on the DRAFT release recovery-v<v>.<n>: the line of the ISO
#      (recovery/restow-recovery_<v>.<n>_amd64.iso) and the line
#      `<sha256>  release/agent-SHA256SUMS` that binds the rebuild to release v<v>;
#   2. this script refuses any other content, checks that release v<v> is published,
#      that its agent-SHA256SUMS carries a valid signature of the release key and has
#      exactly the hash of the binding line, compares the ISO rebuilt here (--iso or --iso-sha256, always
#      needed: check out the tag and run integrations/recovery/build.sh with --rebuild
#      <n> and the linux-amd64 agent of v<v>, see docs/CI.md), signs recovery-SHA256SUMS
#      with the same key in the same namespace, uploads recovery-SHA256SUMS.sig and
#      approves the waiting job of recovery-rebuild.yml.
# Instances of v<v> then take the newest rebuild whose signed list names their own
# release; a rebuild for another release is never taken.
#
# Needs: gh (logged in, push rights), ssh-keygen (OpenSSH 8.1 or newer; every
# supported macOS has it); for --uki and --keygen-secureboot also openssl and osslsigncode
# (brew install osslsigncode). git is used only to find the tag in a local clone.
set -eu

NAMESPACE=restow-agent-release
DEFAULT_REPO=restow-backup/restow
ROOT=$(cd "$(dirname "$0")/../.." && pwd -P)

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

usage() {
  # The header comment above, without the shebang and the comment markers.
  awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

keygen() {
  path="$1"
  [ -n "$path" ] || die "--keygen needs the path of the new private key"
  [ ! -e "$path" ] || die "$path exists already; never overwrite a release key"
  command -v ssh-keygen >/dev/null 2>&1 || die "ssh-keygen is needed"
  echo "Creating the Ed25519 release signing key $path."
  echo "Choose a long passphrase and store it in your password manager."
  ssh-keygen -t ed25519 -a 100 -C "$NAMESPACE" -f "$path"
  chmod 0600 "$path"
  echo
  echo "Public key (commit this as agent/release-signing.pub, replacing the placeholder):"
  echo
  cat "$path.pub"
  echo
  echo "Fingerprint: $(ssh-keygen -l -f "$path.pub" | cut -d ' ' -f 2)"
  echo
  echo "Next: copy $path.pub to agent/release-signing.pub, commit it, and back up $path"
  echo "and its passphrase offline (see agent/README.md, \"Release signing\")."
}

# The Secure Boot key of the storage node: RSA (shim and MOK take nothing else), with a
# passphrase, and a self-signed certificate for ten years (firmware does not check the dates).
keygen_secureboot() {
  path="$1"
  [ -n "$path" ] || die "--keygen-secureboot needs the path of the new key (without extension)"
  for file in "$path.key" "$path.crt"; do
    [ ! -e "$file" ] || die "$file exists already; never overwrite a release key"
  done
  command -v openssl >/dev/null 2>&1 || die "openssl is needed"
  config=$(mktemp)
  trap 'rm -f "$config"' EXIT
  printf '[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = ext\n[dn]\nCN = Restow storage node Secure Boot\n[ext]\nbasicConstraints = critical, CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = codeSigning\nsubjectKeyIdentifier = hash\n' >"$config"
  echo "Creating the Secure Boot key $path.key (RSA 2048) and its certificate $path.crt."
  echo "Choose a long passphrase and store it in your password manager."
  (umask 077 && openssl genrsa -aes256 -out "$path.key" 2048) || die "creating the key failed"
  openssl req -new -x509 -sha256 -days 3650 -config "$config" -key "$path.key" -out "$path.crt" ||
    die "creating the certificate failed"
  chmod 0600 "$path.key"
  echo
  echo "Certificate (commit this as integrations/storage-node/secureboot.crt):"
  echo
  cat "$path.crt"
  echo
  echo "SHA-256 fingerprint (README and release notes; the installer asks for its start):"
  openssl x509 -in "$path.crt" -noout -fingerprint -sha256 | sed 's/.*=//'
  echo "SHA-1 fingerprint (what MokManager shows under View key):"
  openssl x509 -in "$path.crt" -noout -fingerprint -sha1 | sed 's/.*=//'
  echo
  echo "Next: copy $path.crt to integrations/storage-node/secureboot.crt, commit it, and back up"
  echo "$path.key and its passphrase offline, next to the release key."
}

# owner/name, nothing else: it ends up in API paths.
valid_repo() {
  case "$1" in
    '' | */*/* | /* | */ | *[!A-Za-z0-9._/-]*) return 1 ;;
    */*) return 0 ;;
    *) return 1 ;;
  esac
}

# Prints owner/name of the GitHub repository of the clone this script lives in.
# Fails when the script is not at the top of its own git work tree (a copy of
# the tree, a release tarball) or when gh finds no GitHub remote there.
clone_repo() {
  command -v git >/dev/null 2>&1 || return 1
  top=$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null) || return 1
  [ "$top" = "$ROOT" ] || return 1
  # No stdin, so gh never asks which remote to use.
  (cd "$ROOT" && gh repo view --json nameWithOwner --jq .nameWithOwner </dev/null 2>/dev/null)
}

# gh api, with the failure text kept in $work/gh-error for the message.
gh_get() {
  gh api "$@" 2>"$work/gh-error"
}

gh_error() {
  head -n 1 "$work/gh-error"
}

# The tag from the local clone: sets $commit and writes $work/release-signing.pub.
# Fails (quietly) when the clone does not have the tag.
tag_from_clone() {
  git -C "$ROOT" fetch --quiet --tags origin 2>/dev/null || true
  commit=$(git -C "$ROOT" rev-parse --verify --quiet "$tag^{commit}") || return 1
  git -C "$ROOT" show "$tag:agent/release-signing.pub" >"$work/release-signing.pub" 2>/dev/null ||
    die "$tag has no agent/release-signing.pub"
}

# The tag from GitHub: sets $commit and writes $work/release-signing.pub. An
# annotated tag is a tag object that points at the commit (and could point at
# another tag object), so dereference until a commit is reached.
tag_from_github() {
  target=$(gh_get "repos/$repo/git/ref/tags/$tag" --jq '.object.type + " " + .object.sha') ||
    die "the tag $tag is not known in $repo (not pushed yet, or no access to it): $(gh_error)"
  depth=0
  while [ "${target%% *}" = tag ]; do
    depth=$((depth + 1))
    [ "$depth" -le 5 ] || die "the tag $tag nests tag objects too deeply"
    target=$(gh_get "repos/$repo/git/tags/${target#* }" --jq '.object.type + " " + .object.sha') ||
      die "could not read the tag object of $tag in $repo: $(gh_error)"
  done
  [ "${target%% *}" = commit ] || die "the tag $tag points at a ${target%% *}, not at a commit"
  commit=${target#* }
  # Read at the commit the tag resolved to, not at the tag name, so a branch of
  # the same name or a tag moved in between cannot give another file.
  gh_get -H 'Accept: application/vnd.github.raw+json' "repos/$repo/contents/agent/release-signing.pub?ref=$commit" \
    >"$work/release-signing.pub" ||
    die "$tag has no agent/release-signing.pub in $repo: $(gh_error)"
}

# A file of the tag's commit ($commit, set by tag_from_clone or tag_from_github): writes it to
# $2, or fails quietly when the commit has no such file.
file_at_tag() {
  if [ "$origin" = clone ]; then
    git -C "$ROOT" show "$commit:$1" >"$2" 2>/dev/null
  else
    gh_get -H 'Accept: application/vnd.github.raw+json' "repos/$repo/contents/$1?ref=$commit" >"$2"
  fi
}

# Lets the release workflow go on: approves its job waiting in the environment
# agent-release-signing, or re-runs a failed signature job.
continue_workflow() {
  workflow="$1"
  why="$2"
  run=$(gh run list -R "$repo" --workflow "$workflow" --branch "$tag" --limit 1 --json databaseId --jq '.[0].databaseId' 2>/dev/null || true)
  if [ -z "$run" ] || [ "$run" = null ]; then
    echo "No run of $workflow for $tag was found; continue it by hand in GitHub Actions."
    return 0
  fi
  pending=$(gh api "repos/$repo/actions/runs/$run/pending_deployments" --jq '[.[] | select(.environment.name == "agent-release-signing") | .environment.id] | join(",")' 2>/dev/null || true)
  if [ -n "$pending" ]; then
    printf '{"environment_ids":[%s],"state":"approved","comment":"%s"}' "$pending" "$why" |
      gh api --method POST "repos/$repo/actions/runs/$run/pending_deployments" --input - >/dev/null &&
      echo "Approved the waiting signature job of run $run; the release continues." && return 0
    echo "Could not approve the waiting job; approve it in GitHub Actions (run $run)."
    return 0
  fi
  conclusion=$(gh run view "$run" -R "$repo" --json conclusion --jq .conclusion 2>/dev/null || true)
  if [ "$conclusion" = failure ]; then
    gh run rerun "$run" -R "$repo" --failed && echo "Re-ran the failed jobs of run $run; the release continues." && return 0
  fi
  echo "The workflow $workflow (run $run) picks the signature up in its signature job."
}

# The tag of a release: resolves it (local clone or GitHub), sets $commit, $origin and $repo,
# and writes $work/release-signing.pub.
resolve_tag() {
  clone=$(clone_repo || true)
  if [ -z "$repo" ]; then
    repo=${clone:-$DEFAULT_REPO}
  fi
  valid_repo "$repo" || die "the repository must look like owner/name, not '$repo'"
  origin=github
  if [ -n "$clone" ] && [ "$(lower "$clone")" = "$(lower "$repo")" ] && tag_from_clone; then
    origin=clone
  fi
  if [ "$origin" = github ]; then
    tag_from_github
  fi
}

# Signs the storage node's kernel image (UKI) of a release with the Secure Boot key.
sign_uki() {
  tag="$1"
  sbkey="$2"
  uki_sha="$3"
  yes="$4"
  repo="$5"
  [ -n "$sbkey" ] || die "give the Secure Boot key: $0 $tag --uki --secureboot-key <path>"
  [ -f "$sbkey" ] || die "the Secure Boot key $sbkey does not exist"
  [ -n "$uki_sha" ] ||
    die "the UKI is signed only when it equals the one rebuilt from the tag: --uki-sha256 <hex> (scripts/release/rebuild-iso.sh prints it)"
  printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' ||
    die "$tag is not a release tag (expected something like v1.2.3)"
  for tool in gh openssl osslsigncode; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is needed (brew install osslsigncode)"
  done
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  resolve_tag
  if ! file_at_tag integrations/storage-node/secureboot.crt "$work/secureboot.crt" ||
    ! grep -q 'BEGIN CERTIFICATE' "$work/secureboot.crt"; then
    die "$tag has no integrations/storage-node/secureboot.crt; this release builds no storage node"
  fi
  draft=$(gh release view "$tag" -R "$repo" --json isDraft --jq .isDraft 2>/dev/null) ||
    die "there is no release $tag in $repo yet; wait until the workflow put the UKI on the draft"
  [ "$draft" = true ] || die "the release $tag is already published; a published release is never signed again"
  version=${tag#v}
  name="restow-node_${version}_amd64"
  gh release download "$tag" -R "$repo" --dir "$work" --pattern "$name-unsigned.efi" ||
    die "the draft $tag has no $name-unsigned.efi yet; wait for the workflow's job Storage node UKI"
  have=$(sha256_of "$work/$name-unsigned.efi")
  echo "Repository:     $repo"
  echo "Release:        $tag ($(printf '%.7s' "$commit"))"
  echo "Secure Boot:    $(openssl x509 -in "$work/secureboot.crt" -noout -subject)"
  echo "                SHA-256 $(openssl x509 -in "$work/secureboot.crt" -noout -fingerprint -sha256 | sed 's/.*=//')"
  echo "Storage node UKI: $name.efi"
  echo "    CI build:   $have"
  echo "    rebuilt:    $(lower "$uki_sha") (given with --uki-sha256)"
  [ "$have" = "$(lower "$uki_sha")" ] ||
    die "the UKI on the draft differs from the one rebuilt from the tag; not signed"
  if [ "$yes" != yes ]; then
    printf 'Sign this kernel image for Secure Boot with %s? [y/N] ' "$sbkey"
    read -r answer </dev/tty || answer=''
    case "$answer" in
      y | Y | yes) ;;
      *) die "not signed" ;;
    esac
  fi
  osslsigncode sign -certs "$work/secureboot.crt" -key "$sbkey" -askpass -h sha256 \
    -in "$work/$name-unsigned.efi" -out "$work/$name.efi" >/dev/null || die "signing failed"
  osslsigncode extract-signature -in "$work/$name.efi" -out "$work/$name.efi.sig" >/dev/null ||
    die "taking the signature off failed"
  # What the workflow does with it: attach it to the unsigned UKI and check it against the
  # certificate of the tag. A wrong key fails here, before anything is uploaded.
  osslsigncode attach-signature -CAfile "$work/secureboot.crt" -sigin "$work/$name.efi.sig" \
    -in "$work/$name-unsigned.efi" -out "$work/attached.efi" >/dev/null ||
    die "the signature does not verify against integrations/storage-node/secureboot.crt at $tag (wrong key?); nothing was uploaded"
  cmp -s "$work/attached.efi" "$work/$name.efi" || die "the attached signature gives another file; nothing was uploaded"
  gh release upload "$tag" -R "$repo" --clobber "$work/$name.efi.sig" || die "uploading $name.efi.sig failed"
  echo "Uploaded $name.efi.sig to the draft release $tag."
  continue_workflow release.yml "storage node UKI signed with scripts/release/sign-agent.sh"
  echo
  echo "Next: when the workflow asks for the agent signature, rebuild-iso.sh prints the command."
}

# A rebuild tag recovery-v<v>.<n>: prints "<v> <n>", or fails.
rebuild_of_tag() {
  rest=${1#recovery-v}
  [ "$rest" != "$1" ] || return 1
  number=${rest##*.}
  version=${rest%.*}
  printf '%s\n' "$number" | grep -Eq '^[1-9][0-9]{0,2}$' || return 1
  printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || return 1
  printf '%s %s\n' "$version" "$number"
}

# The checksums of a rebuild hold exactly the two lines the workflow writes; checks
# them against release v<version> and sets $want_release (the binding hash).
check_rebuild_sums() {
  sums="$1"
  version="$2"
  number="$3"
  name="restow-recovery_${version}.${number}_amd64.iso"
  [ "$(grep -c . "$sums")" -eq 2 ] || die "recovery-SHA256SUMS must hold exactly two lines; not signed"
  grep -Eq "^[0-9a-f]{64}  recovery/${name}\$" "$sums" ||
    die "recovery-SHA256SUMS does not name recovery/$name; not signed"
  want_release=$(sed -n 's#^\([0-9a-f]\{64\}\)  release/agent-SHA256SUMS$#\1#p' "$sums")
  [ -n "$want_release" ] || die "recovery-SHA256SUMS does not bind the rebuild to release v$version; not signed"

  draft=$(gh release view "v$version" -R "$repo" --json isDraft --jq .isDraft 2>/dev/null) ||
    die "there is no release v$version in $repo; a rebuild belongs to a published release"
  [ "$draft" = false ] || die "the release v$version is still a draft; sign the release first"
  mkdir -p "$work/release"
  gh release download "v$version" -R "$repo" --dir "$work/release" \
    --pattern agent-SHA256SUMS --pattern agent-SHA256SUMS.sig ||
    die "the release v$version has no signed agent-SHA256SUMS"
  sh "$ROOT/scripts/release/verify-agent-signature.sh" "$work/release/agent-SHA256SUMS" \
    "$work/release/agent-SHA256SUMS.sig" "$work/release-signing.pub" ||
    die "the signature of agent-SHA256SUMS of v$version does not verify against the release key at $tag"
  [ -n "$(iso_line "$work/release/agent-SHA256SUMS")" ] ||
    die "the release v$version has no recovery ISO; there is nothing to rebuild"
  have_release=$(sha256_of "$work/release/agent-SHA256SUMS")
  echo "Release v$version: agent-SHA256SUMS $have_release (signature verified)"
  [ "$have_release" = "$want_release" ] ||
    die "recovery-SHA256SUMS binds to $want_release, not to agent-SHA256SUMS of v$version; not signed"
}

# The recovery ISO line of a checksum list: "<sha256> <file name>", or nothing.
iso_line() {
  sed -n 's#^\([0-9a-fA-F]\{64\}\)[ *][ *]*recovery/\([^/ ]*\)$#\1 \2#p' "$1" | head -n 1
}

# With an ISO line in the list, the rebuilt ISO (or the SHA-256 of one rebuilt on
# another machine) must be given and match it.
check_iso() {
  sums="$1"
  iso="$2"
  iso_sha="${3:-}"
  line=$(iso_line "$sums")
  if [ -z "$line" ]; then
    [ -z "$iso$iso_sha" ] || die "--iso or --iso-sha256 was given, but $sums_name lists no recovery ISO"
    return 0
  fi
  want=$(lower "${line%% *}")
  name=${line#* }
  [ -n "$iso$iso_sha" ] ||
    die "$sums_name lists recovery/$name; rebuild it from the tag and pass it with --iso <path> or --iso-sha256 <hex> (see --help)"
  if [ -n "$iso_sha" ]; then
    have=$(lower "$iso_sha")
    from="given with --iso-sha256"
  else
    [ -f "$iso" ] || die "the ISO $iso does not exist"
    have=$(sha256_of "$iso")
    from=$iso
  fi
  echo "Recovery ISO:   recovery/$name"
  echo "    CI builds:  $want"
  echo "    rebuilt:    $have ($from)"
  [ "$have" = "$want" ] ||
    die "the ISO rebuilt here differs from the one the CI built; not signed (compare them with diffoscope)"
}

# With a storage node installer line in the list, the SHA-256 of the installer ISO rebuilt
# on the build host (rebuild-iso.sh) must be given and match it.
# The storage node's files (installer and update parts): one hash over the node/ lines, sorted
# by name, as rebuild-iso.sh prints it for the files it rebuilt from the tag.
check_node() {
  sums="$1"
  node_sha="${2:-}"
  lines=$(grep '  node/' "$sums" | LC_ALL=C sort -k 2 || true)
  if [ -z "$lines" ]; then
    [ -z "$node_sha" ] || die "--node-sha256 was given, but $sums_name lists no storage node files"
    return 0
  fi
  [ -n "$node_sha" ] ||
    die "$sums_name lists storage node files; rebuild them from the tag (rebuild-iso.sh) and pass --node-sha256 <hex>"
  want=$(printf '%s\n' "$lines" | sha256sum | cut -d ' ' -f 1)
  have=$(lower "$node_sha")
  echo "Storage node:   $(printf '%s\n' "$lines" | wc -l | tr -d ' ') files (node/)"
  printf '%s\n' "$lines" | sed 's/^/    /'
  echo "    CI builds:  $want"
  echo "    rebuilt:    $have (given with --node-sha256)"
  [ "$have" = "$want" ] ||
    die "the storage node files rebuilt elsewhere differ from the ones the CI built; not signed"
}

sign() {
  tag="$1"
  key="$2"
  yes="$3"
  repo="$4"
  iso="${5:-}"
  iso_sha="${6:-}"
  node_sha="${7:-}"
  [ -n "$key" ] || die "give the private key: $0 $tag --key <path>"
  [ -f "$key" ] || die "the private key $key does not exist"
  case "$tag" in
    '' | *[!A-Za-z0-9._-]*) die "$tag is not a release tag (expected something like v1.2.3)" ;;
  esac
  # A release signs agent-SHA256SUMS; a rebuild of the ISO signs recovery-SHA256SUMS.
  sums_name=agent-SHA256SUMS
  workflow=release.yml
  rebuild=''
  case "$tag" in
    recovery-v*)
      rebuild=$(rebuild_of_tag "$tag") ||
        die "$tag is not a rebuild tag (expected recovery-v<version>.<n>, such as recovery-v0.5.0.1)"
      [ -n "$iso$iso_sha" ] ||
        die "a rebuild is signed only with the ISO rebuilt from the tag: --iso <path> or --iso-sha256 <hex> (see --help)"
      sums_name=recovery-SHA256SUMS
      workflow=recovery-rebuild.yml
      ;;
  esac
  for tool in gh ssh-keygen; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is needed"
  done

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT

  # A local clone is used only when it is a clone of this very repository and
  # has the tag; every other case asks GitHub.
  resolve_tag
  grep -q '^ssh-ed25519 ' "$work/release-signing.pub" ||
    die "agent/release-signing.pub at $tag is still the placeholder; commit the public key first"

  draft=$(gh release view "$tag" -R "$repo" --json isDraft --jq .isDraft 2>/dev/null) ||
    die "there is no release $tag in $repo yet; wait until the workflow ($workflow) created the draft"
  [ "$draft" = true ] || die "the release $tag is already published; a published release is never signed again"

  gh release download "$tag" -R "$repo" --dir "$work" --pattern "$sums_name" ||
    die "the draft $tag has no $sums_name yet"
  sums="$work/$sums_name"

  if [ "$origin" = clone ]; then
    echo "Repository:     $repo (tag read from the local clone)"
  else
    echo "Repository:     $repo (tag read from GitHub)"
  fi
  echo "Release:        $tag ($(printf '%.7s' "$commit"))"
  echo "Release key:    $(ssh-keygen -l -f "$work/release-signing.pub" | cut -d ' ' -f 2)"
  echo "$sums_name ($(wc -l <"$sums" | tr -d ' ') files, SHA-256 $(sha256_of "$sums")):"
  sed 's/^/    /' "$sums"
  echo
  if [ -n "$rebuild" ]; then
    # shellcheck disable=SC2086 # "<version> <n>", split on purpose
    check_rebuild_sums "$sums" $rebuild
  fi
  check_iso "$sums" "$iso" "$iso_sha"
  check_node "$sums" "$node_sha"
  what="this agent release"
  [ -z "$rebuild" ] || what="this rebuild of the recovery ISO"
  if [ "$yes" != yes ]; then
    printf 'Sign %s with %s? [y/N] ' "$what" "$key"
    read -r answer </dev/tty || answer=''
    case "$answer" in
      y | Y | yes) ;;
      *) die "not signed" ;;
    esac
  fi

  ssh-keygen -q -Y sign -f "$key" -n "$NAMESPACE" "$sums" || die "signing failed"
  sh "$ROOT/scripts/release/verify-agent-signature.sh" "$sums" "$sums.sig" "$work/release-signing.pub" ||
    die "the new signature does not verify against agent/release-signing.pub at $tag (wrong key?); nothing was uploaded"
  gh release upload "$tag" -R "$repo" --clobber "$sums.sig" || die "uploading $sums_name.sig failed"
  echo "Uploaded $sums_name.sig to the draft release $tag."

  # Let the release workflow continue.
  continue_workflow "$workflow" "agent signed with scripts/release/sign-agent.sh"
}

case "${1:-}" in
  '' | -h | --help)
    usage
    exit 0
    ;;
  --keygen)
    keygen "${2:-}"
    ;;
  --keygen-secureboot)
    keygen_secureboot "${2:-}"
    ;;
  *)
    tag=''
    key="${RESTOW_AGENT_SIGNING_KEY:-}"
    repo=''
    iso=''
    iso_sha=''
    node_sha=''
    uki=no
    uki_sha=''
    sbkey="${RESTOW_SECUREBOOT_KEY:-}"
    yes=no
    while [ $# -gt 0 ]; do
      case "$1" in
        -h | --help)
          usage
          exit 0
          ;;
        --key)
          [ $# -ge 2 ] || die "--key needs a path"
          key="$2"
          shift
          ;;
        --repo)
          [ $# -ge 2 ] || die "--repo needs owner/name"
          repo="$2"
          shift
          ;;
        --iso)
          [ $# -ge 2 ] || die "--iso needs the path of the rebuilt ISO"
          iso="$2"
          shift
          ;;
        --iso-sha256)
          [ $# -ge 2 ] || die "--iso-sha256 needs the SHA-256 of the rebuilt ISO"
          printf '%s' "$2" | grep -Eqx '[0-9a-fA-F]{64}' || die "--iso-sha256 takes 64 hex digits, not '$2'"
          iso_sha="$2"
          shift
          ;;
        --node-sha256)
          [ $# -ge 2 ] || die "--node-sha256 needs the hash rebuild-iso.sh printed"
          printf '%s' "$2" | grep -Eqx '[0-9a-fA-F]{64}' || die "--node-sha256 takes 64 hex digits, not '$2'"
          node_sha="$2"
          shift
          ;;
        --uki) uki=yes ;;
        --uki-sha256)
          [ $# -ge 2 ] || die "--uki-sha256 needs the SHA-256 of the rebuilt UKI"
          printf '%s' "$2" | grep -Eqx '[0-9a-fA-F]{64}' || die "--uki-sha256 takes 64 hex digits, not '$2'"
          uki_sha="$2"
          shift
          ;;
        --secureboot-key)
          [ $# -ge 2 ] || die "--secureboot-key needs a path"
          sbkey="$2"
          shift
          ;;
        --yes) yes=yes ;;
        -*)
          printf 'error: unknown option %s\n\n' "$1" >&2
          usage >&2
          exit 2
          ;;
        *)
          [ -z "$tag" ] || die "unexpected argument $1 (the tag is $tag already)"
          tag="$1"
          ;;
      esac
      shift
    done
    if [ -z "$tag" ]; then
      usage >&2
      exit 2
    fi
    if [ "$uki" = yes ]; then
      [ -z "$iso$iso_sha$node_sha" ] || die "--uki signs the kernel image only; the ISOs come with the agent signature"
      sign_uki "$tag" "$sbkey" "$uki_sha" "$yes" "$repo"
      exit 0
    fi
    [ -z "$uki_sha" ] || die "--uki-sha256 goes with --uki"
    [ -z "$iso" ] || [ -z "$iso_sha" ] || die "give either --iso or --iso-sha256, not both"
    sign "$tag" "$key" "$yes" "$repo" "$iso" "$iso_sha" "$node_sha"
    ;;
esac
