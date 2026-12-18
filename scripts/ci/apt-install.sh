#!/bin/sh
# Installs Ubuntu packages on a CI runner with bounded waits, for the jobs that need tools
# the runner image lacks (QEMU, xorriso, the storage tools, ...):
#
#   sh scripts/ci/apt-install.sh PACKAGE...
#
# A mirror that stops answering must not hold a job until its time limit (the full recovery
# run once waited four hours in `apt-get update`): every fetch gives up after 30 seconds and
# is retried by apt, `update` gets 5 minutes and `install` 15, and a failed or timed-out round
# is tried again twice, after 15 and 30 seconds. The last failure fails the step.
#
# Whether the packages install decides, not `update`: the runner images carry third-party
# sources this script does not need (packages.microsoft.com answered 403 for a whole release
# run), and one of them failing makes `update` exit non-zero although the lists of the Ubuntu
# mirrors were read. A failed `update` is reported, and the install is tried all the same.
set -eu

if [ "$#" -eq 0 ]; then
  echo "usage: sh scripts/ci/apt-install.sh PACKAGE..." >&2
  exit 64
fi

attempts=3
attempt=1
while :; do
  if ! sudo timeout 300 apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 \
    -o Acquire::https::Timeout=30 update -qq; then
    echo "apt-install: apt-get update reported errors (attempt $attempt of $attempts); installing all the same" >&2
  fi
  if sudo DEBIAN_FRONTEND=noninteractive timeout 900 apt-get -o Acquire::Retries=3 \
    -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 \
    install -y --no-install-recommends "$@"; then
    exit 0
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    echo "apt-install: giving up after $attempts attempts: $*" >&2
    exit 1
  fi
  echo "apt-install: attempt $attempt of $attempts failed; trying again in $((attempt * 15)) s" >&2
  sleep $((attempt * 15))
  attempt=$((attempt + 1))
done
