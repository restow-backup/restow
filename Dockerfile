# syntax=docker/dockerfile:1

# Restow — one image, three server roles (api | worker | scheduler) selected at
# start via the ROLE environment variable. The React dev server (@restow/web) is
# not part of this runtime image; docker-compose runs it from the `build` stage.
#
# Two builds of the same workspace (docs/CI.md, "Two build targets"):
#   full       targets `runtime` and `web`: the Apache-2.0 core plus the Business
#              and Service Provider modules under ee/, which stay locked until a
#              license key is installed (ee/README.md)
#   community  targets `runtime-community` and `web-community`: the Apache-2.0
#              core alone; scripts/docker/strip-ee.mjs empties the three ee/
#              loaders and removes ee/ before anything is compiled, and the build
#              stops if any ee/ code reaches the image
#
# Build model (pnpm workspace, Node 22 LTS):
#   base            -> Node + pnpm via corepack
#   install         -> the whole workspace and `pnpm install` (shared by both builds)
#   build           -> `pnpm -r build` (all packages/apps compiled; the modules
#                      under ee/ are compiled into the apps that load them:
#                      apps/api and apps/worker emit them into their own dist,
#                      apps/web bundles them, see ee/README.md)
#   build-community -> ee/ stripped (scripts/docker/strip-ee.mjs), then `pnpm -r build`
#   deploy, deploy-community
#                   -> scripts/docker/deploy-prod.sh: `pnpm deploy` produces a
#                      self-contained, prod-only tree per role (plus the standalone
#                      restore tool, restow-restore), checked by
#                      scripts/docker/check-image-tree.mjs
#   runtime-base    -> lean image, no dev tooling, ROLE picks the process to run
#   runtime, runtime-community
#                   -> runtime-base plus the /prod tree of their build, labels, ENV
#   lab             -> the recovery lab of the boot probe (docs/BAREMETAL.md 12.3), its own image
#                      restow-lab: Debian's QEMU, OVMF, SeaBIOS and virt-firmware, Node and the
#                      lab's compiled files (apps/worker/src/lab), nothing else of Restow
#   web-base        -> Caddy and the Caddyfile
#   web, web-community
#                   -> web-base plus the web interface of their build
#
# The endpoint agent (agent/, Go) and restic reach the runtime image through
# two stages that run on the BUILD platform, so a multi-arch build compiles and
# unpacks natively instead of under emulation:
#   agent-build -> agent/build.sh cross-compiles the agent for every target
#                  (linux and darwin, amd64 and arm64) in the golang image (Go is
#                  used nowhere else) and fetches the restic release pinned in
#                  agent/tools.env for the same targets, verifying every archive
#                  against its pinned SHA-256. A release build takes the agent
#                  the release workflow built and the maintainer signed instead
#                  (agent/prebuilt/, see agent/README.md "Release signing"), after
#                  checking the signature against agent/release-signing.pub and
#                  every file against the signed SHA256SUMS; its one line of the
#                  recovery ISO (recovery/restow-recovery_<v>_amd64.iso) names no
#                  file of the image (the instance fetches the ISO on demand)
#   agent-dist  -> lays the result out as /srv/agent/<version>/<os>-<arch>/ with
#                  a SHA256SUMS file per directory, next to the install scripts
#                  (/srv/agent/install); the api serves them, so an instance
#                  never depends on the vendor's site
# The server itself runs restic from /usr/local/bin/restic.

# Go toolchain of the agent build: the image agent/tools.env names (GO_IMAGE).
ARG GO_IMAGE=golang:1.27
# The architecture being built (BuildKit sets it): picks the MySQL archive (stage mysql-tools).
ARG TARGETARCH
# The recovery lab (stage lab): its Debian image, pinned by digest, and its snapshot.debian.org
# time (ARG LAB_SNAPSHOT below); scripts/docker/lab-sources.sh reads both from here.
ARG LAB_DEBIAN_IMAGE=debian:trixie@sha256:4c25275446ca371766b8b093c696782eabce06263fccacb8d5d813b3dc44b308

########################################
# base — Node 22 + pinned pnpm
########################################
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
# Pin pnpm to the version declared in package.json (packageManager) so the image
# never fetches a different pnpm at build or run time.
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /app

########################################
# install — the whole workspace with every dependency (shared by both builds)
########################################
FROM base AS install
# Copy the whole workspace, ee/ included (the .dockerignore keeps node_modules,
# dist, secrets and local volumes out of the build context).
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

########################################
# build — the full build: the core and the ee/ modules, compiled
########################################
FROM install AS build
# The product name the static maintenance page is written with (apps/web
# vite/maintenance-page). Empty builds the default name; the running services
# read RESTOW_PRODUCT_NAME at runtime, this only reaches the page that cannot.
ARG RESTOW_PRODUCT_NAME=
RUN pnpm -r build && \
    node scripts/docker/check-image-tree.mjs --variant full apps/web/dist

########################################
# build-community — the Community build: the core without ee/, compiled
########################################
# strip-ee.mjs replaces the three loaders (apps/api/src/ee.ts, apps/worker/src/ee.ts,
# apps/web/src/features/ee.ts) with empty modules, drops the Tailwind @source line
# for ee/ from apps/web/src/index.css and deletes ee/; it refuses a tree in which a
# loader is missing or any other core file reaches ee/. The installed dependencies
# of ee/ stay in the store; no core package depends on them, so nothing of them is
# deployed. The build then stops if ee/ still exists or the web bundle holds ee/ code.
FROM install AS build-community
RUN node scripts/docker/strip-ee.mjs && \
    test ! -e ee
ARG RESTOW_PRODUCT_NAME=
RUN pnpm -r build && \
    node scripts/docker/check-image-tree.mjs --variant community apps/web/dist

########################################
# deploy — self-contained, production-only tree for each server role (full build)
########################################
FROM build AS deploy
RUN sh scripts/docker/deploy-prod.sh full /prod

########################################
# deploy-community — the same for the Community build
########################################
# check-image-tree.mjs (run by deploy-prod.sh) stops the build when /prod holds
# any ee/ code: a dist/ee directory, an @restow/ee-* package, an import or source
# path into ee/.
FROM build-community AS deploy-community
RUN sh scripts/docker/deploy-prod.sh community /prod

########################################
# agent-build — the endpoint agent and restic for every target
########################################
# Runs on the build platform and cross-compiles, so a multi-arch build does not
# compile under emulation. agent/build.sh owns the list of targets, the build
# flags and the restic pin (agent/tools.env: version and the SHA-256 of every
# archive; a mismatch fails the build). `COPY agent*/` copies the folder when it
# exists and nothing when it does not, so the image still builds on a commit
# that has no agent yet (CI); the release workflow refuses such a commit.
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS agent-build
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
WORKDIR /src
COPY agent*/ /src/agent/
# The storage plugin shim for Proxmox VE (a separate work, AGPL-3.0-or-later):
# build.sh ships it next to restow-pve in the linux-amd64 release (docs/PVE.md).
COPY integrations/pve/plugin/ /src/integrations/pve/plugin/
RUN --mount=type=cache,id=go-mod,target=/go/pkg/mod \
    --mount=type=cache,id=go-build,target=/root/.cache/go-build \
    set -eu; \
    mkdir -p /out /install; \
    if [ -f /src/agent/prebuilt/VERSION ]; then \
      cd /src/agent/prebuilt; \
      version="${RESTOW_VERSION#v}"; \
      [ "$(cat VERSION)" = "${version}" ] || { echo "restow: agent/prebuilt is version $(cat VERSION), the image ${version}" >&2; exit 1; }; \
      [ -f SHA256SUMS.sig ] || { echo "restow: agent/prebuilt/SHA256SUMS is not signed" >&2; exit 1; }; \
      printf 'restow-agent-release %s\n' "$(grep '^ssh-ed25519 ' /src/agent/release-signing.pub | cut -d ' ' -f 1-2)" > /tmp/allowed_signers; \
      ssh-keygen -Y verify -f /tmp/allowed_signers -I restow-agent-release -n restow-agent-release -s SHA256SUMS.sig < SHA256SUMS; \
      grep -Ev '^[0-9a-f]{64}  recovery/restow-recovery_[0-9A-Za-z.+-]+_amd64[.]iso$' SHA256SUMS > /tmp/agent-sums; \
      test -s /tmp/agent-sums; \
      sha256sum -c /tmp/agent-sums; \
      chmod 0755 ./*/restow-agent ./*/restic; \
      if [ -f ./linux-amd64/restow-pve ]; then chmod 0755 ./linux-amd64/restow-pve; fi; \
      cp -R . /out/; \
      rm -rf /out/server; \
      cp /src/agent/install/*.sh /src/agent/release-signing.pub /install/; \
      for ps1 in /src/agent/install/*.ps1; do if [ -f "$ps1" ]; then cp "$ps1" /install/; fi; done; \
    elif [ -f /src/agent/build.sh ]; then \
      cd /src/agent; \
      set -- --out /out; \
      if [ -n "${RESTOW_VERSION}" ]; then set -- "$@" --version "${RESTOW_VERSION#v}"; fi; \
      if [ -n "${RESTOW_CREATED}" ]; then export SOURCE_DATE_EPOCH="$(date -d "${RESTOW_CREATED}" +%s)"; fi; \
      export RESTOW_COMMIT="$(printf '%.7s' "${RESTOW_REVISION:-unknown}")"; \
      sh ./build.sh "$@"; \
      cp install/*.sh release-signing.pub /install/; \
      for ps1 in install/*.ps1; do if [ -f "$ps1" ]; then cp "$ps1" /install/; fi; done; \
    else \
      echo "restow: no agent/ in the build context, the image ships without agent binaries" >&2; \
    fi; \
    if [ -f /src/agent/cmd/restow-share/main.go ] && [ ! -d /out/server ]; then \
      cd /src/agent; \
      version="${RESTOW_VERSION#v}"; version="${version:-0.0.0-dev}"; \
      for arch in amd64 arm64; do \
        mkdir -p "/out/server/linux-${arch}"; \
        CGO_ENABLED=0 GOOS=linux GOARCH="${arch}" go build -trimpath -buildvcs=false \
          -ldflags "-s -w -X github.com/restow-backup/restow/agent/internal/buildinfo.Version=${version}" \
          -o "/out/server/linux-${arch}/restow-share" ./cmd/restow-share; \
      done; \
    fi

########################################
# agent-dist — /srv/agent/<version>/<os>-<arch>/ and the server's restic
########################################
# One directory per agent target: restow-agent, restic (restow-agent.exe and
# restic.exe for windows-amd64), THIRD_PARTY_NOTICES.txt
# (the licenses the installers put next to the binaries) and the SHA256SUMS over
# them, plus SHA256SUMS over all targets with the maintainer's signature
# (SHA256SUMS.sig, release builds; agents and installers verify it), VERSION and
# RESTIC_VERSION in the version folder, and the install scripts with the release
# signing public key in /srv/agent/install. Assembled here as
# a rootfs tree and copied into the runtime image in one step. The server's
# restic is a link to the copy for the image's own architecture. The file share
# runner (restow-share, docs/FILESHARES.md) goes to /usr/local/bin for the
# image's architecture only: the mounter starts it in a runner container from
# this image; it is not an agent download. The worker's restore planner
# (docs/BAREMETAL.md 12.2, RESTOW_PLANNER_BIN) is a link to the agent binary of
# the image's own architecture in /usr/local/lib/restow; it runs under prlimit
# from util-linux, which the Debian base brings.
FROM --platform=$BUILDPLATFORM alpine:3.24 AS agent-dist
ARG RESTOW_VERSION=
ARG TARGETARCH
COPY --from=agent-build /out /agent
COPY --from=agent-build /install /install
RUN set -eu; \
    version="${RESTOW_VERSION#v}"; version="${version:-0.0.0-dev}"; \
    root="/rootfs/srv/agent"; \
    mkdir -p "${root}/${version}" "${root}/install" /rootfs/usr/local/bin /rootfs/usr/local/lib/restow; \
    for dir in /agent/*/; do \
      [ -d "$dir" ] || continue; \
      target="$(basename "$dir")"; \
      [ "$target" != server ] || continue; \
      mkdir -p "${root}/${version}/${target}"; \
      exe=""; \
      case "$target" in windows-*) exe=".exe" ;; esac; \
      cp "$dir"restow-agent$exe "$dir"restic$exe "$dir"THIRD_PARTY_NOTICES.txt "$dir"SHA256SUMS "${root}/${version}/${target}/"; \
      for extra in restow-pve RestowPlugin.pm RestowProvider.pm RestowPlugin.LICENSE.txt; do \
        if [ -f "$dir$extra" ]; then cp "$dir$extra" "${root}/${version}/${target}/"; fi; \
      done; \
    done; \
    for file in SHA256SUMS SHA256SUMS.sig VERSION RESTIC_VERSION; do \
      [ ! -f "/agent/${file}" ] || cp "/agent/${file}" "${root}/${version}/${file}"; \
    done; \
    cp /install/*.sh "${root}/install/" 2>/dev/null || true; \
    cp /install/*.ps1 "${root}/install/" 2>/dev/null || true; \
    cp /install/release-signing.pub "${root}/install/" 2>/dev/null || true; \
    if [ -f "${root}/${version}/linux-${TARGETARCH}/restic" ]; then \
      ln -s "/srv/agent/${version}/linux-${TARGETARCH}/restic" /rootfs/usr/local/bin/restic; \
    fi; \
    if [ -f "${root}/${version}/linux-${TARGETARCH}/restow-agent" ]; then \
      ln -s "/srv/agent/${version}/linux-${TARGETARCH}/restow-agent" /rootfs/usr/local/lib/restow/restow-agent; \
    fi; \
    if [ -f "/agent/server/linux-${TARGETARCH}/restow-share" ]; then \
      install -m 0755 "/agent/server/linux-${TARGETARCH}/restow-share" /rootfs/usr/local/bin/restow-share; \
    fi; \
    find /rootfs \( -type f -o -type l \) | sort

########################################
# demo-seed — the public demo's seed (deploy/demo/README.md)
########################################
# The seed (deploy/demo/seed) runs from the build stage's workspace, as the
# unprivileged `node` user, and plays the Restow agent for two simulated
# machines, so it needs the very restic the product ships: the binary the
# agent build stage fetched at the pinned version (agent/tools.env) after
# checking its SHA-256 for this image's architecture, the same file the runtime
# image links as /usr/local/bin/restic. Nothing is downloaded when the seed
# runs: the demo's internal network has no route to the internet. Only the
# demo's compose project and deploy/demo/build-images.sh use this target.
FROM build AS demo-seed
ARG TARGETARCH
COPY --from=agent-build /out/linux-${TARGETARCH}/restic /usr/local/bin/restic
# The license texts every image of the release carries (runtime-base below).
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md licenses/ /usr/share/doc/restow/
# The logins of the simulated machines go to a named volume the heartbeat
# sidecar mounts too; a volume takes this directory's owner when it is first
# mounted. The machines' own folders are tmpfs mounts of the compose file.
RUN install -d -o 1000 -g 1000 /var/demo/agents
# The release workflow publishes this target as ghcr.io/restow-backup/restow-demo-seed
# with the tags of the product images; deploy/demo/reset.sh in follow mode reads the
# version label to make sure the demo never runs the seed of one release against the
# application of another (deploy/demo/README.md, "Following the releases").
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
LABEL org.opencontainers.image.title="Restow demo seed" \
      org.opencontainers.image.description="Seed and agent simulator of the Restow public demo (deploy/demo): synthetic mail, tenants and simulated machines; not part of an installation" \
      org.opencontainers.image.licenses="Apache-2.0 AND LicenseRef-Restow-Enterprise" \
      org.opencontainers.image.vendor="IT Systeme Flores UG (haftungsbeschraenkt)" \
      org.opencontainers.image.source="https://github.com/restow-backup/restow" \
      org.opencontainers.image.documentation="https://github.com/restow-backup/restow/blob/main/deploy/demo/README.md" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"

########################################
# runtime-base — lean image shared by both builds' runtime targets
########################################
# mysql-tools — the MySQL 8.4 client programs (docs/DATABASES.md 16 "D4" M2)
########################################
# mysqldump, mysql and mysqlbinlog of MySQL 8.4 LTS for the database runs of the Restow server,
# unmodified from Oracle's generic Linux archives: pinned by SHA-256 (ADD --checksum), and the
# archive's signature checked against Oracle's signing key kept in the repository
# (scripts/docker/mysql-A8D3785C.asc, MySQL Release Engineering, fingerprint BCA4 3417 C3B4 85DD
# 128E C6D4 B7B3 B788 A8D3 785C; exactly one key, its subkey only for encryption). Only the three
# programs, the OpenSSL libraries they load from ../lib/private and Oracle's license file go into
# /opt/mysql of the image, with /opt/mysql/VERSION, the release taken from the archive's folder
# name (scripts/docker/db-client-sources.sh attaches its source code to the release). Oracle
# publishes a minimal archive (without debug symbols and tests) only for x86_64; arm64 takes the
# full archive of the same release, of which the same files are kept and stripped of their
# symbols (strip --strip-unneeded; the dynamic symbols stay), so both images carry about the same
# size. Only the stage of the target architecture is built, so each build fetches one archive.
# A signature from the pinned key counts after the key's expiry too (EXPKEYSIG): the archive is
# pinned by its SHA-256 as well, and an old release must stay buildable.
FROM base AS mysql-tools-amd64
ADD --checksum=sha256:5dfbb764f731df40ef9e4f5d69aed32bdac8ba1af20bd96b7d40a942d83d4ed2 \
    https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.13-linux-glibc2.28-x86_64-minimal.tar.xz /tmp/mysql.tar.xz
ADD --checksum=sha256:61fb92ad2e55a1e2fbeaa92167171653027362c7da263aada2029b789fb4f3ec \
    https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.13-linux-glibc2.28-x86_64-minimal.tar.xz.asc /tmp/mysql.tar.xz.asc

FROM base AS mysql-tools-arm64
ADD --checksum=sha256:6531bb50f64c986a2abdab6b647cbd553e8740b3e5d3867f5415e33568879fc9 \
    https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.13-linux-glibc2.28-aarch64.tar.xz /tmp/mysql.tar.xz
ADD --checksum=sha256:c5891e342dd4361df0cc9010aef17f760943dca2869f9185285c9123e84c2ddc \
    https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.13-linux-glibc2.28-aarch64.tar.xz.asc /tmp/mysql.tar.xz.asc

FROM mysql-tools-${TARGETARCH} AS mysql-tools
ARG TARGETARCH
ARG MYSQL_FINGERPRINT=BCA43417C3B485DD128EC6D4B7B3B788A8D3785C
COPY scripts/docker/mysql-A8D3785C.asc /tmp/mysql-key.asc
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends gpg gpgv xz-utils binutils; \
    gpg --show-keys --with-colons /tmp/mysql-key.asc > /tmp/key.colons; \
    test "$(grep -c '^pub:' /tmp/key.colons)" = 1; \
    test "$(awk -F: '$1 == "sub" && $12 ~ /[sS]/' /tmp/key.colons | wc -l)" = 0; \
    test "$(awk -F: '$1 == "fpr" { print $10; exit }' /tmp/key.colons)" = "$MYSQL_FINGERPRINT"; \
    gpg --dearmor < /tmp/mysql-key.asc > /tmp/mysql-key.gpg; \
    gpgv --keyring /tmp/mysql-key.gpg --status-fd 1 /tmp/mysql.tar.xz.asc /tmp/mysql.tar.xz > /tmp/verify.status; \
    grep -Eq "^\[GNUPG:\] (GOODSIG|EXPKEYSIG) " /tmp/verify.status; \
    test "$(awk '$2 == "VALIDSIG" { print $NF }' /tmp/verify.status)" = "$MYSQL_FINGERPRINT"; \
    mkdir -p /tmp/mysql /rootfs/opt/mysql/bin /rootfs/opt/mysql/lib/private; \
    tar -xJf /tmp/mysql.tar.xz -C /tmp/mysql --wildcards \
      '*/bin/mysql' '*/bin/mysqldump' '*/bin/mysqlbinlog' \
      '*/lib/private/libssl.so.3' '*/lib/private/libcrypto.so.3' '*/LICENSE' '*/README'; \
    set -- /tmp/mysql/mysql-*; \
    test "$#" = 1; \
    dir="$1"; \
    version="$(basename "$dir" | sed -n 's/^mysql-\([0-9]*\.[0-9]*\.[0-9]*\)-linux-.*/\1/p')"; \
    test -n "$version"; \
    cp "$dir/bin/mysql" "$dir/bin/mysqldump" "$dir/bin/mysqlbinlog" /rootfs/opt/mysql/bin/; \
    cp "$dir/lib/private/libssl.so.3" "$dir/lib/private/libcrypto.so.3" /rootfs/opt/mysql/lib/private/; \
    cp "$dir/LICENSE" "$dir/README" /rootfs/opt/mysql/; \
    printf '%s\n' "$version" > /rootfs/opt/mysql/VERSION; \
    if [ "$TARGETARCH" = arm64 ]; then \
      strip --strip-unneeded /rootfs/opt/mysql/bin/* /rootfs/opt/mysql/lib/private/*; \
    fi; \
    chown -R root:root /rootfs/opt/mysql; \
    chmod -R go-w /rootfs/opt/mysql

########################################
# Everything of the application image except the /prod tree, its labels and the
# build's ENV, which the two final stages below add.
FROM base AS runtime-base
# Security updates of the Debian base: the node image is rebuilt only now and then, and the
# release smoke (Trivy) refuses an image with a critical vulnerability that already has a fix
# (0.2.2: perl-base). Upgrading here keeps the runtime images patched at the time of the build.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
# The PostgreSQL client programs (pg_dump, pg_dumpall, pg_restore) of the newest major version
# for the database runs of the Restow server (docs/DATABASES.md 11, 16 "D3"): from the PGDG
# archive (apt.postgresql.org), whose signing key is kept in the repository
# (scripts/docker/pgdg-ACCC4CF8.asc, fingerprint B97B 0AFC AA1A 47F0 44F2 44A0 7FCC 7D46 ACCC
# 4CF8) and checked here, never fetched at build time: exactly one key without subkeys, the
# pinned one (a file with a second key would let that key sign the archive too). Only the client
# package, no server.
ARG PG_CLIENT_MAJOR=18
ARG PGDG_FINGERPRINT=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8
COPY scripts/docker/pgdg-ACCC4CF8.asc /etc/apt/keyrings/pgdg.asc
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates gpg; \
    gpg --show-keys --with-colons /etc/apt/keyrings/pgdg.asc > /tmp/pgdg.colons; \
    test "$(grep -c '^pub:' /tmp/pgdg.colons)" = 1; \
    test "$(grep -c '^sub:' /tmp/pgdg.colons)" = 0; \
    test "$(grep -c '^fpr:' /tmp/pgdg.colons)" = 1; \
    test "$(awk -F: '$1 == "fpr" { print $10 }' /tmp/pgdg.colons)" = "$PGDG_FINGERPRINT"; \
    rm -f /tmp/pgdg.colons; \
    apt-get purge -y --auto-remove gpg; \
    codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"; \
    echo "deb [signed-by=/etc/apt/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt ${codename}-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}"; \
    rm -rf /var/lib/apt/lists/*; \
    pg_dump --version; \
    test -x "/usr/lib/postgresql/${PG_CLIENT_MAJOR}/bin/pg_restore"
# The MariaDB client programs (mariadb-dump, mariadb) of MariaDB 11.8 LTS for the database runs
# of the Restow server (docs/DATABASES.md 16 "D4" M2): from Debian when the base brings 11.8,
# else from MariaDB's archive (deb.mariadb.org/11.8), whose signing key is kept in the repository
# (scripts/docker/mariadb-C74CD1D8.asc, MariaDB Signing Key, fingerprint 177F 4010 FE56 CA33 3630
# 0305 F165 6F24 C74C D1D8) and checked like the PGDG key: exactly one key, the pinned one, its
# subkey only for encryption. Only the client package, no server. libncurses6 is what the MySQL
# client of /opt/mysql needs besides its own OpenSSL.
ARG MARIADB_SERIES=11.8
ARG MARIADB_FINGERPRINT=177F4010FE56CA3336300305F1656F24C74CD1D8
COPY scripts/docker/mariadb-C74CD1D8.asc /tmp/mariadb-key.asc
RUN set -eu; \
    apt-get update; \
    candidate="$(apt-cache policy mariadb-client | awk '$1 == "Candidate:" { print $2 }')"; \
    case "$candidate" in \
      "1:${MARIADB_SERIES}."*) rm /tmp/mariadb-key.asc ;; \
      *) \
        apt-get install -y --no-install-recommends gpg; \
        gpg --show-keys --with-colons /tmp/mariadb-key.asc > /tmp/mariadb.colons; \
        test "$(grep -c '^pub:' /tmp/mariadb.colons)" = 1; \
        test "$(awk -F: '$1 == "sub" && $12 ~ /[sS]/' /tmp/mariadb.colons | wc -l)" = 0; \
        test "$(awk -F: '$1 == "fpr" { print $10; exit }' /tmp/mariadb.colons)" = "$MARIADB_FINGERPRINT"; \
        rm -f /tmp/mariadb.colons; \
        apt-get purge -y --auto-remove gpg; \
        mv /tmp/mariadb-key.asc /etc/apt/keyrings/mariadb.asc; \
        codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"; \
        echo "deb [signed-by=/etc/apt/keyrings/mariadb.asc] https://deb.mariadb.org/${MARIADB_SERIES}/debian ${codename} main" > /etc/apt/sources.list.d/mariadb.list; \
        apt-get update ;; \
    esac; \
    apt-get install -y --no-install-recommends mariadb-client libncurses6; \
    rm -rf /var/lib/apt/lists/*; \
    mariadb-dump --version | grep -q "from ${MARIADB_SERIES}\.[0-9]*-MariaDB"; \
    mariadb --version
COPY --from=mysql-tools /rootfs/ /
RUN set -eu; \
    grep -Eqx '8\.4\.[0-9]+' /opt/mysql/VERSION; \
    /opt/mysql/bin/mysqldump --version | grep -q "Ver $(cat /opt/mysql/VERSION) "; \
    /opt/mysql/bin/mysql --version; \
    /opt/mysql/bin/mysqlbinlog --version
ENV NODE_ENV=production \
    ROLE=api
WORKDIR /prod
# The server's restic (/usr/local/bin/restic) and the agent downloads the api
# serves from /srv/agent/<version>/<os>-<arch>/ (see agent-dist above).
COPY --from=agent-dist /rootfs/ /
# The license texts, in every image of the release: the core's license (Apache-2.0)
# and its NOTICE, the third-party notices, and the texts of licenses/: restic's
# (BSD-2-Clause asks for its notice to accompany the binary), Go's (the runtime linked
# into restow-agent and restic), msgreader's (Apache-2.0, the MSG reader),
# shadcn/ui's (MIT, the web primitives) and, in restic-deps/, the license and NOTICE
# files of the Go modules compiled into restic. All of them are in THIRD_PARTY_NOTICES.md.
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md licenses/ /usr/share/doc/restow/

# The server-side import folder (docs/IMPORT.md): the compose files mount the operator's
# directory here, read-only, in the api and the worker.
RUN install -d -m 0755 /var/lib/restow/import

# Entrypoint: select the process role from $ROLE (default: api) and run the
# matching workspace. Written into the image (no extra repo file) via heredoc.
COPY <<'EOF' /usr/local/bin/restow-entrypoint
#!/bin/sh
set -eu
ROLE="${ROLE:-api}"
case "$ROLE" in
  api|worker|scheduler|updater|mounter) ;;
  *)
    echo "restow: unknown ROLE '$ROLE' (expected: api | worker | scheduler | updater | mounter)" >&2
    exit 64
    ;;
esac
# The opt-in updater (compose profile `updater`, docs/UPDATING.md) ships inside the api
# package: it needs no database access and no migrations, and gets a process of its own.
if [ "$ROLE" = updater ]; then
  echo "restow: starting role 'updater'" >&2
  exec node /prod/api/dist/apps/api/src/updater/main.js
fi
# The opt-in mounter (compose profile `mounts`, docs/MOUNTS.md) adds NFS shares as Docker
# volumes; like the updater it lives in the api package and needs no database access.
if [ "$ROLE" = mounter ]; then
  echo "restow: starting role 'mounter'" >&2
  exec node /prod/api/dist/apps/api/src/mounter/main.js
fi
DIR="/prod/$ROLE"
# The emergency disk reserve (docs/DATABASE.md, "Disk full"): on a disk that is almost full the
# api frees it before anything else, so PostgreSQL, which restarts by itself, has room to start.
# Needs no database and never stops the start: a data volume that hangs (a network mount) gives
# up after 30 seconds and the start goes on.
if [ "$ROLE" = api ]; then
  timeout 30 node /prod/api/dist/apps/api/src/cli/bin.js disk-reserve guard || true
fi
# The api role applies database migrations (Drizzle migrations + RLS + the
# application and installation roles) as the database owner
# (DATABASE_MIGRATION_URL) before it serves. Idempotent; single-instance deploys
# only (a dedicated migrate job is the pattern once the api scales horizontally).
# The full build first checks the release against the installed licence key (read only,
# ee/api/src/license/startup-check.ts): a release a Business or Service Provider key does not
# cover stops here, before any migration, so the previous version can run again unchanged
# (docs/LICENSING.md, "Updates"). The Community build has no such file.
if [ "$ROLE" = api ] && [ -f "$DIR/dist/ee/api/src/license/startup-check.js" ]; then
  ( cd "$DIR" && node dist/ee/api/src/license/startup-check.js ) || { echo "restow: this version is not covered by the installed licence key; the database was not changed (see the message above)" >&2; exit 1; }
fi
if [ "$ROLE" = api ]; then
  echo "restow: applying database migrations" >&2
  ( cd "$DIR" && node -e "import('@restow/db/migrate').then(m=>m.migrateFromEnvironment()).then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1)})" ) || { echo "restow: migrations failed" >&2; exit 1; }
fi
echo "restow: starting role '$ROLE'" >&2
# Prefer the app's own "start" script (a plain `node ...` command; the runtime image has
# no pnpm); fall back to the built entrypoint. exec: the node process is the container's
# main process and receives the stop signal itself.
START="$(node -p "((require('$DIR/package.json').scripts) || {}).start || ''" 2>/dev/null || true)"
if [ -n "$START" ]; then
  cd "$DIR" && exec sh -c "exec $START"
else
  exec node "$DIR/dist/index.js"
fi
EOF
RUN chmod +x /usr/local/bin/restow-entrypoint

# The standalone restore tool (packages/cli): a restore from the storage format
# alone, with no server and no database. Run it from this image with
# `docker run --rm --entrypoint restow-restore -v <storage>:/data:ro <image> restore ...`.
COPY <<'EOF' /usr/local/bin/restow-restore
#!/bin/sh
exec node /prod/cli/dist/restow-restore.js "$@"
EOF
RUN chmod +x /usr/local/bin/restow-restore

# Maintenance commands for the operator (apps/api/src/cli), run in the api container
# with its configuration: `docker compose exec api restow help`, for example
# `docker compose exec api restow admin recover --email owner@example.com` when the
# last owner lost their passkey, authenticator app or password.
COPY <<'EOF' /usr/local/bin/restow
#!/bin/sh
exec node /prod/api/dist/apps/api/src/cli/bin.js "$@"
EOF
RUN chmod +x /usr/local/bin/restow

# The package managers of the Node image (npm, yarn, corepack and the pnpm it
# fetched) build the image but run nothing here: the entrypoint starts each role
# with node. They stay in the lower layers of the Node base image, but no longer
# in the file system, so the vulnerability scan (release smoke check 9) does not
# report the packages they bundle.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/corepack /usr/local/bin/pnpm /usr/local/bin/pnpx \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* /root/.cache/node /pnpm

# API serves HTTP on 3000 (health: /healthz, /readyz). Worker and scheduler
# expose no ports. The archive journal SMTP receiver (api role) listens on a
# configurable port (JOURNAL_SMTP_PORT) — publish it from compose when needed.
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/restow-entrypoint"]
LABEL org.opencontainers.image.vendor="IT Systeme Flores UG (haftungsbeschraenkt)" \
      org.opencontainers.image.source="https://github.com/restow-backup/restow" \
      org.opencontainers.image.documentation="https://github.com/restow-backup/restow/blob/main/README.md"

########################################
# runtime-community — the application image of the Community build
########################################
# Published as ghcr.io/restow-backup/restow-community (docs/CI.md). RESTOW_IMAGE_VARIANT
# tells the update check and the opt-in updater to stay on the Community images.
FROM runtime-base AS runtime-community
COPY --from=deploy-community /prod /prod
# Release tag, commit and release date of this build (CI: --build-arg RESTOW_VERSION=0.2.1,
# RESTOW_CREATED=<commit date of the tag>). GET /api/v1/status reports them and the opt-in
# update check compares against the version; the release date (RESTOW_RELEASED_AT) decides
# which releases a licence key with an update period covers (docs/LICENSING.md). Empty for
# local builds, which every key covers. Declared last so a new version does not rebuild
# the layers above it.
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
ENV RESTOW_VERSION=${RESTOW_VERSION} \
    RESTOW_REVISION=${RESTOW_REVISION} \
    RESTOW_RELEASED_AT=${RESTOW_CREATED} \
    RESTOW_IMAGE_VARIANT=community
LABEL org.opencontainers.image.title="Restow Community" \
      org.opencontainers.image.description="Self-hosted backup and archive for Microsoft 365 and IMAP: the api, worker and scheduler roles of one image (Community build: the Apache-2.0 core without the Business and Service Provider modules)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"

########################################
# runtime — the application image of the full build
########################################
# Published as ghcr.io/restow-backup/restow: the core plus the Business and Service
# Provider modules, locked until a license key is installed.
FROM runtime-base AS runtime
COPY --from=deploy /prod /prod
# The license of the Business and Service Provider modules this build contains.
COPY ee/LICENSE /usr/share/doc/restow/ee-LICENSE
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
ENV RESTOW_VERSION=${RESTOW_VERSION} \
    RESTOW_REVISION=${RESTOW_REVISION} \
    RESTOW_RELEASED_AT=${RESTOW_CREATED} \
    RESTOW_IMAGE_VARIANT=full
LABEL org.opencontainers.image.title="Restow" \
      org.opencontainers.image.description="Self-hosted backup and archive for Microsoft 365 and IMAP: the api, worker and scheduler roles of one image" \
      org.opencontainers.image.licenses="Apache-2.0 AND LicenseRef-Restow-Enterprise" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"

########################################
# lab — the recovery lab of the boot probe (ghcr.io/restow-backup/restow-lab)
########################################
# docs/BAREMETAL.md 12.3: boots tenants' restored systems in QEMU/KVM, so it is not the
# application image. It holds no database client, no key and no code of Restow but the lab's
# own files (apps/worker/src/lab; lab.test.ts refuses any other import). QEMU, OVMF, SeaBIOS and
# virt-firmware are Debian's packages, unmodified, from the snapshot of the recovery ISO; the
# list of what the stage installed is in /usr/share/doc/restow-lab/packages.txt, and every
# release attaches their Debian sources (scripts/docker/lab-sources.sh). The revocation list
# (DBX) of the firmware comes from microsoft/secureboot_objects at a pinned commit, each file
# with its SHA-256 (BSD-2-Clause-Patent; licenses/restow-lab-NOTICES.md).
FROM ${LAB_DEBIAN_IMAGE} AS lab
ARG LAB_SNAPSHOT=20261020T000000Z
ARG LAB_PACKAGES="qemu-system-x86 qemu-utils ovmf seabios python3-virt-firmware ca-certificates libstdc++6"
RUN set -eu; \
    rm -f /etc/apt/sources.list.d/debian.sources; \
    printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s/ trixie main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s/ trixie-security main\n' \
      "$LAB_SNAPSHOT" "$LAB_SNAPSHOT" >/etc/apt/sources.list; \
    dpkg-query -W -f '${Package}\n' | sort >/tmp/before; \
    apt-get update; \
    apt-get install -y --no-install-recommends $LAB_PACKAGES; \
    rm -rf /var/lib/apt/lists/*; \
    install -d /usr/share/doc/restow-lab; \
    dpkg-query -W -f '${Package} ${Version} ${source:Package} ${source:Version}\n' | sort \
      | awk 'NR==FNR { base[$1]=1; next } !($1 in base)' /tmp/before - >/usr/share/doc/restow-lab/packages.txt; \
    rm /tmp/before; \
    test -s /usr/share/doc/restow-lab/packages.txt; \
    test -f /usr/share/OVMF/OVMF_CODE_4M.secboot.fd; \
    test -f /usr/share/OVMF/OVMF_VARS_4M.ms.fd; \
    command -v virt-fw-vars qemu-system-x86_64 qemu-img
# The DBX: the last complete list signed with the KEK of 2011 and the newer one signed with the
# KEK of 2023 (the lab writes their union into the variable store), and the licence of both.
ADD --checksum=sha256:2089e3125e611376cb44326b5765674255443b2484f88de97251939d18055f68 \
    https://raw.githubusercontent.com/microsoft/secureboot_objects/3d762aecbaecd12402efd21ba89c8c7bd40da4bd/PostSignedObjects/DBX/amd64/DBXUpdate.bin \
    /usr/share/restow-lab/dbx/dbx-kek2011-amd64.bin
ADD --checksum=sha256:524c796ade42db0048b656f6cf3863832174ae7f58cad6986d1ccae1e3d3ecd1 \
    https://raw.githubusercontent.com/microsoft/secureboot_objects/3d762aecbaecd12402efd21ba89c8c7bd40da4bd/PostSignedObjects/SignedByKEK2023/dbx_x64.efiauth2 \
    /usr/share/restow-lab/dbx/dbx-kek2023-x64.efiauth2
ADD --checksum=sha256:840a8918b28ff140fa720bd3d1b4845a74047914d16883ea74df6977234845fb \
    https://raw.githubusercontent.com/microsoft/secureboot_objects/3d762aecbaecd12402efd21ba89c8c7bd40da4bd/License.txt \
    /usr/share/doc/restow-lab/secureboot_objects-LICENSE.txt
COPY --from=base /usr/local/bin/node /usr/local/bin/node
COPY --from=build-community /app/apps/worker/dist/apps/worker/src/lab/ /opt/restow-lab/
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md /usr/share/doc/restow/
COPY licenses/restow-lab-NOTICES.md /usr/share/doc/restow-lab/NOTICES.md
RUN set -eu; \
    find /opt/restow-lab \( -name '*.test.*' -o -name '*.map' -o -name '*.d.ts' \) -delete; \
    printf '{"type":"module","private":true}\n' >/opt/restow-lab/package.json; \
    test -f /opt/restow-lab/main.js; \
    chmod 0644 /usr/share/restow-lab/dbx/* /usr/share/doc/restow-lab/*; \
    groupadd --system --gid 10001 lab; \
    useradd --system --uid 10001 --gid 10001 --home-dir /var/lib/restow-lab --shell /usr/sbin/nologin lab; \
    install -d -o 10001 -g 10001 -m 0700 /var/lib/restow-lab; \
    node --version
USER 10001:10001
ENV NODE_ENV=production \
    RESTOW_LAB_DIR=/var/lib/restow-lab
ENTRYPOINT ["node", "/opt/restow-lab/main.js"]
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
ENV RESTOW_VERSION=${RESTOW_VERSION}
LABEL org.opencontainers.image.title="Restow recovery lab" \
      org.opencontainers.image.description="The recovery lab of Restow: boots restored whole machine backups in QEMU/KVM to prove they start (optional, compose profile recovery-lab)" \
      org.opencontainers.image.licenses="Apache-2.0 AND GPL-2.0-only AND LGPL-3.0-only AND BSD-2-Clause-Patent" \
      org.opencontainers.image.vendor="IT Systeme Flores UG (haftungsbeschraenkt)" \
      org.opencontainers.image.source="https://github.com/restow-backup/restow" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"

########################################
# store — the storage node's service restow-store (docs/STORAGE-NODE.md 8.1), its own image
########################################
# "Separate storage": the node keeps backup data on its own volume and enforces its locks
# itself, but the host of the container can still delete the volume, so Restow never calls
# it immutable (that is the appliance, N4). Hardened all the same: a static binary on an empty
# image (no shell, no package manager), the CA certificates for pairing with an instance over
# HTTPS, a user without rights (65532), the data volume the only thing it writes. The compose
# file deploy/storage-node/docker-compose.yml adds a read-only root, no capabilities and
# no-new-privileges. Built for the target architecture on the build platform (Go cross-compiles).
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS store-build
ARG RESTOW_VERSION=
ARG TARGETARCH
WORKDIR /src/agent
COPY agent/go.mod agent/go.sum /src/agent/
RUN --mount=type=cache,id=go-mod,target=/go/pkg/mod go mod download
COPY agent/ /src/agent/
RUN --mount=type=cache,id=go-mod,target=/go/pkg/mod \
    --mount=type=cache,id=go-build,target=/root/.cache/go-build \
    set -eu; \
    version="${RESTOW_VERSION#v}"; version="${version:-0.0.0-dev}"; \
    CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" go build -trimpath -buildvcs=false \
      -ldflags "-s -w -X github.com/restow-backup/restow/agent/internal/buildinfo.Version=${version}" \
      -o /out/restow-store ./cmd/restow-store

FROM --platform=$BUILDPLATFORM alpine:3.24 AS store-root
RUN set -eu; \
    apk add --no-cache ca-certificates; \
    mkdir -p /rootfs/etc/ssl/certs /rootfs/data /rootfs/usr/local/bin; \
    cp /etc/ssl/certs/ca-certificates.crt /rootfs/etc/ssl/certs/; \
    printf 'root:x:0:0:root:/:/sbin/nologin\nrestow-store:x:65532:65532:restow-store:/data:/sbin/nologin\n' > /rootfs/etc/passwd; \
    printf 'root:x:0:\nrestow-store:x:65532:\n' > /rootfs/etc/group; \
    chown 65532:65532 /rootfs/data; \
    chmod 0700 /rootfs/data

FROM scratch AS store
COPY --from=store-root /rootfs/ /
COPY --from=store-build /out/restow-store /usr/local/bin/restow-store
USER 65532:65532
ENV PATH=/usr/local/bin \
    RESTOW_STORE_ROOT=/data \
    RESTOW_STORE_DELIVERY=image
VOLUME /data
EXPOSE 8443
ENTRYPOINT ["/usr/local/bin/restow-store"]
CMD ["serve"]
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
LABEL org.opencontainers.image.title="Restow storage node" \
      org.opencontainers.image.description="restow-store, the storage node of Restow: keeps backup data on its own volume and enforces its locks itself (separate storage)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.vendor="IT Systeme Flores UG (haftungsbeschraenkt)" \
      org.opencontainers.image.source="https://github.com/restow-backup/restow" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"

########################################
# web-base — Caddy: serves the built SPA, terminates TLS and proxies /api to the api service
########################################
FROM caddy:2-alpine AS web-base
COPY Caddyfile /etc/caddy/Caddyfile
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md licenses/ /usr/share/doc/restow/
# The third-party notices as plain text for the browser (the settings' About box
# links to it); the Caddyfile serves /licenses/* as static files.
COPY THIRD_PARTY_NOTICES.md /srv/licenses/THIRD_PARTY_NOTICES.txt
LABEL org.opencontainers.image.vendor="IT Systeme Flores UG (haftungsbeschraenkt)" \
      org.opencontainers.image.source="https://github.com/restow-backup/restow" \
      org.opencontainers.image.documentation="https://github.com/restow-backup/restow/blob/main/README.md"

########################################
# web-community — the web edge of the Community build (ghcr.io/restow-backup/restow-web-community)
########################################
FROM web-base AS web-community
COPY --from=build-community /app/apps/web/dist /srv
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
LABEL org.opencontainers.image.title="Restow Community web edge" \
      org.opencontainers.image.description="Caddy edge of Restow: the built web interface, TLS and the /api reverse proxy (Community build: the Apache-2.0 core without the Business and Service Provider modules)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"

########################################
# web — the web edge of the full build (ghcr.io/restow-backup/restow-web)
########################################
# Kept the last stage: a build without --target builds this one, as before.
FROM web-base AS web
COPY --from=build /app/apps/web/dist /srv
COPY ee/LICENSE /usr/share/doc/restow/ee-LICENSE
ARG RESTOW_VERSION=
ARG RESTOW_REVISION=
ARG RESTOW_CREATED=
LABEL org.opencontainers.image.title="Restow web edge" \
      org.opencontainers.image.description="Caddy edge of Restow: the built web interface, TLS and the /api reverse proxy" \
      org.opencontainers.image.licenses="Apache-2.0 AND LicenseRef-Restow-Enterprise" \
      org.opencontainers.image.version="${RESTOW_VERSION}" \
      org.opencontainers.image.revision="${RESTOW_REVISION}" \
      org.opencontainers.image.created="${RESTOW_CREATED}"
