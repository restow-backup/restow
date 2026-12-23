# CI, release pipeline and release smoke

What runs on GitHub, what it needs, and how to run the release smoke on your own
machine. The pipeline uses `GITHUB_TOKEN` only: no personal access token, no
long-lived signing key. The one long-lived key, the endpoint agent's release signing
key, stays on the maintainer's machine: the release waits until it is used there
(agent/README.md, "Release signing").

## Workflows

| Workflow | Runs on | What it does |
| --- | --- | --- |
| `ci.yml` | every push to a branch, every pull request, and as part of the release | lint (biome), the `ee/` import guard, the former-name guard (no tracked file or path may name the product before its rename), the package file guard (`check-package-files.mjs`: no test file or test data folder in what a workspace package ships into the images) and the claims guard (`check-claims.mjs`: every claim of `docs/CLAIMS.md` names a test that carries its ID, see "Claims register"), all in `scripts/ci`, typecheck, unit and Postgres tests (with the pinned restic installed, the endpoint suites run it) and the guard that no Postgres suite was skipped, i18n completeness (every key of `en` in `de` and the other way round), full build, Docker build of all four images, full and Community (no push, see "Two build targets"), and of the recovery lab image (target `lab`: QEMU, qemu-img and virt-fw-vars start, the union of its DBX updates goes into a Secure Boot variable store, no server code but the lab's, its own user, the licence notices; `scripts/docker/lab-image.test.mjs` checks the stage and the compose service), and of the storage node image (target `store`: `restow-store` on an empty image, started read-only without capabilities and as its own user, it creates its identity and answers TLS 1.3), with a look inside (the self-test of `scripts/docker`, restic, `restow-restore`, the agent checksums, the license texts, no `@tutao/oxmsg` in the production trees, the OCI labels with each build's license, the variant marker, no `ee/` code in the Community images and no license signing code in any image), `pnpm audit` for high and critical advisories (with the documented exceptions, see "Audit exceptions"), dependency licenses (see "Dependency licenses and Dependabot"), gitleaks over the history (over the commits of a pull request; reviewed false positives in pushed commits are listed by fingerprint in `.gitleaksignore`), the Go agent in `agent/` (its own scripts: `agent/scripts/test.sh` with gofmt, go vet for the five targets, `go test -race` and ShellCheck; `integration.sh` against the real restic and an append-only REST server; `test-install.sh` for the install script; then `agent/build.sh` for linux and darwin on amd64 and arm64 and windows on amd64, the license check of all five restic binaries and the byte guard on the snapshot error texts in `restic.exe`; passes with a notice on a commit that has no `agent/`), the Go agent on a Windows runner (job `agent-windows`, `windows-2022`: gofmt, native `go vet` and the unit tests without the `unix` build tag, see docs/WINDOWS-AGENT.md section 3.5), shellcheck for every `*.sh`, the tests of the server install script (`deploy/install/test.sh`, see "Server install script") and of the demo reset (`deploy/demo/test.sh`: the default mode and the follow mode of `deploy/demo/reset.sh` against a stub docker), actionlint for the workflows; the recovery ISO (see "Recovery ISO": `recovery-scripts`, `recovery-paths`, `recovery-iso`, `recovery-iso-rebuild`, `recovery-iso-compare`, `recovery-e2e`) and `agent-root` (the Go tests as root on loop devices). The job **CI passed** is the one to require in branch protection; it counts a recovery ISO job that the path filter skipped as passed. |
| `release.yml` | a tag `v*` | see "Releasing" |
| `recovery-rebuild.yml` | a tag `recovery-v*` | rebuilds only the recovery ISO of a published release against a newer Debian snapshot; see "Recovery ISO rebuilds" |
| `recovery-nightly.yml` | nightly, on demand, and called by `release.yml` | the bare metal restore cases E1b and E3 to E10 in QEMU/KVM (all cases before a release) against the recovery ISO; see "Recovery ISO" |
| `smoke.yml` | nightly on `main`, and on demand | builds the images of both builds from the checkout and runs every smoke check, once per build; nothing is published |
| `contributor-checks.yml` | pull requests | CLA and DCO sign-off; the DCO job skips Dependabot's pull requests (its commits carry no sign-off; the CLA job allowlists it for the same reason) |

Every third-party action is pinned to a full commit SHA with its version in a
comment; every container image a step runs is pinned by digest. To update a pin,
look the SHA of the new tag up (`gh api repos/<owner>/<action>/git/ref/tags/<tag>`)
and change both the SHA and the comment.

## Claims register

`docs/CLAIMS.md` (in German) lists what Restow says about its own behaviour: one entry per
claim with a stable ID, the place where it is stated, the tests that prove it, what those
tests run against (a simulator or the real system, and in which job) and its state.
`scripts/ci/check-claims.mjs` runs with `pnpm lint` and fails when

- a claim names no test, a named test file does not exist or does not carry the claim's ID;
- a test carries an ID the register does not know, or carries one and is not named there;
- an ID sits on a skipped test (`it.skip`, `it.todo`): a test that does not run proves nothing;
- an entry is malformed (a field missing, an unknown state, an ID used twice).

A test carries an ID in its title for vitest and `node:test` (`[READY-001]`), in a comment
`// claim: READY-001` directly above the test function for Go, and in a comment
`# claim: READY-001` for shell and PowerShell scripts, the smoke checks and the workflows.

Two states pass with a warning, printed with their count on every run (and as a warning
annotation on GitHub): `Abweichung`, a claim the product does not keep, whose failing
expectation stays in the suite parked with `it.fails` (the suite turns red the day the
product keeps the claim and the entry still says otherwise), and `nur behauptet`, a claim
no test can be written for, with the reason. Do not change a claim to fit the code, and do
not weaken a test: park it and report the deviation.

The self-test is `scripts/ci/check-claims.test.mjs` (the job **Unit and Postgres tests** runs
it with the other `scripts/ci/*.test.mjs`, also against the real register).

## Postgres suites

The job **Unit and Postgres tests** runs every Postgres suite against the service container
`postgres:16-alpine` (`RESTOW_TEST_DATABASE_URL`). That server offers no TLS, so the suite that
proves the server probe's encrypted path (`packages/core/src/databases/probe/postgres.pg.test.ts`:
TLS before the sign-in, SCRAM, the facts, the rights matrix, the health check with the pinned
certificate) needs a second one: the step "Start a PostgreSQL with TLS" runs
`scripts/ci/start-postgres-tls.sh`, which

- makes a throwaway self-signed certificate (two days, nothing secret leaves the job);
- starts the same image with `ssl = on` on port 5432 of the container's own address (the suite
  recognises the engine from the host alone, so no other port), copying the key into place for
  the `postgres` user first;
- waits until it answers over TCP, fails when `SHOW ssl` is not `on`, and writes
  `RESTOW_TEST_DATABASE_TLS_URL` to `$GITHUB_ENV`.

The suite skips itself without `RESTOW_TEST_DATABASE_TLS_URL`; the Postgres guard
(`pnpm test:pg-guard`, `scripts/ci/assert-pg-suites.mjs`) then fails the job: it asks for the
variable as soon as a Postgres test file reads it, besides `RESTOW_TEST_DATABASE_URL` for all of
them, and fails on every skipped Postgres test. Locally, point the variable at any PostgreSQL 16
with `ssl = on` on port 5432 (for example the one `RESTOW_TEST_DATABASE_URL` names, if it has a
certificate), or run the script with Docker.

### MySQL and MariaDB suites

The D4 suites (`apps/worker/src/databases/mysql-runs.pg.test.ts`, and the agent's
`agent/internal/dbrun/mysql_run_pg_test.go` when run by hand) run against real servers with TLS.
The step "Start MySQL and MariaDB with TLS" runs `scripts/ci/start-mysql-tls.sh`, which starts
MySQL 8.4 and 8.0 and MariaDB 11.8 and 10.6, each in its own container with a throwaway
self-signed certificate (the key copied into place for the `mysql` user), on port 3306 of its
own address, waits until a connection that requires TLS gets a cipher, and writes
`RESTOW_TEST_MYSQL_URL`, `RESTOW_TEST_MYSQL80_URL`, `RESTOW_TEST_MARIADB_URL` and
`RESTOW_TEST_MARIADB106_URL` (as root) to `$GITHUB_ENV`. "Install the MySQL and MariaDB client
programs" (`scripts/ci/install-mysql-tools.sh`) puts the MySQL 8.4 archive the Dockerfile pins
(SHA-256 and Oracle's signature) into `/opt/mysql` and the MariaDB client of the runner's
distribution on the runner. The Postgres guard asks for each of the four variables as soon as a
Postgres test file reads it. Locally, run the script with the servers wanted
(`scripts/ci/start-mysql-tls.sh mysql84 mariadb118`) and export the lines it prints.

## Dependency licenses and Dependabot

The job **Dependency licenses** of `ci.yml` installs the workspace and runs
`scripts/ci/check-licenses.mjs`: every production dependency against the allowlist in
`scripts/ci/license-policy.json`. It fails on GPL, LGPL, AGPL, SSPL, EUPL and on any
license the policy does not know, and names the packages. The dependencies of the `ee/`
workspaces must in addition be free of any copyleft (MPL is not allowed there either),
and the `license` field of every `package.json` is checked (`Apache-2.0` for the core,
`SEE LICENSE IN ../LICENSE` for `ee/`). The same job runs `scripts/ci/check-go-deps.mjs`
(the Go agent may not depend on any third-party Go module: `go list` over the module
graph and the packages of all five targets) and fails when `THIRD_PARTY_NOTICES.md` or
`agent/THIRD_PARTY_NOTICES.txt` (the notices that ship with the agent to every machine) is
not what `scripts/third-party-notices.mjs` generates.

The restic binary Restow redistributes is a statically linked Go program with 79 or 80
third-party modules per target, 82 over all five (restic 0.19.1: the Windows binary has
three modules of its own and lacks FUSE and xattr). Their licenses are checked one by one through the
section `redistributedBinaries` of the policy: each needs a license of the allowlist without
copyleft, or a named exception for that binary. The only exception is MPL-2.0 for
`github.com/hashicorp/golang-lru/v2` (unmodified; its notices entry says where its source
is); it allows nothing for Restow's own dependencies and nothing in `ee/`, and an exception
no module needs any more fails the check. The license and NOTICE files of these modules are
vendored in `licenses/restic-deps/`: `node scripts/restic-licenses.mjs vendor
agent/dist/*/restic*` (maintainer, once per restic pin: reads the module lists from the
binaries' build information and vendors their union, a module of only some targets with
`targets` in `modules.json`, fetches each module through the Go module proxy, checks it
against the hash in the binary) and `... check` (CI, in the agent job against the five
freshly fetched binaries, `restic.exe` included: every module of a binary is vendored at
its version and hash, every module vendored for its target is in it; no Go, no network). A new restic pin therefore needs `vendor`, a review of the diff in
`licenses/restic-deps/`, then `node scripts/third-party-notices.mjs`; CI fails until both
are done.

Dependabot (`.github/dependabot.yml`) opens version updates weekly (Monday 06:00
Europe/Berlin) for the pnpm workspace, the Go module of the agent, the GitHub Actions
and the Dockerfiles (the product image, the updater test stubs). Patch and minor
updates arrive grouped, with a low limit of open pull requests: better-auth with its
passkey plugin, the TanStack packages, then development and production dependencies;
all actions in one group, all images in one group. Major versions of Node and
PostgreSQL (and of `@types/node`) are ignored: they are decisions, not updates. Known
major migrations (vite with @vitejs/plugin-react, vitest, intl-messageformat) are
ignored too and done by hand, one at a time. The demo's Dovecot image has its own
entry that never moves the Alpine base automatically: its `dovecot.conf` is Dovecot 2.3
syntax, so the base moves by hand together with a config check and a demo rebuild.

Every Dependabot pull request runs the normal CI (once: pushes to `dependabot/**`
branches are skipped, the pull request run covers them), including the license check
and the audit. The pull requests are a to-do signal, not something to merge: their
commits carry no DCO sign-off and they do not regenerate `THIRD_PARTY_NOTICES.md`. The
update is redone in the development tree (followed by
`node scripts/third-party-notices.mjs`), tested, shipped with the next release, and the
bot pull request is closed. Updated by hand: the images pinned by digest in `ci.yml`
(gitleaks, actionlint), the Go and restic pins in `agent/tools.env`, and
`scripts/smoke/e2e` (playwright-core must match the pinned Playwright image).

## Audit exceptions

`pnpm audit --audit-level high` runs in the CI (job **Dependency audit**) and in release smoke
check 9. An advisory may be left out of it (`pnpm.auditConfig.ignoreGhsas` in the root
`package.json`) only when no fixed version exists and the affected package does not run in
production. Each exception has a row here; `scripts/ci/check-audit-exceptions.mjs` (in the same
job) fails when the configuration and this table differ, and as soon as the advisory database
lists a fixed version: then the dependency is updated and the exception removed. If the database
cannot be reached, the guard warns and passes.

| Advisory | Package | Why it does not count |
|---|---|---|
| `GHSA-fc5q-39xc-vjpf` | picomatch ≤ 4.0.7 (ReDoS with crafted glob patterns) | Reached only through the test runner vitest and its bundler vite. `better-auth` names vitest as an optional peer for its test helpers, and `.npmrc` installs peers, so the lockfile shows it under `apps/api`; no Restow code and no production package calls it. `scripts/docker/deploy-prod.sh` removes vitest, vite, picomatch, tinyglobby and fdir from the production trees and stops the build if one is left. No fixed version exists yet. |

## Two build targets

Every release has two builds of the same commit, each with an application image and a
web image:

| Build | Images | Dockerfile targets | Contains | `org.opencontainers.image.licenses` |
| --- | --- | --- | --- | --- |
| full | `ghcr.io/restow-backup/restow`, `ghcr.io/restow-backup/restow-web` | `runtime`, `web` | the core plus the Business and Service Provider modules under `ee/`, locked until a license key is installed | `Apache-2.0 AND LicenseRef-Restow-Enterprise` |
| Community | `ghcr.io/restow-backup/restow-community`, `ghcr.io/restow-backup/restow-web-community` | `runtime-community`, `web-community` | the Apache-2.0 core only, no `ee/` code at all | `Apache-2.0` |

Why these names: the full build keeps the names it always had, so existing
installations, the defaults of the opt-in updater (`RESTOW_UPDATER_IMAGE_REPOSITORY`),
the release compose file and every guide keep working unchanged. The Community build
gets the suffix `-community`, which says in the image name itself that it is the
Apache-2.0-only variant; nobody pulls it by accident, and nobody has to read labels to
know what is inside. Both builds carry the same tags (`:<version>`, `:beta`, from 1.0
also `:MAJOR.MINOR`, `:MAJOR`, `:latest`).

How the Dockerfile builds them without copying stages: `install` (the whole workspace
and `pnpm install --frozen-lockfile`) is shared; `build` compiles it as it is,
`build-community` first runs `scripts/docker/strip-ee.mjs` and then compiles. `deploy`
and `deploy-community` both run `scripts/docker/deploy-prod.sh` (the `pnpm deploy` of
each role, the pruning of what never runs in production, the checks below);
`runtime-base` and `web-base` hold everything the final images share, and the four
final stages differ only in where `/prod` or the web bundle comes from, their labels
and their environment. `web` stays the last stage, so a build without `--target`
builds what it always did.

`scripts/docker/strip-ee.mjs` turns the workspace into the Community build: every
designated loader (`ALLOWED_LOADERS` of `scripts/ci/check-ee-boundary.mjs`:
`apps/api/src/ee.ts`, `apps/worker/src/ee.ts`, `apps/web/src/features/ee.ts`) becomes an
empty module (`export {};` with a comment), the Tailwind `@source` line for `ee/` leaves
`apps/web/src/index.css`, and `ee/` is deleted. It checks everything before it changes
anything and stops, leaving the tree as it was, when a loader is missing (a renamed
loader must be renamed in `ALLOWED_LOADERS` too, so it can never ship `ee/` code
unnoticed), when any other file of `apps/` or `packages/` imports from `ee/`, or when a
stylesheet reaches `ee/` in a way it cannot remove (an `@import`). Afterwards it checks
the result again. It runs after `pnpm install`, which therefore stays shared; a frozen
install of the workspace without `ee/` works as well (pnpm ignores the lockfile entries
of the missing `ee/*` workspaces), and nothing of the core depends on an `ee/` package,
so `pnpm deploy` of the core apps never takes one along. Its tests, and a run against
the real workspace that fails when a loader moves, are `scripts/docker/strip-ee.test.mjs`.

The application image carries `RESTOW_REVISION` (the commit; `GET /api/v1/status`
reports it) and `RESTOW_IMAGE_VARIANT` (`full` or `community`). The update check reads
the image digests of its own build from the release notes, and the opt-in updater,
which runs from an image of the same build, pulls the images of that build (or, in
source mode, builds its two targets) unless `RESTOW_UPDATER_IMAGE_REPOSITORY` and
`RESTOW_UPDATER_WEB_IMAGE_REPOSITORY` name other repositories (docs/UPDATING.md). Every
image carries `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md` and `licenses/*` in
`/usr/share/doc/restow/`, the full images also `ee/LICENSE` as `ee-LICENSE`; both web
images serve the third-party notices as text at `/licenses/THIRD_PARTY_NOTICES.txt`.

Build them locally, for this machine's architecture:

```sh
docker buildx build --target runtime -t restow:local --load .
docker buildx build --target web -t restow-web:local --load .
docker buildx build --target runtime-community -t restow-community:local --load .
docker buildx build --target web-community -t restow-web-community:local --load .
```

### Image assertions

`scripts/docker/check-image-tree.mjs` looks into the built trees. The Dockerfile runs it
on `/prod` in both deploy stages and on the web bundle in both build stages, so an image
that breaks a rule is never built; CI (`docker` job) and smoke check 1 run it again on
the finished images (inside the application image, on the copied `/srv` of the web
image).

- **No license signing code in any image.** The product only verifies license keys;
  keys are issued elsewhere, and the private key never enters this repository (the
  former issuer, `packages/core/src/license/cli.ts` and `issue.ts`, is gone). Flagged
  in first-party code (everything outside `node_modules` plus the workspace packages
  `@restow/*` in it): the names `signLicenseToken`, `issueLicenseToken`,
  `generateLicenseSigningKeyPair`, `runLicenseCli`, `LICENSE_CLI_USAGE` (the former
  issuer), `createTestLicenseSigner` (the test signer's export), `license-signing.key`,
  the generation of an Ed25519 key pair (the key type of license keys), and files named
  like a key generator
  (`*keygen*`), `license/cli.js`, `license/issue.js` or `test-signer.*`. Third-party
  packages are not searched for these names (React lists the HTML element `<keygen>`,
  TLS libraries create key pairs), and neither `createPrivateKey` nor key pair
  generation in general is flagged: the product reads the Entra certificate and the
  journal receiver's TLS key with the first, and comments of `ee/licensing` name the
  test signer's file, which is why file names are matched, not mentions.
- **No `ee/` code in the Community images**: no first-party directory named `ee` (the
  api and the worker compile `ee/` into `dist/ee`), no `@restow/ee-*` package, no
  relative import or source map path into `ee/`. The Community web bundle is built from
  a tree without `ee/` and is checked the same way.
- **The `ee/` modules in the full images**: `/prod/api` and `/prod/worker` must hold
  them (`--require-ee`), so a full image can never ship without them unnoticed.
- **No tests and no sources in any image**: the image runs the compiled `dist` of each
  package, so first-party test files (`*.test.*`, compiled ones and their source maps
  included), test folders (`testing`, `testdata`, `fixtures`, `__tests__`,
  `__snapshots__`, `test-results`) and TypeScript sources (`*.ts`, `*.tsx`) fail the
  check; `*.d.ts` declarations are allowed. A failing check prints at most 50 findings
  and the number of the others. The `files` list of each deployed package keeps these
  files out in the first place, and `scripts/ci/check-package-files.mjs` (part of
  `pnpm lint`) checks those lists for `apps/api`, `apps/worker`, `apps/scheduler`,
  `packages/core`, `packages/cli` and `packages/i18n`; `.dockerignore` keeps local
  `test-results` folders out of the build context.

## Releasing

1. On `main`: set the version in `package.json` (and the workspace packages) and
   `DEFAULT_VERSION` in `deploy/install/install.sh`, write
   the `CHANGELOG.md` section `## [X.Y.Z] - YYYY-MM-DD` with every section of
   `docs/releases/TEMPLATE.md` and a real date. Optionally run the smoke first:
   `pnpm smoke` locally, or **Actions > Smoke > Run workflow**, and summarise it in
   the Verification section.
2. Tag the commit on `main`, annotated and signed, and push the tag:
   `git tag -s vX.Y.Z -m "Restow X.Y.Z" && git push origin vX.Y.Z`. `git tag -a` makes
   an annotated tag without a signature: GitHub reports it as `unsigned`. To have GitHub
   show the tag as verified, the signing key must be added to the maintainer's GitHub
   account as a *signing* key (an authentication key does not count) and the tagger
   e-mail (`git config user.email`) must be a verified address of that account.
3. `release.yml` then runs, in this order:
   - **verify**: the tag is annotated, its commit is on `main`, `package.json` has the
     same version, `CHANGELOG.md` has that version with a real date and all required
     sections (`scripts/ci/check-release.mjs`), `deploy/install/install.sh` installs that
     version by default (`DEFAULT_VERSION`), and `agent/` exists. A tag signature GitHub
     cannot verify is a warning by default and names the reason GitHub reports: the tag
     carries no signature (`unsigned`: create it with `git tag -s`), or it is signed but
     GitHub cannot match it (`unknown_key`, `not_signing_key`, `no_user`,
     `unverified_email`, `bad_email` and others: add the key as a signing key, verify
     the tagger e-mail). With the repository variable `REQUIRE_SIGNED_TAGS` set to
     `true` ("Repository variables") it is an error and the release stops here.
   - **ci**: the whole of `ci.yml` on the tagged commit.
   - **agent**: builds the endpoint agent for every target as the release version
     (`agent/build.sh` allows that because `agent/release-signing.pub` holds the
     maintainer's release key, fingerprint
     `SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o`; it refuses a checkout where
     the file is only a placeholder) and keeps it as the artifact `agent-dist`.
   - **agent-windows-check** (`windows-2022`): the Windows files of that build match
     their `SHA256SUMS` (`Get-FileHash`), `restow-agent.exe version --short` is the
     release version and `restic.exe version` the pinned restic. Nothing that does not
     start on Windows gets signed.
   - **recovery-iso** and **recovery-iso-rebuild**: the recovery ISO from the
     `linux-amd64` folder of that build, on `ubuntu-24.04` and again on `ubuntu-22.04`
     with another time zone and umask; the first also checks the image and writes the
     firmware licences and the source bundle (see "Recovery ISO").
   - **recovery-e2e-full**: every restore case of `recovery-nightly.yml` against that ISO.
   - **node-uki**, **node-uki-signature**, **node-iso**, **node-iso-rebuild**: only when
     `integrations/storage-node/secureboot.crt` is committed at the tag (the job `verify`
     says so). `node-uki` builds the storage node appliance with its kernel image unsigned
     and puts it on the draft as `restow-node_<v>_amd64-unsigned.efi`;
     `node-uki-signature` (environment `agent-release-signing`) waits until the maintainer
     rebuilt it (`scripts/release/rebuild-iso.sh`) and ran `sign-agent.sh vX.Y.Z --uki
     --uki-sha256 <SHA-256>`, then attaches the detached signature from the draft and
     checks it against the committed certificate; `node-iso` builds the installer ISO with
     it, runs `test/boot.sh` and `test/install.sh` (under Secure Boot with the committed
     certificate as MOK), and `node-iso-rebuild` builds it again on `ubuntu-22.04` with
     another time zone and umask (agent/README.md, "The storage node's Secure Boot key").
   - **agent-sums**: only after that check, adds `<sha256>  recovery/restow-recovery_<v>_amd64.iso`
     to the checksum list when both ISO builds have the same SHA-256 (it fails otherwise),
     and likewise `<sha256>  node/restow-node-installer_<v>_amd64.iso` with a storage node,
     puts the list on a **draft** release as `agent-SHA256SUMS` (and hands it to the
     signature job as `agent-dist-sums`) and asks for the signature, naming the SHA-256 of
     `restow-agent.exe` and `restic.exe` and reminding of the Defender submission
     (maintainer step, see docs/WINDOWS-AGENT.md section 15).
   - **agent-signature** (environment `agent-release-signing`): waits until the
     maintainer rebuilt the recovery ISO from the tag on a Linux amd64 Docker host of their
     own (`scripts/release/rebuild-iso.sh vX.Y.Z` in a clone at the tag: it takes this
     run's agent build, checks it against the draft's list, builds and compares, and
     prints the SHA-256) and ran
     `scripts/release/sign-agent.sh vX.Y.Z --key <private key> --iso-sha256 <that SHA-256>`
     (or `--iso <rebuilt ISO>`) on the signing machine (it refuses when the rebuilt ISO's
     SHA-256 differs from the line) (it signs `agent-SHA256SUMS`, checks the signature against the
     committed public key, uploads `agent-SHA256SUMS.sig` and approves this job); then
     checks that the signature covers exactly this build. The script runs from any
     directory and needs no clone: without a clone that has the tag it reads the tag and
     the public key from GitHub (`--repo owner/name`, default `restow-backup/restow`).
   - **build** (amd64 and arm64, each on a native runner): all four images, with the
     signed agent (the Dockerfile checks the signature once more):
     `ghcr.io/<owner>/restow` (api, worker, scheduler, restic, agent downloads,
     `restow-restore`) and `ghcr.io/<owner>/restow-web` (Caddy edge and web interface)
     of the full build, `ghcr.io/<owner>/restow-community` and
     `ghcr.io/<owner>/restow-web-community` of the Community build ("Two build
     targets"), and the two images of the public demo, `ghcr.io/<owner>/restow-demo-seed`
     (target `demo-seed`) and `ghcr.io/<owner>/restow-demo-dovecot`
     (`deploy/demo/dovecot`), which the demo host pulls in follow mode
     (`deploy/demo/README.md`, "Following the releases"), and on amd64 only the recovery
     lab `ghcr.io/<owner>/restow-lab` (target `lab`, docs/BAREMETAL.md 12.3: Debian's QEMU,
     OVMF, SeaBIOS and virt-firmware from the recovery ISO's snapshot, the DBX pinned by
     SHA-256, the lab's own files), and on both architectures the storage node
     `ghcr.io/<owner>/restow-store` (target `store`, docs/STORAGE-NODE.md 8.1, run on a machine of its
     own with `deploy/storage-node/docker-compose.yml`); all pushed **by digest and untagged**. The demo images are no part of an installation and not smoke-tested;
     the demo's reset checks that all four images it runs carry the same release version.
   - **release-smoke** (amd64 and arm64, full and Community): the smoke checks against
     exactly those digests, `--variant community` for the Community images. It gates
     the release: nothing below runs unless all four runs pass.
   - **publish**: checks the agent signature on the draft once more, then the tags (one
     multi-arch manifest per image, the demo images with the same tags), the cosign
     signatures of all eight images (the recovery lab with one platform), an SBOM per image
     and architecture, the Debian sources of the recovery lab image
     (`restow-lab_<version>_sources.tar` and `.txt`, `scripts/docker/lab-sources.sh`), the
     source code of the MySQL and MariaDB client programs in the application images
     (`restow-db-clients_<version>_sources.tar` and `.txt`, `scripts/docker/db-client-sources.sh`,
     GPL-2.0), and publishes the draft release.
4. Docker tags (`scripts/ci/release-lib.mjs`): `0.x.y` gets
   `:<version>` and `:beta`; from 1.0.0 a stable release gets `:<version>`, `:MAJOR.MINOR`,
   `:MAJOR` and `:latest`; a pre-release (`-rc.N`) gets only `:<version>`. A 0.x release is
   a normal GitHub release (not marked "pre-release"), so `releases/latest` and the opt-in
   update check find it.
5. The GitHub release carries the notes (the `CHANGELOG.md` section, with the Verification
   section completed from the full build's smoke report and a line with the verdicts of
   the Community runs; then the four images, their four digest lines
   `restow:`, `restow-web:`, `restow-community:`, `restow-web-community:`, which the
   update check and the opt-in updater read, the cosign commands, and a line naming the two
   demo images), and these files:
   `smoke-report.md` (amd64) and `smoke-report-arm64.md`, `smoke-report-community.md`
   and `smoke-report-community-arm64.md`, `SHA256SUMS` (every file the publish job attaches;
   `agent-SHA256SUMS` and its signature are on the draft already and not listed) with
   `SHA256SUMS.sigstore.json` (keyless cosign signature of that file), the agent binaries
   `restow-agent_<version>_<os>-<arch>` for linux and darwin on amd64 and arm64 with their
   license notices `restow-agent-THIRD_PARTY_NOTICES.txt`,
   `agent-SHA256SUMS` with the maintainer's signature `agent-SHA256SUMS.sig`, the SBOMs
   (`<image>-<version>-linux-<arch>.spdx.json` for `restow`, `restow-web`,
   `restow-community`, `restow-web-community`, `restow-demo-seed`,
   `restow-demo-dovecot` and `restow-lab` (amd64), SPDX, also attached to the images as
   cosign attestations), `docker-compose.yml` and `env.example` of the release stack
   (`deploy/release/`), and the server install script `install.sh`
   (`deploy/install/install.sh`) with `install.sh.sha256`.

Verify an image (the same command for `restow-web`, `restow-community` and
`restow-web-community`):

```sh
cosign verify ghcr.io/restow-backup/restow:0.2.1 \
  --certificate-identity-regexp '^https://github.com/restow-backup/restow/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

A failed run leaves untagged digests in the registry and a draft release at most; fix the cause and
run it again (re-run the workflow, or delete and push the tag again; a published tag is
never moved: a hotfix is a new PATCH release with its own smoke run).

## Recovery ISO

The build recipe of the recovery ISO is the separate work `integrations/recovery`
(GPL-3.0-or-later, docs/BAREMETAL.md 8). Its jobs in `ci.yml`:

| Job | What it does |
| --- | --- |
| `recovery-scripts` | always: `integrations/recovery/test/unit.sh` (lock and list compare, the forbidden apt options, the split names of the source bundle, the secret scan on fixtures, the refusals of `build.sh`, the boot menus, the unit) and shellcheck of the hooks and `auto/config` (the `*.sh` files are in `shellcheck`) |
| `storage-node-hardening` | always: `integrations/storage-node/test/unit.sh` (systemd verifies the appliance's units and scores the sandbox of the service and of the disk care, the masks, the kernel settings, AppArmor parses the profiles) and, as root, `nft -c` on the firewall rules of `restow-node-console` |
| `storage-node-image` | when `integrations/storage-node/**` or `agent/**` changed (always on a new branch): `integrations/storage-node/build.sh` builds the appliance image and its installer ISO in the pinned container (with a throwaway Secure Boot key), `test/boot.sh` starts it in QEMU/KVM with OVMF (the pool made at the console, a restart through shim, systemd-boot and the UKI, a restart with one disk missing), `test/secureboot.sh` under Secure Boot with Microsoft's keys (a UKI signed with a throwaway key enrolled as MOK starts, the unsigned UKI is refused), and `test/install.sh`: the installer ISO under Secure Boot, with the key enrolled (the installed node starts from its disk) and without (MokManager asks to enrol it); the serial consoles and screen pictures are kept when it fails |
| `recovery-paths` | whether anything of the ISO changed: `integrations/recovery/**`, `agent/**`, `scripts/recovery-e2e/**`, the release stack's `deploy/release/docker-compose.yml` (the end-to-end tests start it), the recovery lab or the recovery API; always on a call from the release, a new branch or by hand. Without entries in `packages.lock` nothing is built (a warning says so) |
| `recovery-iso` | `ubuntu-24.04`: `build.sh` from the `linux-amd64` agent of this commit (artifact `agent-dist-linux-amd64`), then `sources.sh --check` (every package of the lock resolves to a source package the snapshot offers, from main, non-free-firmware and the security archive; the release's source bundle needs exactly that), then `test/check-image.sh` (firmware list, the `ice` DDP package, every program of `restow-agent recover --list-tools`, the version, the BIOS and UEFI boot entries, under 900 MiB, the keyboard layouts, no auto-activation files, `no-secrets.sh`), then `scripts/recovery-e2e/no-autoactivation.mjs` in QEMU/KVM (the ISO prepares a second disk with md RAID1, a volume group and swap, then starts normally and runs `test/no-autoactivation.sh`; the job fails when anything of it is active); `permissions: contents: read`, no secrets |
| `recovery-iso-rebuild` | the same build on `ubuntu-22.04` with another `TZ` and `umask` |
| `recovery-iso-compare` | the SHA-256 of both builds must be equal; otherwise `diffoscope` and a failure |
| `recovery-e2e` | one job per case, side by side (matrix): E1 and E2, and the boot probes P1 (green) and P2 (red, the emergency target) with the recovery lab's container built from this commit (`scripts/recovery-e2e/run.mjs --cases <case>`; artifact `recovery-e2e-logs-<case>`), with KVM through a udev rule; the serial logs and the lab's log as an artifact; also when the lab's paths change (`apps/worker/src/lab/`, the lab API and the planning) |

The first `packages.lock` comes from **Actions > CI > Run workflow** with `update-lock`:
`recovery-iso` keeps the lock it wrote as the artifact `recovery-packages-lock`; review its
diff and commit it as `integrations/recovery/packages.lock`. Do the same, by hand, whenever
`snapshot.env` moves to a new snapshot time (each release). Until two builds of a commit were
equal, the ISO is not reproducible and no release lists it.

An installation fetches the ISO of its own release itself (the worker, queue
`endpoint-recovery-iso`, into the data volume; docs/BAREMETAL.md 26.13): the release's
`agent-SHA256SUMS` and the ISO from the GitHub release, one download per installation and
release, served to the tenant administrators from the instance; the GitHub link stays the
fallback. Newer rebuilds of the ISO come from `recovery-rebuild.yml` ("Recovery ISO rebuilds").

`recovery-nightly.yml` runs E1b and E3 to E10 every night (each case its own job, at most four
at a time), builds the agent and the ISO of the default branch first, and is called by the
release with the release's ISO and every case except the cloud image cases (E3, E4, E5, E6b):
`run.mjs` cannot build those source machines yet (download, cloud-init seed and layout steps are
missing), so `nightly` and `all` leave them out until they can (`selectCases`, cases.mjs); named by
id they still run and fail with that explanation. Their images are pinned in
`scripts/recovery-e2e/images.json` (vendor checksum files, checked against the signatures).

## Recovery ISO rebuilds

The recovery ISO of a release is built from one fixed Debian snapshot (`snapshot.env`). To ship
its security updates without a new Restow release, the maintainer rebuilds only the ISO of an
existing release against a newer snapshot (docs/BAREMETAL.md 26.13):

1. Branch from the release tag (`git switch -c recovery/0.5.0 v0.5.0`), set the new
   `SNAPSHOT_TIMESTAMP` (and, when the image changed, `DEBIAN_IMAGE_DIGEST`) in
   `integrations/recovery/snapshot.env`, and write the new `packages.lock` with
   **Actions > CI > Run workflow** and `update-lock` on that branch (as for a release). Review
   the lock's diff (security updates only) and commit both files. Nothing else may change.
2. Tag the commit, annotated and signed, with the release version and the next rebuild number:
   `git tag -s recovery-v0.5.0.1 -m "Restow 0.5.0 recovery ISO, rebuild 1"`, then push the tag.
   The numbers start at 1 and leave no gap; a release has at most 999 rebuilds.
3. `recovery-rebuild.yml` runs:
   - **verify**: the tag is `recovery-v<version>.<n>` and annotated (its signature as in
     **verify** of `release.yml`, `REQUIRE_SIGNED_TAGS`), the release `v<version>` is published
     and its `agent-SHA256SUMS` carries a valid signature of `agent/release-signing.pub` at
     `v<version>` and lists the release's ISO, the tree of the tag differs from `v<version>`
     only in `integrations/recovery/snapshot.env` and `packages.lock` with a newer
     `SNAPSHOT_TIMESTAMP`, rebuild `n-1` is published (for `n > 1`) and `n` is not.
   - **agent**: `linux-amd64` of the release's published image (`ghcr.io/<owner>/restow:<version>`,
     `/srv/agent/<version>/linux-amd64`), every file checked against the signed
     `agent-SHA256SUMS`, `restow-agent version --short` equal to the version.
   - **recovery-iso**, **recovery-iso-rebuild**: `integrations/recovery/build.sh --rebuild <n>`
     twice, as in the release (image checks, firmware licences and source bundle in the first);
     the files are named `restow-recovery_<version>.<n>_*`.
   - **recovery-e2e-full**: every case of `recovery-nightly.yml` against the rebuilt ISO.
   - **sums**: both builds equal, then `recovery-SHA256SUMS` with exactly two lines,
     `<sha256>  recovery/restow-recovery_<version>.<n>_amd64.iso` and
     `<sha256 of agent-SHA256SUMS of v<version>>  release/agent-SHA256SUMS`, on a **draft**
     release `recovery-v<version>.<n>`.
   - **signature** (environment `agent-release-signing`): waits until the maintainer rebuilt the
     ISO from the tag on a Docker host of their own (`integrations/recovery/build.sh --agent-dist
     <linux-amd64 of the release> --version <version> --rebuild <n> --out <dir>`) and ran
     `scripts/release/sign-agent.sh recovery-v<version>.<n> --key <private key> --iso <rebuilt ISO>`.
     The script refuses any other content of `recovery-SHA256SUMS`, checks the release's signed
     `agent-SHA256SUMS` and the binding line, compares the ISO, signs with the same key in the
     same namespace (`restow-agent-release`), uploads `recovery-SHA256SUMS.sig` and approves
     the job. The key never enters CI.
   - **publish**: the ISO (checked against the signed list), its firmware licences and source
     bundle on the release, never marked as the latest release (`--latest=false`), a
     pre-release when `v<version>` is one.

Instances of `<version>` ask for `recovery-v<version>.1`, `.2`, … until the first that does not
exist, take a rebuild only when `recovery-SHA256SUMS` verifies against the release key they ship
and its `release/agent-SHA256SUMS` line is the SHA-256 of their own signed checksums, and
download the newest one once (docs/BAREMETAL.md 26.13). A rebuild for another release names
another checksum list and is never taken; the updater and `previous-release.mjs` ignore these
tags (they are no `v*` tags).

## Server install script

`deploy/install/install.sh` installs the release stack on a dedicated Linux VM (README.md,
"Install with the script"). It is published unchanged as a release asset, listed in the
signed `SHA256SUMS`, and installs the version in its `DEFAULT_VERSION` line unless told
otherwise; the **verify** job refuses a tag whose version differs from that line. The
script checks the release files against `SHA256SUMS` and that file's signature
(`SHA256SUMS.sigstore.json`), and each image's cosign signature by the digest it pulled,
both for the identity of the release workflow run of exactly that version; cosign runs from
the same image, pinned by digest, as the opt-in updater's (`DEFAULT_COSIGN_IMAGE` in
`apps/api/src/updater/signature.ts`; the tests compare the two).

CI runs ShellCheck over it and `deploy/install/test.sh`: the options, the preflight
decisions, the generated `.env` (secret formats, mode 0600, never overwritten, no secret in
the log or the output) and whole dry runs of the script against stub commands that fail on
anything that would change the host. No root, Docker or network is needed, and the tests
run with bash 3.2 (macOS) as well as bash 5. The installation itself (Docker from Docker's
apt repository, the signatures, the start, a repeated run) is tested by hand on VMs before
a release that changes the script: Debian 12 and 13, Ubuntu 22.04, 24.04 and 26.04, amd64 and
arm64 (the releases Docker's apt repository serves for both architectures; the script refuses
any other).

## What the maintainer sets up on GitHub

- **Environment `agent-release-signing`** (Settings > Environments): required reviewer
  the maintainer, no secrets. The release waits there for the agent signature;
  `scripts/release/sign-agent.sh` approves it after uploading the signature. Without
  the environment the signature job fails until the signature is there, and the script
  re-runs it.
- **Repository variables** (Settings > Secrets and variables > Actions > Variables), all
  optional: see "Repository variables" below.

- **Package visibility.** After the first release run, open the packages `restow`,
  `restow-web`, `restow-community` and `restow-web-community` (and, after the first
  release that publishes them, `restow-demo-seed` and `restow-demo-dovecot`) (your profile or
  organisation > Packages) and set the visibility to **public**, so operators can pull
  without a login. New packages start private.
  Link them to the repository so the workflow's `GITHUB_TOKEN` keeps write access.
- **Branch protection** for `main`: require a pull request, and the status check
  **CI passed**; allow only the maintainer to push.
- **Tag protection** (Settings > Rules > Rulesets): only the maintainer may create `v*` and
  `recovery-v*` tags.
- **Actions**: enabled; the arm64 hosted runner `ubuntu-24.04-arm` available (free for
  public repositories). Workflow permissions can stay at "read": every job asks for what it
  needs.
- **Secrets** (all optional, used by the smoke only): see the next section. Without them the
  release still runs, and the report says "skipped: no dev tenant credentials".
- Private vulnerability reporting (SECURITY.md) and the Discussions category for
  announcements, if you want them.

## Repository variables

Variables hold settings, not secrets (Settings > Secrets and variables > Actions >
Variables). None is required.

| Variable | Used by | What |
| --- | --- | --- |
| `REQUIRE_SIGNED_TAGS` | `release.yml`, job **Verify the tag** | Set to `true` to refuse a release tag whose signature GitHub cannot verify: the step reports an `::error::` with the reason and the fix, and the job fails before anything is built. Unset, empty or any other value keeps the default: the same message as a `::warning::`, and the release goes on. |

`REQUIRE_SIGNED_TAGS` is opt-in because "verified" needs more than a signature: the
tagger's key has to be registered with GitHub as a signing key and the tagger e-mail has
to be a verified address of the same account (the agent release key is a separate key and
has nothing to do with it, `agent/README.md`, "Release signing"). Turn it on once a test
tag of the maintainer shows "Verified" on GitHub. The messages tell the cases apart by the
`verification.reason` of the Git tags API: `unsigned` (no signature at all, the tag was made
with `git tag -a`: use `git tag -s`), `unknown_key` and `not_signing_key` (add the public key as
a signing key), `no_user`, `unverified_email` and `bad_email` (fix the tagger e-mail), `expired_key`,
`malformed_signature`, `invalid` and `unknown_signature_type` (sign again), and
`gpgverify_error` and `gpgverify_unavailable` (GitHub's verification service had a problem:
re-run the workflow).

## Secrets

Only one check needs any: **check 4, Microsoft 365 against the dev tenant**, which runs
only when all five repository secrets are set. They belong to the Microsoft 365 developer
tenant (never a customer tenant, docs/TESTING.md) and to an app registration with the
permissions of docs/ENTRA-SETUP.md plus the read access the comparison needs:

| Secret | What |
| --- | --- |
| `M365_TEST_TENANT_ID` | directory (tenant) id of the dev tenant |
| `M365_TEST_CLIENT_ID`, `M365_TEST_CLIENT_SECRET` | the Restow app registration in that tenant, admin consent granted beforehand |
| `M365_TEST_MAILBOX` | UPN of the test user whose mailbox (mail, calendar, contacts) and OneDrive are backed up |
| `M365_TEST_RESTORE_MAILBOX` | UPN of a second test account that receives the restore |

The interactive admin-consent sign-in of a human cannot run in CI. The check records the
tenant id on the source in the database, the way the consent callback does after that
sign-in, and then lets Restow verify the permissions for real (token, permission diff,
first Graph call). Everything after that is the product's normal path. The Microsoft check
has not been run against a real tenant yet: see "What the smoke does not do".

## Downloads from outside the repository

Jobs download from sites outside our control: Ubuntu packages on the runner, base images, the
MySQL client programs and npm packages in the image builds, restic. A site that resets the
connection or stops answering must cost a retry, not a four-hour wait or a red release run:

- Packages on a runner come from `scripts/ci/apt-install.sh`: every fetch gives up after 30
  seconds and is retried by apt, `apt-get update` is bounded to 5 minutes and `install` to 15,
  and a failed round is tried again twice. Whether the packages install decides: an
  `apt-get update` that reports errors (a third-party source of the runner image, such as
  packages.microsoft.com, answering 403) is noted and the install tried all the same.
- The host ports the smoke and recovery stacks publish lie below 32768, out of Linux's
  ephemeral range, from which outgoing connections take their source ports: a port in that
  range could be taken by a pull at the moment compose binds it ("address already in use").
  `portsFor` (`scripts/smoke/lib/stack.mjs`) refuses a base whose ports would reach into it.
- The image builds and the `compose up` of the smoke and of the recovery tests go through
  `runRetrying` (`scripts/smoke/lib/exec.mjs`): a try that failed for a network reason (a reset
  connection, a timeout, a registry that answers 429 or 5xx, a name that did not resolve) or
  ran into its time limit (45 minutes for an image build of the recovery tests) is tried again,
  three tries in all; the build cache keeps what was built. Every other failure stops at once.
- A failed command's error keeps the last 40 lines of its output and, before them, the earlier
  lines that name an error, so the line that says what went wrong is there even when a
  parallel build wrote more after it.

## The release smoke

`scripts/smoke/run.mjs`, one command, the same script locally and in CI:

```sh
pnpm smoke                      # builds both images from this checkout, runs every check
node scripts/smoke/run.mjs --variant community             # the same for the Community build
node scripts/smoke/run.mjs --image REF --web-image REF     # test images that already exist
node scripts/smoke/run.mjs --only 5,7                      # some checks and what they need
node scripts/smoke/run.mjs --help
```

`--variant full` (the default) builds the targets `runtime` and `web`, `--variant
community` the targets `runtime-community` and `web-community` (or tests the images
given with `--image`/`--web-image`; check 1 fails when they are not the build the
variant names). `agent/release-signing.pub` holds the maintainer's release key
(fingerprint `SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o`, see agent/README.md,
"Release signing"), so a build from this checkout carries the version as given; its agent
is built from source and not signed (only the release workflow signs, and the release
builds take the signed agent from `agent/prebuilt`). In a checkout where the file is only a
placeholder (a fork before its own key ceremony), `agent/build.sh` builds only development
versions: the smoke then builds `<version>-dev`, and images built by hand for `--image`
need the same suffix and `--version <version>-dev`. The Community run uses its own defaults (project
`restow-smoke-community`, ports from 28500, `smoke-report-community.md`,
`smoke-out/run-community`), so both runs can go side by side.

**The license key of the full build.** The Business and Service Provider checks need a
real key: without one every installation runs as Community. The smoke
makes a throwaway Ed25519 key pair per run with the test-only signer
`ee/licensing/testing/test-signer.mjs` (never part of an image, see "Image assertions"),
puts its public key into the stack's `.env` as `RESTOW_LICENSE_PUBLIC_KEY` (the release
compose file hands `.env` to the api), and right after the setup in check 3 installs a
Service Provider key for the installation the way an operator does it (`GET
/api/v1/license` for the installation id, `POST /api/v1/license` with the key). Then the
api is restarted, because the journal receiver reads its capability at start. The
private key exists only in the memory of the smoke process. An image that embeds the vendor's
verification key ignores `RESTOW_LICENSE_PUBLIC_KEY`, so the stack does not run the image under
test itself but a test image made from it (`<tag>-license`, `scripts/smoke/lib/license.mjs`): the
vendor key in its compiled code under `/prod` replaced by the placeholder of a build without one,
nothing else. The build of that image fails when no file held the key or one still does. Every
other use of the image (the inspection and migrations of check 1, the upgrade, the restore tool
of check 7, the scans of check 9) takes the image under test unchanged.

**The Community build** has no license API and exactly one tenant. Check 3 asserts both
(`GET /api/v1/license` is 404; the one tenant is the operator's own organisation the setup
created, kind `internal`, and a second one is refused with 403
`urn:restow:problem:feature-unavailable`), and every later check works in that one tenant
instead of creating its own. Check 3 also proves, in both builds, that the setup created
exactly that tenant, named as the setup request says and listed first in the profile, and
check 1's upgrade from the previous release proves that the one tenant of an update from
0.1.x becomes the own organisation. Check 6 (the journal receiver, a Business
module), check 8 (it needs one tenant per storage target; the targets are core code,
checked in the full run) and check 13 (archive capture, Business) are reported as skipped
with that reason.

It needs Docker with compose and buildx, Node 22 and, for check 9, `pnpm` (or corepack). It
copies `deploy/release/docker-compose.yml` into `smoke-out/run/stack`, generates every
secret of that stack fresh, adds the overlay `scripts/smoke/docker-compose.smoke.yml`
(Dovecot, Garage, Samba, a bind-mounted directory standing in for an NFS share), starts it
as the compose project `restow-smoke` on the ports from 28300 (`--port-base`), runs the
checks and removes the stack and its volumes again. Output: `smoke-report.md` (check,
result, duration, detail and the date of each), the service logs in `smoke-out/logs`, the
browser results and screenshots in `smoke-out/run/e2e`. Exit code 1 when a check failed.
On a Mac with Colima keep the repository below your home directory (the bind mounts need
it) and give the VM 4 CPUs and 6 GB; the browser container runs on the host network so
that `https://localhost:<port>` is the passkey origin.

The checks:

1. **Install**: image metadata (OCI labels, version, revision, platform), the build the
   images are (the licenses label, `RESTOW_IMAGE_VARIANT`, `RESTOW_REVISION`), the image
   assertions (no license signing code in either image, no `ee/` code in the Community
   images, the `ee/` modules in the full one), restic, `restow-restore`, the license texts
   and the agent downloads in the image with their checksums, the release compose file, `docker compose up` on an empty database with every migration applied, the
   upgrade from the previous release (a stack of the previous images with a tenant and a
   backup, switched to the new images; needs `--previous-image`, which the release workflow
   passes when an earlier release exists), and at the end a restart of the api on the
   populated database (the migrations change nothing).
2. **Health**: `/healthz`, `/readyz` (ready only once the worker and the scheduler have
   written a heartbeat, so the check waits up to two minutes for it), the edge over https, the
   third-party notices as text at `/licenses/THIRD_PARTY_NOTICES.txt`, the
   `service_heartbeats` rows of the worker and the scheduler, no container restarting.
3. **Passkey E2E**: first-run setup; the full build then installs the Service Provider key
   and restarts the api, the Community build shows that it has no license API. Then in a
   real browser (Playwright in a container): the emergency sign-in, registering a passkey on
   a virtual authenticator, signing out, signing in with the passkey, creating a tenant in
   the wizard, every screen in English and German without a missing translation key. The
   Community build then refuses a second tenant.
4. **Microsoft 365** against the dev tenant (secrets above; otherwise skipped, in plain words).
5. **IMAP**: a mailbox with 24 messages in two folders on Dovecot, backup, three more
   messages and an incremental backup, restore next to the originals, every restored message
   compared by SHA-256, the restore check green.
6. **Journal**: the tenant's journal address read from the API (`GET /api/v1/archive/journal`,
   on the stack's `JOURNAL_HOSTNAME`), the receiver refusing plain text with 530 and
   presenting the stack's certificate after STARTTLS (a throwaway self-signed certificate for
   the journal host, generated per run and mounted through `JOURNAL_TLS_DIR`; the SMTP
   client trusts exactly that certificate and checks the host name, and the insecure opt-out
   is not used), rotated once so the first address is refused, a
   synthetic Exchange journal report (with a Bcc recipient) over SMTP with STARTTLS, the archive item
   present, the journal setup showing the reports, the hash chain verified and continued by a
   second report, an unknown journal address refused, and the archive export (EML ZIP with
   `MANIFEST.csv` and `SHA256SUMS`) holding the originals byte for byte. The Business
   capability comes from the license key check 3 installed. Full build only.
7. **Standalone restore**: `restow-restore` from the image, with the server stopped and no
   network in its container, restores the storage of check 5 and every file matches; a copy
   with one damaged byte is refused.
8. **Storage targets**: S3 (Garage), a local path and a bind-mounted directory; each one gets
   a write (a backup), a read (the restore check) and a scrub. Full build only.
9. **Scans**: Trivy on the image and `pnpm audit --audit-level high`.
10. **Endpoint backup**: the real install script installs the agent in a Linux container
    from the running stack (through the Caddy edge, which the container trusts by its local
    CA), enrolls it with a one-time token, backs up a folder, and a restore task puts it into a
    new directory; every file matches by SHA-256.
11. **Mail import and export**: EML files and an MBOX in the server-side import folder and an
    MBOX uploaded in segments become one imported mailbox; it is exported as an EML ZIP and as
    MBOX files; the EML files come back byte for byte, every message by Message-ID, and both
    checksum lists agree with the files.
12. **File shares** (docs/FILESHARES.md 16.4, both builds): the mounter started with the
    profile `mounts` (the installer's default) and a Samba server built from
    `scripts/smoke/samba` (SMB 3, NT ACLs in `user.NTACL`); the share added through the api as
    the provider admin by the Samba container's address, the connection test, a share job with
    one excluded file type, a backup that ends "with warnings" for one file the account may not
    read, the restore point with its permissions sidecar, browsing, the catalog search, a ZIP
    of two folders compared by SHA-256, the restore check, a change and a deletion and a second
    backup, a folder restored into a new folder with its permissions (content by SHA-256, the
    explicit ACL entry read back with `smbcacls`), a "keep both" restore to the original
    location, the runs in History and the share on the dashboard, a mirror copy job into a
    folder of a second share (a deletion reaches it, a file outside the folder stays) and a
    mirror into a share root refused, a wrong password (`share.auth_failed`), an emptied share
    refused as `share.empty_source` with its restore points untouched, and the api and the
    worker never restarted. The Docker host needs the `cifs` kernel module: both workflows load
    it (`linux-modules-extra-$(uname -r)` on the runner) before the smoke runs.
13. **Archive capture** (docs/IMAP.md "Archivierung" and "Weiterleitung", full build): an
    account of the Dovecot of check 5 with two older mails; a mail job with archive on and
    both IMAP ways; the capture service activates the account, the backfill takes over the
    older mails flagged captured late, the account is watched with IDLE and a new mail is
    archived as `imap_sync` within seconds; the account's archive address issued once through
    the API; the same mail forwarded to it over SMTP (STARTTLS) becomes the `smtp_forward`
    item that supersedes the synced one; a copy to the account and the tenant address in one
    transaction is one item and one capture row; the forwarding page shows the account
    receiving; the hash chain verifies over every item. The Graph way is not part of it.

### What the smoke does not do

The report states each of these; none is ever shown as a pass.

- Check 4 needs the secrets above, and it has never run against a real Microsoft 365
  tenant: without the secrets it is reported as skipped, and its code path is
  implemented from the API and the documented Graph behaviour. Microsoft 365 backup and
  restore are covered by tests against a simulated Graph API only; expect differences
  on the first real run.
- Upgrade path: there is no earlier public release for 0.1.0, so check 1 reports that step
  as not run. It runs from the next release on (the workflow finds the previous release),
  for each build from its own previous images.
- The Community run skips checks 6, 8 and 13 (above) and says so in its report; the
  same code is checked in the full run.
- Check 12 runs against Samba only: no Windows Server, no NAS, no NFS (a kernel NFS server
  needs a privileged container), no file held open by another client (the per-file warning
  path is shown with a file the account may not read), and a tenant admin's refused private
  address is left to the Postgres suites (the smoke signs in as the provider admin).
- Check 6 does not compare the stored bytes of a journal item with the report it came from:
  no API serves an archived item's raw bytes; the export is the witness.
- Check 9 counts critical Trivy findings **that have a fix**. Criticals the distribution has
  not fixed (the Debian base image) cannot be acted on; they are listed in the report.
  `--trivy-strict` counts them too.
- Windows and the Windows agent are not part of 0.1.0; the endpoint check is Linux only.
  It runs the real install script in a Linux container, never on a real macOS host and
  never under a real systemd or launchd service.

## Tooling that is not part of the product image

Listed with purpose, license and alternative in `docs/STACK.md`: Playwright (passkey E2E),
Garage, Dovecot, Trivy, syft, cosign, actionlint, gitleaks, shellcheck.
