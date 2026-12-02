# Restow public demo (demo.restowbackup.com)

A separate, self-resetting Restow installation for a public live demo. It is
**not** the product's own Docker Compose stack (the repository root
`docker-compose.yml`): it is a smaller, isolated compose project that only
ever talks to a synthetic Dovecot mailbox, never to Microsoft 365, never to
the internet beyond its own public web port, and never keeps anything a
visitor does past the next nightly reset.

Read this file fully before running anything here, especially "Isolation"
and "Resource limits".

## What it is

- `RESTOW_DEMO=true` (apps/api `middleware/demo-guard.ts`) makes the
  installation read-only for everyone but the seed process: browsing,
  search, downloads, exports, the audit log, "Back up now", "Verify now",
  restoring a snapshot as a **download**, and browsing a simulated machine's
  snapshots and downloading its files as a ZIP all work; creating or changing a
  source, an IMAP host, the Microsoft 365 app registration, storage
  targets, mail transport, webhooks, API keys, the licence, users, members,
  invitations, tenants, settings, restoring back into the mailbox itself,
  and everything that would change a simulated machine (enrolling one,
  restoring onto it, its settings, a restore test, revealing its repository
  password), do not, whoever asks (a restore into the mailbox would grow what
  the next backup picks up, without bound — download is the only target
  demo mode offers).
- The demo account (`RESTOW_DEMO_EMAIL` / `RESTOW_DEMO_PASSWORD`) signs in
  with email and password alone, no TOTP enrolment, no passkey — the one
  exception to Restow's otherwise mandatory second factor
  (apps/api `lib/session-assurance.ts`). The login page shows the
  credentials and offers a one-click sign-in. That exception is strictly
  scoped: it applies only to that one account, only while `RESTOW_DEMO=true`
  (the server refuses to start if the credentials are set without it,
  config.ts `demoConfigConflict`), and every other account keeps full
  enforcement.
- The interface starts in English for every visitor, whatever language the
  browser prefers, so nobody has to find the language switcher first; a
  language the visitor picks in the language menu sticks from then on
  (apps/web `i18n.ts`, `applyDemoLanguage`).
- The demo's own organisation, "Example Managed IT Ltd" (the fictional service
  provider that runs the demo): the setup wizard's request names it and the api
  creates it as the first tenant, kind `internal`, listed first and marked as
  the own organisation. It owns no data of its own in the demo, so a visitor
  does not start there: in demo mode `GET /api/v1/me` names the first active
  customer tenant as the active one while the session has none
  (apps/api `routes/me.ts`, `activeTenantHint`), and the overview opens on
  Birchwood Consulting Ltd with its weeks of history. A tenant the visitor picks
  in the switcher is remembered as usual and wins from then on.
- Two fictional customer tenants ("Example Trading Ltd", "Birchwood Consulting Ltd")
  each own one or two IMAP sources pointing at the demo's own Dovecot
  container, seeded with a few hundred synthetic invoices, orders,
  newsletters, calendar invites and everyday mail spread over the last ten
  years (`deploy/demo/seed`). No Microsoft 365 access exists in this
  deployment at all.
- Two **simulated machines** with real backups (see "Simulated machines"):
  a Linux file server (`fileserver-01`, Example Trading Ltd) and a MacBook
  (`laptop-jdoe`, Birchwood Consulting Ltd). No agent runs and no machine
  exists: the seed plays the Restow agent, writes made-up files and backs them
  up with real restic through the real agent API, one snapshot per simulated
  day for the last month. Everything about them is synthetic: the machines,
  their files, their names and the history.
- A **mail archive** with synthetic mail for one mailbox per tenant
  (`accounting@` and `sales@`), filled through the mail file import with
  archiving switched on, not by a sync (see "The mail archive").
- The demo shows the Service Provider edition with a licence key of its own:
  the demo runs the full images (the Business and Service Provider modules
  under `ee/` included) and the seed installs the key (see "Edition").
- Everything resets every night at 03:00 Europe/Berlin
  (`deploy/demo/systemd`, `deploy/demo/reset.sh`): once per release the whole
  compose project, including its volumes, is torn down, rebuilt from scratch and
  reseeded, and the result saved as a template; the other nights the demo's
  database and volumes are restored from that template, with its times moved
  forward to today, in well under a minute. Only then is it republished (see
  "Reset" and "Fast reset").
- No visitor IP address is ever stored: demo mode disables better-auth's own
  IP tracking outright (`apps/api auth.ts`, `advanced.ipAddress.
  disableIpTracking`) and `lib/request.ts` `clientIp`/`clientIpOf` — the one
  place every audited action's IP comes from — always answers null while
  `RESTOW_DEMO=true`. The one place visitor IPs are visible to each other at
  all, better-auth's session list/revoke endpoints, is refused outright by
  the demo guard, in demo mode, regardless of method (security review
  finding 2).

## Isolation

This is the part that must not be gotten wrong.

- `api`, `worker`, `scheduler`, `postgres` and `dovecot` sit on `internal`,
  a Docker network created with `internal: true` — no default route to the
  internet, and not reachable from any other compose project on the host.
- Only `web` (Caddy: the built SPA plus the `/api` reverse proxy) is
  reachable, and even `web` publishes **only on the Docker bridge gateway
  address by default** (`172.17.0.1:8081`, `RESTOW_DEMO_BIND_ADDRESS` /
  `RESTOW_DEMO_BIND_PORT`; security review finding 7): an address the host
  itself and its containers use, not a public interface, so it is safe to
  bring up on any host, including a shared/production one. It is never
  bound to `0.0.0.0` — `reset.sh` refuses a wildcard address. Publishing
  80/443 publicly is an explicit opt-in for a dedicated demo VM
  (`docker-compose.override.public.yml`, "Option A" below); the co-hosted
  variant ("Option B") uses the safe default as-is. Caddy itself keeps a
  route out only for ACME (automatic HTTPS) on its own VM; the co-hosted
  variant does not even need that (`RESTOW_DEMO_APP_DOMAIN=:80`, no
  certificate, no egress required for TLS at all).
- Nothing is ever built on the host that runs the demo. Every image comes
  prebuilt, either from `deploy/demo/build-images.sh` (see "Images") or, in
  follow mode, as the published images of a release (see "Following the
  releases"); the compose file has no `build:` section, and `reset.sh` only
  starts what is already loaded or what it has just pulled and checked.
  Pulls are made by the host's Docker daemon before the project starts; the
  containers on `internal` still have no route out.
- The demo guard (`apps/api middleware/demo-guard.ts`) is the single place
  that decides what a request may change; see its own doc comment and
  `apps/api/src/lib/demo.ts` for the exact allowlist and denylist.
- The seed process (`deploy/demo/seed`) is the only thing that may create
  the demo tenants, sources and schedules. Its bootstrap calls carry
  `X-Restow-Demo-Seed-Token` (`RESTOW_DEMO_SEED_TOKEN`), a secret only the
  seed container and the api container know; a public visitor never sees or
  can reach it (it never crosses the `web` container). `POST /api/v1/setup`
  is not on the public allowlist even with that token (security review
  finding 1): `routes/setup.ts` additionally refuses any admin but the one
  matching `RESTOW_DEMO_EMAIL`/`RESTOW_DEMO_PASSWORD`, so the token alone
  could never be used to install a different account.
- The agent API (`/agent/v1/*`) and the restic REST backend
  (`/agent/restic/*`) are writes like any other for the demo guard: only a
  request that carries the seed token passes, a visitor is refused (the
  Caddy edge forwards the paths, the guard answers `demo-read-only`;
  `middleware/demo-guard.test.ts` and `app.demo-guard.test.ts` pin it). The
  seed reaches them directly on `http://api:3000`, never through `web`.
  The only other thing that holds the token is the `agent-sim` sidecar.
- Webhook delivery and outbound notification mail are no-ops in demo mode
  (`apps/worker handlers/webhooks.ts`, `apps/api notify.ts`) — a second,
  independent line of defence on top of the demo guard already refusing to
  create a webhook or change the mail transport.
- The `template` service (fast reset, see "Fast reset") runs only during a
  reset, has no network at all (`network_mode: none`) and only ever runs `tar`
  and `du` on the demo's own volumes; the archives stream through `reset.sh`.
  The templates on the host hold the demo database and stay private to root.
- No Microsoft 365 / Entra credentials are configured anywhere in this
  compose project. `ENTRA_*` variables are simply absent from
  `deploy/demo/.env.example`.

## Resource limits (security review finding 3)

A public demo must not be a way to fill a shared host's disk or starve its
CPU/memory, whether co-hosted or not:

- **One job at a time per tenant.** Demo mode refuses a second queued or
  running backup, verification or restore for a tenant that already has one
  in flight (`apps/api lib/demo-limits.ts`). The automatic first backup
  Restow queues the moment a mailbox becomes protected
  (`apps/api features/jobs/service.ts` `enqueueFirstBackups`) follows the
  same rule: while another backup of the tenant is queued or running it
  queues nothing and logs why, instead of failing the change that protected
  the mailbox. Only the seed ever reaches that path here, since the demo
  guard refuses every protection change and account import from a visitor.
- **Restore is download-only** (see "What it is" above) — the only way a
  restore could grow the mailbox, and so the next backup, is closed off
  entirely.
- **A per-request and a daily restore cap.** A single restore is capped at
  500 MB; the installation as a whole is capped at 2 GB and 20,000 items per
  UTC day (in-memory counters — they reset with the nightly restart anyway).
- **A per-visitor-IP rate limit** on "Back up now" / "Verify now" / restore
  (10 requests/minute per IP, in memory only — that IP is never written to
  the database or logs, unlike `clientIp`, which stays null throughout; see
  `apps/api lib/demo-rate-limit.ts`).
- **A hard, enforced disk cap**, not just a soft quota: `demo-data` (the
  chunk store) and `demo-mail` (Dovecot's Maildir) are tmpfs volumes with a
  `size=` cap (4 GB / 1 GB respectively, `docker-compose.yml`) — a write
  past the cap fails cleanly (ENOSPC) instead of filling the host. Both are
  fully reproducible by the seed and reset nightly anyway, so RAM-backed,
  capped storage is a better fit here than a host-filesystem quota. Postgres
  stays on a real (disk-backed) volume; if you also want a filesystem-level
  quota under it, put `demo-pgdata`'s Docker data root on its own sized
  partition or LVM volume — outside the scope of this compose file.
- **No emergency disk reserve, the small-target space rule.** The api writes no
  disk reserve here (`RESTOW_DISK_RESERVE_MB: "0"`): `/data` is the 4 GB tmpfs,
  RAM a 2 GiB file would take for nothing, and PostgreSQL is not on it. The space
  rule of the backups keeps at most a quarter of a small target free, so on the
  4 GB store backups are held only below 1 GiB free (docs/STORAGE.md, "Unusually
  large runs"); no setting is needed for it.
- **CPU/memory limits on every container** (`deploy.resources.limits` in
  `docker-compose.yml`), sized for the demo's small, fixed workload.
  Postgres gets 512M and settings to match (`command:` of `postgres`:
  `max_connections=64`, `shared_buffers=64MB`, small `work_mem` and
  `maintenance_work_mem`, two autovacuum workers); api, worker and scheduler
  open smaller pools (`RESTOW_DB_POOL_MAX`, `RESTOW_DB_PROVIDER_POOL_MAX`,
  `RESTOW_DB_BOSS_POOL_MAX`, 48 connections in all instead of the default 90).
  The command line wins over `ALTER SYSTEM`: change the values there.
- **Templates on the host disk are bounded**: two at most, each about the
  size of the seeded volumes plus a compressed database dump, and none is
  saved unless `RESTOW_DEMO_TEMPLATE_MIN_FREE_MB` stays free afterwards (see
  "Fast reset").

## Images

`deploy/demo/build-images.sh` runs on a workstation or CI runner, never on
the demo host. It builds, with `docker buildx build --platform linux/amd64
--load`:

| Image (default tag) | Built from | Used by |
| --- | --- | --- |
| `restow-demo-app:local` | repository `Dockerfile`, target `runtime` | `api`, `worker`, `scheduler` |
| `restow-demo-web:local` | repository `Dockerfile`, target `web` | `web` |
| `restow-demo-seed:local` | repository `Dockerfile`, target `demo-seed` | `seed`, `agent-sim` |
| `restow-demo-dovecot:local` | `deploy/demo/dovecot` | `dovecot` |

and saves all four to one gzipped tarball in `deploy/demo/images/`
(gitignored), named after the version, the git commit (with `-dirty` when
built from uncommitted changes) and the platform, next to a `.sha256` file
in `sha256sum -c` format. `postgres:16-alpine` is the only image the host
pulls itself (`docker pull postgres:16-alpine`; a production host already
has it).

The seed image is the repository's `build` stage (the workspace, so the seed
runs from its compiled TypeScript) plus the very restic the product ships: the
`demo-seed` target copies the binary the agent build stage fetched at the
version pinned in `agent/tools.env`, after checking its SHA-256 for the
image's architecture, the same file the `runtime` image links as
`/usr/local/bin/restic`. Nothing is downloaded when the seed runs: the demo's
internal network has no route out.

The first two are built from the same repository `Dockerfile` targets as
the product images (`runtime`/`web`), but default to their own, demo-only
tags — deliberately **not** `restow:local`/`restow-web:local`, the tags the
repository root `docker-compose.yml` runs (security review finding M2): on
a host that also runs production, `docker load` of this tarball must never
re-tag, and so on its next `docker compose up -d`, silently recreate, that
host's production containers from a demo build, which may be from an
unreleased commit or a `-dirty` working tree, and whose api image runs
migrations automatically on start. Reusing the exact production images is
an explicit opt-in, not the default: set `RESTOW_DEMO_APP_IMAGE=restow:local`
and `RESTOW_DEMO_WEB_IMAGE=restow-web:local` (both when running
`build-images.sh` and in `deploy/demo/.env` on the host) only when they are
built from the exact release production runs. `RESTOW_DEMO_SEED_IMAGE` and
`RESTOW_DEMO_DOVECOT_IMAGE` can be renamed the same way if their defaults
ever collide with something else on the host. When the host already has the
product images of the right release, `build-images.sh --skip-app-images`
builds and ships only the seed and Dovecot images.

On the host, in the directory the two files were copied to:

```sh
sha256sum -c restow-demo-images-<version>-<commit>-linux-amd64.tar.gz.sha256
docker load -i restow-demo-images-<version>-<commit>-linux-amd64.tar.gz
/opt/restow-demo/deploy/demo/reset.sh
```

`reset.sh` checks that every image the compose project needs is present
before it stops anything, so an incomplete image transfer never takes a
running demo offline.

## Following the releases

Instead of loading a tarball by hand, the demo can follow the published
releases: every release publishes, next to the product images, the demo's own
two images under the same tags (`.github/workflows/release.yml`):

| Image | Built from | Used by |
| --- | --- | --- |
| `ghcr.io/restow-backup/restow:<version>` | repository `Dockerfile`, target `runtime` | `api`, `worker`, `scheduler` |
| `ghcr.io/restow-backup/restow-web:<version>` | repository `Dockerfile`, target `web` | `web` |
| `ghcr.io/restow-backup/restow-demo-seed:<version>` | repository `Dockerfile`, target `demo-seed` | `seed`, `agent-sim` |
| `ghcr.io/restow-backup/restow-demo-dovecot:<version>` | `deploy/demo/dovecot` | `dovecot` |

All four are multi-arch (linux/amd64, linux/arm64), signed with cosign like
the product images, and carry the release version in the OCI label
`org.opencontainers.image.version`. They get the tags every release gets
(`docs/CI.md`): `:<version>` always, `:beta` for a 0.x release, `:latest` (and
`:MAJOR.MINOR`, `:MAJOR`) for a stable release from 1.0.0 on, only the exact
version for a pre-release.

Follow mode is one setting in `deploy/demo/.env`:

- `RESTOW_DEMO_FOLLOW` — empty (the default) runs the loaded images as
  described in "Images", exactly as before. A channel (`beta`, the newest 0.x
  release, which is every release so far; `latest`, the newest stable release
  from 1.0.0 on) makes the demo follow that channel; an exact version (`0.4.3`)
  pins it to that release. Once 1.0.0 is out, switch `beta` to `latest`:
  `beta` stays on the last 0.x release from then on.
- `RESTOW_DEMO_FOLLOW_REGISTRY` — where the images come from, default
  `ghcr.io/restow-backup`; only for a mirror with the same names and tags.

In follow mode, every reset, before it touches the running project:

1. checks that Docker's data root (`docker info`, `DockerRootDir`) has at least
   `RESTOW_DEMO_MIN_FREE_MB` free (default 4096) and stops otherwise, also when
   the space cannot be measured, before anything is pulled (see "Disk space");
2. pulls `restow-demo-seed:<RESTOW_DEMO_FOLLOW>` and reads the release version
   from its label. The moving tag is pulled for the demo's own seed image
   only: the application images are then pulled by that exact version, so
   a production stack on the same host that runs `restow:beta` or
   `restow:latest` never finds its tag moved by the demo, and the
   production names `restow:local`/`restow-web:local` are neither pulled nor
   re-tagged (security review finding M2);
3. pulls `restow:<version>`, `restow-web:<version>`,
   `restow-demo-seed:<version>` and `restow-demo-dovecot:<version>`;
4. checks that all four say they are that release, and refuses a mix (the
   seed of one release against the api of another), an image without a
   version label, and a pinned version whose image says otherwise;
5. runs the project from exactly those four references (they replace
   `RESTOW_DEMO_*_IMAGE` from `.env` for the run) and logs
   `reset complete; the demo now runs Restow <version> (following <channel>)`;
6. after that, removes the images of the releases it followed before, except
   the one before the current release (see "Disk space").

Too little free space, a failed pull (the registry down, a release without demo
images, a typo in the channel) or a mix of releases stops the reset before anything is torn
down, with a line in `/var/log/restow-demo-reset.log` that says which image
and that nothing was stopped; the demo keeps running what it ran and is not
reset that night. The next run tries again.

With the nightly timer (see "Reset") the demo then takes up a new release by
itself, at the first reset after the release is published: no copy, no
`docker load`, no login on the host. What follow mode does not update is the
checkout of this directory itself (the compose file, `reset.sh`,
`.env.example`): a release that changes `deploy/demo` says so in its
changelog, and then needs one `git pull` of the checkout (and any new
setting in `.env`) as below.

### Switching an existing demo host over (once)

The first release that publishes the demo images is the first one after
Restow 0.4.2; until then there is nothing to follow. The packages
`restow-demo-seed` and `restow-demo-dovecot` must be public (`docs/CI.md`,
"Package visibility"). On the demo host, as root:

```sh
# 1. The demo images of the channel are there and public (no login on the host):
docker pull ghcr.io/restow-backup/restow-demo-seed:beta

# 2. A checkout with follow mode in reset.sh (this change or later):
cd /opt/restow-demo
git pull

# 3. Follow the channel (the file is gitignored; edit it instead if the line exists):
grep -q '^RESTOW_DEMO_FOLLOW=' deploy/demo/.env \
  || printf 'RESTOW_DEMO_FOLLOW=beta\n' >> deploy/demo/.env

# 4. One reset by hand, then check which release runs:
systemctl start restow-demo-reset.service
tail -n 5 /var/log/restow-demo-reset.log
#   ... reset complete; the demo now runs Restow <version> (following beta)
```

Nothing else changes: the timer and the service unit stay as installed (see
"Reset"), and from then on the nightly reset keeps the demo on the newest
release of the channel. The images loaded from the last tarball
(`restow-demo-*:local`) are no longer used and can be removed with
`docker image rm restow-demo-app:local restow-demo-web:local
restow-demo-seed:local restow-demo-dovecot:local`. From then on each reset
removes the images of releases older than the one before ("Disk space"); images
of earlier releases a host collected before this change go at the first reset
with it.

Back to loaded images: empty `RESTOW_DEMO_FOLLOW` again (and load a tarball,
see "Images"). To hold the demo on one release, set it to that version.

## Running it

### Option A — its own small VM (recommended)

Sizing: 2 vCPU, 4 GB RAM, 20 GB disk is comfortable for the demo's data
volume (a handful of mailboxes, a few hundred small messages, one small
Postgres database). A single European or US region close to your visitors
is fine; nothing here needs to scale.

Firewall:

- inbound 22 (SSH) from your admin IP(s) only;
- inbound 80/443 from anywhere (Caddy's automatic HTTPS and the demo
  itself);
- outbound: only what Caddy needs for ACME (Let's Encrypt) and what apt/apk
  need for OS and image updates. Nothing else needs to leave this host —
  the demo never calls Microsoft 365, never sends real mail, never delivers
  a webhook.

DNS: point `demo.restowbackup.com` (or whatever hostname you choose) at the
VM's public IP (A/AAAA record). Caddy obtains its own certificate on first
start once DNS resolves and 80/443 are reachable.

Setup:

```sh
git clone <this repository> /opt/restow-demo
cd /opt/restow-demo/deploy/demo
cp .env.example .env
"$EDITOR" .env
# RESTOW_DEMO_COMPOSE_FILES=docker-compose.yml:docker-compose.override.public.yml
# RESTOW_DEMO_PUBLISH_PUBLIC=true     (confirms the line above, see "Reset")
./reset.sh
```

Load the images first (see "Images"). `reset.sh` brings up everything
except `web` from them, runs the seed, and only then publishes `web` (see
"Reset"). Then install the nightly schedule (see "Reset" below).

### Option B — co-hosted on the production host, temporarily

Only when a dedicated VM is not yet available. The demo compose project
keeps its own isolated `internal` Docker network (never the production
stack's network). Its `web` container publishes on the Docker bridge
gateway address only (`172.17.0.1:8081` by default, the
`docker-compose.yml` default — no override needed for this variant), and
the production Caddy reverse-proxies to it through `host.docker.internal`,
without any Docker network shared between the two projects.

```sh
cd /opt/restow-demo/deploy/demo   # a checkout of this repository
cp .env.example .env
"$EDITOR" .env
# RESTOW_DEMO_COMPOSE_FILES=docker-compose.yml   (the default — no public override)
# RESTOW_DEMO_APP_DOMAIN=:80          (plain HTTP inside the container; no ACME, no TLS here at all)
# RESTOW_PUBLIC_URL=https://demo.restowbackup.com   (still the real public URL)
# RESTOW_DEMO_BIND_ADDRESS=172.17.0.1 (the host's docker0 gateway; the default)
# RESTOW_DEMO_BIND_PORT=8081          (the default; must match demo.caddy below)
./reset.sh                          # after loading the images, see "Images"
```

`172.17.0.1` is the gateway of Docker's default `bridge` network (`docker0`)
on a standard Linux host. If the daemon uses a different subnet, take the
address from
`docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'`.
It must also be what `host-gateway` resolves to, which is the default
unless the daemon sets `host-gateway-ip`.

On the **production** side, everything needed is in the repository and off
by default (it needs the production `restow-web` image of this release or
later, whose built-in Caddyfile has the import line):

- the root `Caddyfile` imports `/etc/caddy/sites/*.caddy`, and the root
  `docker-compose.yml` mounts `deploy/caddy-sites/` there (read-only). That
  directory ships without any `*.caddy` file, so nothing is served until an
  operator adds one (`deploy/caddy-sites/README.md`);
- the production `caddy` service maps `host.docker.internal` to the host
  gateway (`extra_hosts: host.docker.internal:host-gateway`);
- `deploy/caddy-sites/demo.caddy.example` is the demo's site block:
  `reverse_proxy host.docker.internal:8081` with
  `header_up X-Forwarded-For {remote_host}`.

Enabling the demo on the production edge is one deliberate, reviewed step,
never a side effect of a demo change:

```sh
cd /opt/restow   # the production checkout
cp deploy/caddy-sites/demo.caddy.example deploy/caddy-sites/demo.caddy
"$EDITOR" deploy/caddy-sites/demo.caddy   # hostname, and the port if RESTOW_DEMO_BIND_PORT is not 8081
docker compose up -d caddy                # once, so the new mount and extra_hosts apply
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

Delete `deploy/caddy-sites/demo.caddy` and reload to take the demo off the
edge again. Real TLS for `demo.restowbackup.com` is terminated by the
**production** Caddy; the demo's own Caddy never attempts a certificate in
this variant (`RESTOW_DEMO_APP_DOMAIN=:80`).

#### Visitor addresses

The production Caddy sets `X-Forwarded-For` to the visitor's address
(`header_up X-Forwarded-For {remote_host}`; a client-supplied value never
passes). The demo's own Caddy keeps that header instead of replacing it
with the address it sees the connection from, because its web service sets
`RESTOW_EDGE_TRUSTED_PROXIES=private_ranges` (the root `Caddyfile` reads it;
it defaults to loopback only, so production is unaffected). That is safe
here: in this variant the demo's port is published only on the Docker
bridge, which the host and its own containers use, and on a dedicated VM
public clients connect directly and are never trusted. (A machine that
could route private addresses to this host, such as a neighbour on the same
private network, could also connect from a private address and set its own
header; at worst that gives it a fresh rate-limit budget, which the
per-tenant one-job-at-a-time limit still caps.) The demo guard's per-visitor rate limit on "Back up
now", "Verify now", restore and signing in keys on the first address of
that header, in memory only, so each visitor gets their own budget instead
of all of them sharing the production Caddy's (security review findings 3
and M1).

Signing in is rate-limited by the demo guard itself, not by better-auth
(security review finding M1): demo mode turns off better-auth's IP handling
altogether (`disableIpTracking`, `apps/api auth.ts`), which as a side
effect also disables better-auth's *own* rate limiter for every endpoint —
it cannot run without a resolved IP either. There is deliberately no
trusted-proxies setting for better-auth here, since it would never be
consulted while `disableIpTracking` is on. None of this ever stores a
visitor's IP: `clientIp`/`clientIpOf` stay null in demo mode (see "What it
is").

Move to Option A as soon as a dedicated VM is available: co-hosting is a
stop-gap, not because it leaks isolation (it does not — no shared network,
no shared volume, the demo's containers have no route to the production
stack, and `web` is published on the Docker bridge gateway only, not on any
public interface) but because a demo VM going down for the night's reset,
or hitting its resource limits, should never be a production host's
problem.

## Environment variables

See `deploy/demo/.env.example` for the full, commented list (compose files,
the images and following the releases, database roles, secrets, the demo account, visitor-IP handling, the
synthetic mailboxes, co-hosting). It carries empty placeholders only,
exactly like the repository root's `.env.example`; real values live only in
`deploy/demo/.env`, which is gitignored. Never commit it.

## Edition

The demo shows the Business and Service Provider functions with a licence key
of its own, like any other installation: it runs the full images (Dockerfile
targets `runtime` and `web`, the modules under `ee/` included; the Community
images have no such functions), and nothing in the product unlocks an edition
without a key, demo mode included.

The key is a Service Provider key from the vendor (a beta licence covers every
0.x and 1.x release), issued for a fixed installation id: a UUID chosen once.
It goes into `deploy/demo/.env` as `RESTOW_DEMO_LICENSE_KEY` and nowhere else.
Every full reset makes a new database, so the seed first gives the fresh
installation the id the key names (`settings.id`, before the setup; an
installation that went through the setup keeps its id), then installs the key
over the api the way an operator does (deploy/demo/seed/src/license-seed.ts). A
fast reset restores a template that carries the key already. `reset.sh` checks
before it touches anything that the variable holds a licence key, and stops
with the running demo untouched otherwise. `RESTOW_EDITION`, which the demo set
before 0.6.0, has no effect any more and can be removed from `.env`.

The demo guard keeps the license key routes read-only like every other write,
so a visitor cannot install or remove a key either.

## Reset

`deploy/demo/reset.sh` is idempotent:

1. in follow mode, pulls the four images of the followed release and checks
   that they are one release (see "Following the releases"); then checks,
   before touching anything, that every image the project needs is loaded
   (it never builds; see "Images") and that `web` is not about to be
   published on a wildcard address;
2. if a template of this exact release, these images and this `.env` exists
   and is recent enough, restores it (see "Fast reset") and goes on with step 6;
3. otherwise `docker compose down --volumes` (the database, the mail volume,
   the chunk store and Caddy's TLS state all go);
4. `up -d --no-build --wait` **every service except `web`**;
5. `docker compose run --rm seed` (synthetic mail, tenants, sources,
   schedules, first backups + verification, the simulated machines, the mail
   archive), then saves the template the next nights restore;
6. only if the seed or the restore succeeded, `up -d agent-sim` (the heartbeat sidecar of
   the simulated machines, which also plays their simulated live runs) and then `up -d --no-build --wait web` — the one
   container anything outside this compose project can reach. If the seed
   failed, `web` stays down and the run exits non-zero: an unconfigured or
   half-seeded installation is never published (security review finding 1).
   The seed fails, for one, when a simulated machine is not proven
   restorable at the end, or the archive's hash chain does not verify. A
   restore that fails is never published either: the run falls back to the
   full seed of steps 3 to 5;
7. after the demo is back, frees disk space (see "Disk space"): in follow mode
   the images of earlier releases, always the demo's own earlier images that
   have no name any more and the build cache older than a day (host-wide).
   Nothing of it can fail the reset.

The log ends with how the demo came back ("seeded from scratch" or
"restored from template ...") and how long it was offline.

Which compose files it uses comes from `RESTOW_DEMO_COMPOSE_FILES`
(colon-separated, default just `docker-compose.yml`; see "Running it"): from
the environment of the run if set there, otherwise from `.env`. Up to Restow
0.4.4 the script read it from the environment only, although this README
said `.env`; a demo whose `.env` asks for the public override has therefore
run with `docker-compose.yml` alone so far, its `web` on the bridge address. To
keep it that way on a co-hosted host that carries the line by mistake, a list
from `.env` that would publish `web` on every interface (as the public
override does with 80/443) is only used together with
`RESTOW_DEMO_PUBLISH_PUBLIC=true` in `.env` (or the environment); without it
the run keeps `docker-compose.yml` and logs why. On the demo's own VM
("Option A") add that line once. Every entry must be a file in
`deploy/demo/`; anything else stops the run before it touches the project.
The run logs which files it uses and where the setting came from.

It logs to `/var/log/restow-demo-reset.log` (override with
`RESTOW_DEMO_RESET_LOG`). `RESTOW_DEMO_ENV_FILE` points the variables of the
compose file itself at another file for a test run (the services still read
`env_file: .env` next to the compose file). `RESTOW_DEMO_FOLLOW`,
`RESTOW_DEMO_FOLLOW_REGISTRY` (see "Following the releases"),
`RESTOW_DEMO_MIN_FREE_MB`, `RESTOW_DEMO_PRUNE_BUILD_CACHE` (see "Disk space"), `RESTOW_DEMO_PUBLISH_PUBLIC` and the `RESTOW_DEMO_TEMPLATE*` settings (see
"Fast reset") come from the environment of the run if set there, otherwise
from that file; the script reads them as plain `NAME=value` lines and never
sources the file. `deploy/demo/test.sh` tests all of this against a stub
`docker` (CI runs it with the other shell script tests).

Install the nightly schedule with systemd:

```sh
cp deploy/demo/systemd/restow-demo-reset.service /etc/systemd/system/
cp deploy/demo/systemd/restow-demo-reset.timer /etc/systemd/system/
"$EDITOR" /etc/systemd/system/restow-demo-reset.service   # set WorkingDirectory
systemctl daemon-reload
systemctl enable --now restow-demo-reset.timer
systemctl start restow-demo-reset.service   # run it once by hand first
journalctl -u restow-demo-reset.service -f
```

The timer fires at 03:00 Europe/Berlin, matching the banner shown in the
app shell ("Demo — all data resets every night at 03:00 …",
`packages/i18n/resources/*/auth.json`, key `demo.banner`). Change both
together if the time is ever moved. It also runs two minutes after every
boot: the chunk store is a tmpfs volume, empty after a reboot, while
Postgres still lists the old restore points.

## Fast reset

A full seed replays a month of real backups, restores and restore tests and
takes many minutes, all of them offline (the production edge shows its
"being reset" page meanwhile, `deploy/caddy-sites/demo.caddy.example`). So the
demo is seeded once per release and restored from a template every other
night.

**The template.** Right after a successful full seed, `reset.sh` stops the
scheduler, waits until no job, pg-boss job or machine run is in progress (at
most `RESTOW_DEMO_TEMPLATE_QUIET_SECONDS`, default 300; a queued job is fine,
it is queued in the same database), stops api and worker and saves:

- `database.dump`: `pg_dump -Fc` of the demo database;
- `roles.sql`: its login roles (`pg_dumpall --roles-only`, without the
  bootstrap superuser postgres creates itself);
- `demo-data.tar`, `demo-mail.tar`, `demo-agents.tar`: every volume the seed
  writes — the chunk store with the machines' restic repositories, the Dovecot
  mail store, the logins of the simulated machines. Caddy's state is not part
  of it;
- `meta`: the key, the release, the images and the database's clock at that
  moment.

Then api, worker and scheduler start again and the run goes on as usual. The
tars are written by the `template` service of `docker-compose.yml` (the seed
image, no network, `tar` and `du` only), which holds the volumes while api,
worker and Dovecot are stopped: `demo-data` and `demo-mail` are tmpfs volumes
and would be gone otherwise.

Templates live in `RESTOW_DEMO_TEMPLATE_DIR` (default `deploy/demo/templates`,
gitignored), one directory per key: the release (the followed one, else the
version label of the application image, else `local`) and a hash of the image
ids of every service, the `.env` file and the template format. A new release,
a rebuilt image, or any change to `.env` (passwords, the master key, the demo
account, the seed settings) therefore never restores an old template. The
newest two are kept, so going back one release restores too. The directory
and its files are private to root (0700/0600): a template holds the demo
database, with the demo account's password hash and the encrypted repository
keys. Before saving, the run checks the free space: the database and the
volumes plus a fifth, with `RESTOW_DEMO_TEMPLATE_MIN_FREE_MB` (default 1024)
left on the disk afterwards. Without that, or when jobs do not finish, no
template is saved, the log says why and the next night seeds again; the demo
itself is not affected.

**The restore.** When a template for the current key exists, is complete and
is at most `RESTOW_DEMO_TEMPLATE_MAX_AGE_DAYS` old (default 7; 0 always seeds),
the run restores it instead of seeding:

1. while the demo still runs: start postgres (it normally runs already),
   create the template's roles where missing, `pg_restore` the dump into a
   second database next to the demo's (`<db>_next`) and move its times forward
   (below);
2. offline: stop `web`, `agent-sim`, api, worker, scheduler and Dovecot; the
   restored database replaces the old one (two renames); the volumes are
   emptied and filled from the tars; Dovecot, api, worker and scheduler start;
3. `agent-sim` and `web` start as after a seed, and the old database is
   dropped.

postgres keeps running and Caddy keeps its state (and, on its own VM, its
certificate): nothing a visitor can change lives there. If any step fails, the
template is deleted and the run seeds from scratch, so the demo comes back
either way.

The demo is offline for step 2 only: stopping the services (at most 10 s, the
worker's stop timeout; a few seconds when idle), the swap (under a second),
the volumes (a second or two for the demo's few hundred MB), and api, worker
and scheduler becoming healthy (about 10 s; the health checks of postgres,
Dovecot and api run every 2 to 5 s for that). Expect 15 to 25 s, against many
minutes for a full seed. The `pg_restore` (about 5 s for the demo's database)
and the time shift happen before. The log says how long it was.

**Moving the times.** The seed moves its history back so that it ends at the
moment it ran (`seed/src/backdate.ts`); restored a few days later, the history
would end days ago ("last backup 3 days ago", charts whose last days are
empty). `seed/sql/shift-time.sql` therefore moves every time of the system
forward by the age of the template (now minus the moment it was taken), in one
transaction, as the database owner, before any Restow service starts. Every
`timestamp` and `timestamptz` column of every table in `public` moves, found
in the catalog when it runs — a superset of what the backdate step moves
(`RUN_TABLES`, `FIRST_RUN_TABLES`, `ENDPOINT_RUN_TABLES`), so a table a later
release adds is covered without a change. So the restored demo shows exactly
what it showed right after its seed: the same "last backup 12 minutes ago",
the same 30 days of charts, ending today, machines last seen a minute ago,
next runs and expiry dates as far ahead as they were. Not moved:

- the audit log (`audit_log`, `audit_anchor`): it stays truthful and keeps the
  real moment of every seed action, the template's day; it is append-only
  anyway;
- the mail archive (`archive_*`): append-only, and each item's chain hash
  covers its moment of capture. Its items keep the template's day as capture
  time, at most `RESTOW_DEMO_TEMPLATE_MAX_AGE_DAYS` ago;
- `license` (signed);
- times of the backed-up data rather than of the system: files' modification
  times in the catalogs, a mail's date, and the times restic writes into a
  snapshot (`endpoint_snapshot_flags.snapshot_time` and its kin), which must
  stay what the repository says.

Sign-ins (`session`) and one-time codes (`verification`) are deleted, not
moved: visitors sign in with the demo account as after a seed. Enrollment
tokens, agent tasks, downloads and API keys move with everything else, so what
was valid for another hour still is; the machines' agent logins (in the
template's `demo-agents` volume) do not expire. `seed/src/shift-time.pg.test.ts`
checks all of this against the real schema.

**What cannot move, and why a template expires.** A machine's snapshot list
(Servers & clients › a machine › Snapshots) reads the snapshots from its restic
repository, and restic keeps the time it was given in the snapshot itself:
after a restore those times are as old as the template, while everything else
(the runs, restore tests, readiness, "last backup") comes from the database
and is moved. The storage's files get the time of the restore as their
modification time (the server dates a machine's snapshots for its retention
by the earlier of that and the run's end, and the runs have moved forward);
the mail store and the other volumes keep theirs. The synthetic mailboxes also
keep their mail as it was, so the newest mail is as old as the template.
That is why a template older than `RESTOW_DEMO_TEMPLATE_MAX_AGE_DAYS` (default
7) is replaced by a full seed: with the nightly reset, the demo seeds once a
week and once per release, and restores in between.

Settings (`.env` or the environment of the run):

| Setting | Default | |
| --- | --- | --- |
| `RESTOW_DEMO_TEMPLATES` | `true` | `false` always seeds and saves no template |
| `RESTOW_DEMO_TEMPLATE_DIR` | `templates` | relative to `deploy/demo/`, or absolute |
| `RESTOW_DEMO_TEMPLATE_MAX_AGE_DAYS` | `7` | older templates are replaced by a full seed; `0` always seeds |
| `RESTOW_DEMO_TEMPLATE_MIN_FREE_MB` | `1024` | free space left on the disk after saving a template |
| `RESTOW_DEMO_TEMPLATE_QUIET_SECONDS` | `300` | how long the save waits for running jobs |

To force a full seed once, delete the template directory (or its newest
entry) before the run.

## Disk space

Every release the demo follows brings four images of its own, and Docker keeps
the old ones until someone removes them. A demo host that followed the releases
for a few months had its disk full of them (60 images, 25 GB, half of it no
longer used, plus build cache), and a full disk stops PostgreSQL. `reset.sh`
therefore:

- **checks before it pulls.** In follow mode, before the first pull, it reads
  Docker's data root (`docker info --format '{{.DockerRootDir}}'`, usually
  `/var/lib/docker`) and its free space (`df`). With less than
  `RESTOW_DEMO_MIN_FREE_MB` (default 4096) it logs
  `only <n> MiB free on Docker's data root ..., less than RESTOW_DEMO_MIN_FREE_MB=...;
  nothing was pulled or stopped` and exits: the demo keeps running what it ran.
  Free space that cannot be read counts as too little: the reset logs
  `could not measure the free space of Docker's data root ...` and exits the same
  way. A user in the `docker` group can measure it (`df` needs no access to
  `/var/lib/docker` itself, only to the directories above it), so this means a
  Docker daemon whose data root the shell cannot see (one on another machine,
  say); `RESTOW_DEMO_MIN_FREE_MB=0` turns the check off there.
- **removes old releases after a successful reset.** In follow mode, once `web`
  is back up and the reset is complete, it removes the four images
  (`restow`, `restow-web`, `restow-demo-seed`, `restow-demo-dovecot`) of every
  release the demo followed before, except the release before the current one
  (kept for going back). Which releases the demo followed it reads from the
  exact version tags of `restow-demo-seed`, the demo's own image, which follow
  mode pulls for every release; newer releases (after a switch of channel) stay.
  It removes them by name with `docker image rm <registry>/<name>:<version>`, never
  forced: Docker deletes an image only when no other name refers to it and no
  container uses it, running or stopped, so a co-hosted production stack keeps
  whatever it runs. An unused image of such an old release that a production
  stack on the same host keeps only for a rollback goes as well (it carries the
  same name); pull it again if you need it. Production installations clean up
  their own old images ([docs/UPDATING.md](../../docs/UPDATING.md#old-images)).
- **removes its own earlier images that have no name any more after every
  successful reset** (also with loaded images). Before it tears the project
  down it notes the image IDs the demo's containers run
  (`docker compose ps --all --quiet`, `docker inspect`); afterwards it removes,
  by ID and never forced, those of them that none of its containers runs now
  and that no name refers to any more, such as the ones a `docker load` of a new
  tarball took the `:local` tag from. It does not run `docker image prune`:
  that removes every project's images without a name, and on a host shared with
  a production stack one of them can be that stack's previous image, its way
  back. Images without a name from before this cleanup existed are not the
  demo's as far as the script can tell; remove them by hand once
  (`docker image ls --filter dangling=true`, then `docker image rm <ID>`).
- **removes the build cache older than a day** with
  `docker builder prune --force --filter until=24h`. Docker keeps no project
  with build cache, so this is **host-wide**: it also takes the old cache of a
  co-hosted production stack built from source (its next build takes longer;
  no image and nothing it runs is touched). The demo host itself never builds
  (see "Images"). `RESTOW_DEMO_PRUNE_BUILD_CACHE=false` leaves the cache alone,
  and the log line says that the prune is host-wide.

The log names what was removed, what was kept, and the free space before and after.
A reset that fails removes nothing.

| Setting | Default | |
| --- | --- | --- |
| `RESTOW_DEMO_MIN_FREE_MB` | `4096` | free space on Docker's data root a follow-mode reset needs before it pulls; `0` turns the check off |
| `RESTOW_DEMO_PRUNE_BUILD_CACHE` | `true` | `false`: leave the build cache alone (its prune is host-wide) |

## The seed and the synthetic mail

`deploy/demo/seed` (a small pnpm workspace package, `@restow/demo-seed`) is
plain TypeScript, tested with vitest like the rest of the repository:

- `generate-mail.ts` plans a deterministic corpus of synthetic mail (a fixed
  seed always plans the exact same messages — `generate-mail.test.ts`) and
  writes it straight into Dovecot's Maildir storage (`maildir.ts`), no IMAP
  connection needed. `company.ts` names the fictional company, domain
  (`example.org`, IANA-reserved for documentation) and mailboxes;
  `content.ts` holds the templates (the demo writes English only; German
  templates stay for tests); `mime.ts`, `ics.ts` and
  `pdf.ts` build the RFC 5322 message, the calendar invite and the PDF
  attachment by hand (no new dependency).
- `api-seed.ts` drives the real API exactly like an operator would (with the
  seed token, since `POST /api/v1/setup` is not on the public allowlist —
  see "Isolation"): waits for `/healthz`, runs the setup wizard's own
  request (the operator responsibility notice needs no step of its own: in
  demo mode the api treats it as accepted, since the demo has no operator and
  a visitor cannot write; its `providerName` becomes the demo's own organisation, which the
  api creates right after the setup), signs in, creates the two demo customer tenants next
  to it, adds their IMAP sources
  and protected mailboxes, waits for the first backup Restow queues on its
  own for every new mailbox and starts, one object at a time, any that the
  one-backup-at-a-time rule above skipped, then triggers and waits for the
  verification of each tenant — so the demo shows real green verification,
  not a faked status — and only then applies the recommended schedules.
  That order matters: once a "verify" schedule exists, the worker follows
  every completed backup with its own sampled verify
  (`apps/worker/src/handlers/backup.ts`), which would otherwise race the
  seed's own explicit verify call and lose to demo mode's one-job-per-queue
  guard (security review finding 3) with a 409.
- `history.ts` and `backdate.ts` give the statistics and readiness charts
  weeks of history instead of a single day (`RESTOW_DEMO_HISTORY_DAYS`,
  default 30; 0 switches it off). The base corpus stops that many days
  back; then, one round per simulated day, that day's new mail
  (`planWave`: a few messages per mailbox on a working day, at most one at
  the weekend, during office hours) lands in the mailboxes, every mailbox is
  backed up for real, every tenant verified, and every sixth day one inbox
  is restored as a ZIP download. Nothing is faked: every round runs through
  the real API and worker, so every snapshot of the history has its
  manifest and packs and can be browsed and restored. Afterwards
  `backdate.ts` moves each round's rows (jobs, job progress, snapshots,
  packs, chunks, verify reports, restores, item failures; for the first
  round also the sources and protected objects it created) back to the day
  it stands for, in one transaction, as the installation role
  (`DATABASE_PROVIDER_URL`, BYPASSRLS; the seed needs no superuser). The
  newest round stays where it ran. The append-only audit log is not
  touched: it keeps the true time of every seed action. Rounds run one job
  at a time and within the demo's own job-trigger rate limit (the seed
  waits out a 429), so a history of 30 days adds roughly 30 backup rounds
  to the reset; lower `RESTOW_DEMO_HISTORY_DAYS` if the nightly reset has
  to be shorter.

## Simulated machines

Servers & clients › Inventory (filters All, Servers and Clients) shows two
machines, simulated, with real backups:

| Machine | Tenant | System | Folders in the backup |
| --- | --- | --- | --- |
| `fileserver-01` ("Main file server", server profile) | Example Trading Ltd | Linux (Debian 12), amd64 | `/srv/share`, `/etc/samba`, `/var/log/samba` |
| `laptop-jdoe` ("J. Doe's MacBook Pro", client profile) | Birchwood Consulting Ltd | macOS 15, arm64 | `/Users/jdoe` |

How it works (`seed/src/endpoint-files.ts`, `endpoint-agent.ts`,
`endpoint-history.ts`, `restic.ts`, `restic-proxy.ts`, `agent-api.ts`):

- **Files.** English, made-up documents on reserved example domains and
  documentation addresses (192.0.2.0/24): invoices, monthly reports,
  contracts and proposals as PDF (the seed's own `pdf.ts`, the generator the
  demo mail uses), meeting notes, plans and to-do lists as text and Markdown,
  a Samba configuration and a growing, rotated Samba log, dotfiles, and PNG
  screenshots (the screenshots of this demo in `docs/images/screenshots`, and
  tiny generated charts). The seeded random source makes the whole history
  deterministic. The files live in tmpfs mounts of the seed container, one per
  backed-up folder (`docker-compose.yml`, service `seed`), so the snapshots
  carry the machines' real paths and nothing of the container; the seed refuses
  a folder that already holds files.
- **The agent, played by the seed.** For each machine the seed creates an
  enrollment token through the admin API, enrolls with `POST /agent/v1/enroll`
  reporting `os` (`linux` or `darwin`), architecture and OS version (that is what
  makes the UI show Linux and macOS) and, as agent version, the release the demo
  runs (the seed package's own version, `endpoint-agent.ts` `AGENT_VERSION`),
  puts the machine into a backup job, sends
  heartbeats, fetches the
  configuration, and runs the same restic the product ships (pinned, in the seed
  image) with the agent's own command line (`--host <hostname> --tag
  restow-agent`, exclude patterns, `--retry-lock`) against the api's restic REST
  endpoint with the agent's credentials; the server enforces append-only for
  them exactly as for a real machine. Each run is reported like the Go agent
  does: start, finish with statistics, the SHA-256 of sample files for the
  restore test (taken from files provably unchanged since the snapshot), the
  errors and the last lines of the run log. restic cannot add a header of its
  own, and the demo guard refuses every write without the seed token, so the
  seed runs a small loopback proxy that only forwards `/agent/restic/...` to the
  api and adds the token. Inside the demo's network the agent API is plain
  http (`http://api:3000`); the repository URL the server hands out (the public
  one) is swapped for the proxy's, and the public demo is unaffected (an
  enrollment never checks the transport; only the install command shown in the
  UI warns about plain http).
- **A backup job per tenant.** Since release 0.2.1 a newly enrolled machine has
  the schedule `none` and no folders until it is a member of a backup job, and
  would show as "Without backup". So right after enrolling a machine the seed does
  what an administrator does in the UI, over the real API
  (`seed/src/endpoint-job.ts`, with the seed token like every seed write): it
  creates a machine job named "Machines" in the machine's tenant (`POST
  /api/v1/backup-jobs`, kind `endpoint`, daily at 02:00 Europe/Berlin) with the
  machine as member and its own folders as the member's setting (a further machine
  of the same tenant joins through `POST /backup-jobs/{id}/members`). The server
  writes the schedule and folders into the machine's configuration, bumps the
  configuration version and queues an `update_config` task; the simulated agent
  fetches the configuration again before its first backup and the seed stops when
  it still has no folders or no schedule. Every backup, and the run simulator,
  then uses that configuration. The demo guard needs no exception: the seed token
  already opens every write for the seed, a visitor still cannot create or change
  a job.
- **History.** One snapshot per simulated day for the last
  `RESTOW_DEMO_HISTORY_DAYS` days (default 30), stamped with the moment it
  stands for (`restic backup --time`): the server nightly at 22:00 Berlin time,
  the laptop on working days in the late afternoon, now and then a day missed.
  Between two snapshots files are added, changed and removed: new invoices and
  notes, ticked-off plan tasks, a log that grows and is rotated, a changed
  Samba configuration, drafts that disappear, screenshots that move from the
  Desktop to the pictures folder. At most one snapshot per day and machine, so
  the retention (daily 30, weekly 12, monthly 12) never thins the history.
- **Proven restorable.** After every backup the seed asks the server for the
  restore test of that backup (`POST /api/v1/endpoints/:id/restore-test`),
  waits for its verdict (the server reads the sample files back with `restic
  dump` and compares the hashes), requires it to be green, and answers the
  restore test the server hands back to the agent (`verify_sample`: the files
  restored on the machine and hashed again). The machines show as proven
  restorable only because those tests passed, as in the product; the seed fails
  otherwise. A test that comes out red while the scheduler's first retention and
  repository check of a new machine hold the repository (all three start at once)
  is asked for again, at most twice; the red report stays in the machine's
  history, a repository that is really damaged fails every time. The scheduler also runs each machine's first retention and
  repository check right after its first backup (the seed gives them a moment
  and moves on), and the next ones at its normal pace.
- **Backdating.** Afterwards `backdate.ts` moves everything the server wrote for
  a backup (the run, its samples, the reports, the tasks, the machine's own rows,
  the enrollment for the first one) to the backup's simulated moment, in one
  transaction, like the mail history. The audit log keeps the true times.
- **Online between resets.** The seed backs the machines up once, during the
  nightly reset. A real agent also sends a heartbeat every five minutes, and a
  server that is silent for two hours counts as down, so a small sidecar
  (`agent-sim`, `seed/src/heartbeat.ts`, 96 MB) keeps sending heartbeats with
  the logins the seed leaves on the `demo-agents` volume. Its only other duty
  is the simulated live runs (see "Simulated live runs"); it never runs restic,
  never uploads anything and never starts a real backup or a restore.
- **What a visitor can do.** Browse the snapshots and folders of both
  machines, search the reports, and download files or folders as a ZIP (the demo
  guard allows `POST /api/v1/endpoints/:id/downloads`, rate-limited per
  visitor, the one endpoint action that is a POST but only reads). Restoring
  onto a machine, asking for a restore test, "Back up now", enrolling a machine,
  changing its settings and revealing its repository password are refused.

Honest limits of the simulation: a restore test samples 6 files per backup (the
agent takes up to 20) to keep the nightly reset short; the seed's own runs last
seconds, so the live progress a visitor sees comes from the simulated runs (see
"Simulated live runs"); Windows is not part of Restow 0.2.1 and not
simulated. The first retention and repository check of each machine ran early
in the history, so right after a reset the machine page shows them as weeks old
and the repository size as "not measured yet"; the scheduler repeats both at
its next hourly pass (its jobs are spaced by the hour) and the page fills in. The
machines' repositories (about a megabyte each) live in the capped `demo-data`
volume with everything else.

## Simulated live runs

A real backup of the demo's few megabytes is over in seconds, so without help a
visitor would almost never see a backup running. The agent sidecar (`agent-sim`)
therefore plays backups of the two simulated machines that run for minutes, with
live progress, through the same agent API a real agent uses
(`seed/src/run-sim.ts` plans them, `seed/src/run-simulator.ts` plays them):

- **What a run sends.** `POST /agent/v1/runs` (a scheduled backup), then
  `POST /agent/v1/runs/:id/progress` every 5 seconds with files and bytes done,
  the totals and the current file, then `POST /agent/v1/runs/:id/finish`, with the
  machine's own login and the seed token, like the seed. The server turns that
  into the run's progress, its throughput history (`run_samples`) and the live
  channel, exactly as for a real machine: the run shows as running in History
  and on the machine, with percentage, ETA, current file, the throughput chart and
  the run detail panel, and ends with statistics and a run log. The machine's
  heartbeat says "running" meanwhile.
- **What it looks like.** Each run lasts 2 to 6 minutes over a made-up data set
  of the machine's size (about 28,000 files and 18 GiB for `fileserver-01`,
  about 13,000 files and 12 GiB for `laptop-jdoe`), at a pace that drifts, bursts
  through large files and crawls through small ones. The first report comes
  before the scanner has counted, without totals. About one run in ten ends
  **partial**, with one file that could not be read (`read_error`); the others
  succeed.
- **When.** One machine runs at a time per tenant (the two machines belong to
  different tenants) and at most two at once. Whenever nothing runs, the next
  run starts within 20 seconds; a machine otherwise rests about four minutes
  (±50 %) after each of its runs, so at almost any moment one run is going and
  now and then both are. That is a few hundred runs per machine and day, in the
  run history and the per-day run counts; the nightly reset clears them.
- **Nothing stored.** No file is read and nothing is uploaded, so the
  repositories and the capped `demo-data` volume do not grow. A finished run
  reports the machine's newest real snapshot again (the seed records its id in
  the `demo-agents` state file), with statistics that say what that means:
  every file unmodified, nothing added. The restore tests, the sample hashes and
  the readiness stay the ones the seed proved; the "uploaded" throughput chart
  stays at zero, which is what the server measures. Only the run rows and their
  throughput points go to Postgres.
- **Stopping and outages.** On SIGTERM (`docker compose stop`, the nightly
  reset) a run in progress is closed as *interrupted*, as a real agent restarted
  mid-run reports it (no alert, no failed backup), and the sidecar exits within
  8 seconds. The ids of the runs in flight are kept in a small file in the
  container's `/tmp`; a sidecar that was killed instead closes them the same way
  when it starts again. While the API is away the simulator backs off (5
  seconds, doubling, at most 5 minutes); a run the server no longer knows is
  dropped.
- **Settings** (`.env`, passed to `agent-sim` by `docker-compose.yml`):
  `RESTOW_DEMO_SIM_RUNS` (default `true`; `false` leaves only the heartbeats),
  `RESTOW_DEMO_SIM_INTERVAL_SECONDS` (rest per machine, default 240),
  `RESTOW_DEMO_SIM_MIN_DURATION_SECONDS` / `RESTOW_DEMO_SIM_MAX_DURATION_SECONDS`
  (default 120 / 360, clamped to 20-3600) and `RESTOW_DEMO_SIM_PROGRESS_SECONDS`
  (default 5, clamped to 2-60, well inside the agent API's 600 calls per machine
  and 10 minutes). A value that is not a number stops the sidecar with an error
  instead of being ignored. Change them with `docker compose up -d agent-sim`.

The mail side needs none of this: the recommended schedules back every mailbox
up for real every 8 hours, and a visitor's "Back up now" starts a real backup
(one per tenant at a time); both report their progress through the worker
(`job_progress`) and show live, but over the demo's small mailboxes they finish
in seconds.

## The mail archive

Restow 0.2.1 has **no continuous IMAP (or Graph) archive sync**: the worker has
no handler for the archive queue and the schedule kind is not offered (the
README and the changelog say so too). An archive item in 0.2.1 is written by
the journal receiver (Exchange Online journaling, Business edition, needs a TLS
certificate) or by a mail file import with "also archive" (`docs/IMPORT.md`,
`docs/ARCHIVE.md`). The demo has no Exchange, so its archive is filled by the
import (`seed/src/archive-seed.ts`):

- For `accounting@` (Example Trading Ltd) and `sales@` (Birchwood Consulting
  Ltd) the seed uploads the synthetic mail of the mailbox, the same messages the
  Dovecot mailbox holds, as one mbox file per folder through the import API's
  upload protocol, and creates an import with `archive: true`. The result is an
  imported mailbox ("Accounting (mail archive)", "Sales (mail archive)", shown
  under Sources as the import source), and for each message an archive item:
  stored byte-exact, chained into the tenant's hash chain, indexed for full text
  search, with the retention date of the archive's fixed default policy (8 years
  from the end of the year of capture; Restow 0.2.1 has no API or screen to set
  another archive policy, so the seed does not invent one).
- The archive page shows the items, search finds them, and the chain
  verification is green. One example **legal hold** is placed on the Example
  Trading mailbox (the demo's edition, Service Provider, see
  "Edition", includes legal holds and the other Business archive capabilities; the
  demo does not run the journal receiver, which needs `JOURNAL_*` settings and a
  certificate).
- The items are labelled as captured by an import, not by a journal or a sync.
  Because the demo does not run the journal receiver, the archive page's
  Exchange journaling section shows the neutral "Not set up" state, not an
  error.
- **Archive rows are not backdated.** The table is append-only (a database
  trigger refuses an update) and each item's chain hash covers the moment of
  capture, so moving it would break the chain. Every item is therefore captured
  "today", at the seed; the messages' own dates (spread over ten years) are kept
  in `sent_at`, which is what the archive shows and searches by. The
  jobs and snapshots of the import itself are not backdated either: the archive
  step runs after the history has been moved.
- Everything is synthetic, like the mail itself; switch the step off with
  `RESTOW_DEMO_ARCHIVE=false`.

Run the seed by hand against a running demo (useful while developing):

```sh
cd deploy/demo/seed
pnpm build
RESTOW_API_URL=http://localhost:3000 \
RESTOW_PUBLIC_URL=https://demo.restowbackup.com \
RESTOW_DEMO_EMAIL=demo@example.org \
RESTOW_DEMO_PASSWORD=... \
RESTOW_DEMO_SEED_TOKEN=... \
RESTOW_DEMO_IMAP_PASSWORD=... \
RESTOW_DEMO_IMAP_HOST=localhost \
RESTOW_DEMO_IMAP_PORT=143 \
RESTOW_DEMO_MAIL_ROOT=/tmp/restow-demo-mail \
RESTOW_DEMO_HISTORY_DAYS=0 \
node dist/index.js
```

The simulated machines only run when `RESTOW_DEMO_ENDPOINT_ROOT` is set
(`/` in the compose project, where each folder is a fresh tmpfs; set it to a
scratch directory for a run by hand, then the snapshots carry that prefix) and
need a restic binary (`RESTIC_BINARY`, default `restic`). Never point it at `/`
on a machine that has data at `/srv/share`, `/etc/samba`, `/var/log/samba` or
`/Users/jdoe`: the seed refuses a folder that is not empty, but it is not meant
for a real machine.

## No real data, ever

Every name, company, address, machine, file and mailbox the demo shows is fictional
(`deploy/demo/seed/src/company.ts`, `content.ts`): the domain is
`example.org` (IANA-reserved for documentation, never a real registration),
the correspondents are placeholders (`Jane Doe`, `John Sample`), the
companies are invented ("Sample & Sons Ltd", "Placeholder Inc."). Everything
the demo shows is in English. If this ever
needs to change, keep it that way: no real person, company, email address or
document may appear in the public demo.
