# Updating Restow

Every release says in its notes (see [the release notes template](releases/TEMPLATE.md))
how much work the update is. This page explains what each answer means and
the steps behind it.

There are two ways to update:

- **By hand**, with `docker compose`. This is the default and always works;
  the rest of this page starts there.
- **From the web interface**, under Installation, Updates: Restow tells you when
  a newer version exists and, if you opt in to the updater service, applies
  it for you, with a countdown for everyone who is signed in, a database
  backup first, and an automatic rollback when the new version does not start
  (not once its database migrations have run: then it stops, keeps the backup
  and tells you what to do, see "When something goes wrong").

Nothing on this page happens unless you switch it on. A fresh installation
does not look for updates, does not contact any server for that purpose, and
does not run the updater.

An installation made with the install script (`install.sh`, README.md) lives in
`/opt/restow` unless you chose another `--dir`; run the commands below there. The
script itself never updates: run again, it only checks the images named in `.env`
and makes sure the stack runs. It sets `RESTOW_PROJECT_DIR`; with `--with-updater`
it also starts the updater, which needs nothing else in `.env`, and by default (unless
`--no-mounter`) the mounter for file shares and NFS network shares (docs/MOUNTS.md), which
the updater then keeps on the installed release.

## Before every update

1. **Read the release notes** of every version between yours and the new one,
   especially *Breaking Changes* and *Upgrade Notes*.
2. **Back up the database** (it holds metadata, the job queue and the audit
   log; backed-up content lives in the chunk store and is not touched by an
   update):

   ```sh
   docker compose exec -T postgres pg_dump -U restow -Fc restow > restow-$(date +%F).dump
   ```

   The updater does this itself (see below).
3. **Check that `RESTOW_MASTER_KEY` is backed up offline.** An update never
   changes it, but without it no backup can be read.

## The three kinds of update

Each release states one of these at the top of its *Upgrade Notes*.

### 1. Configuration only

Only values in `.env` change (a new optional variable, a changed setting).

```sh
docker compose up -d
```

`up -d` recreates the containers whose configuration changed. Note that
`docker compose restart` is **not** enough: it restarts the running
containers with their old environment and never picks up a new image.

### 2. New image, no or automatic migrations

The usual case. Restow applies database migrations itself: the `api`
container runs them as the database owner (`DATABASE_MIGRATION_URL`) before
it serves any request, and refuses to start if one fails. The release notes
say whether there are migrations and roughly how long they take.

Built from source (the `docker-compose.yml` at the repository root):

```sh
git fetch --tags
git checkout vX.Y.Z
docker compose up -d --build
```

With the published images (`ghcr.io/restow-backup/restow` and
`ghcr.io/restow-backup/restow-web`, the release stack in `deploy/release/`), name the
version in `.env` and pull:

```sh
# .env
RESTOW_IMAGE=ghcr.io/restow-backup/restow:X.Y.Z
RESTOW_WEB_IMAGE=ghcr.io/restow-backup/restow-web:X.Y.Z
```

The Community build (the Apache-2.0 core without the Business and Service Provider
modules) has images of its own, `ghcr.io/restow-backup/restow-community` and
`ghcr.io/restow-backup/restow-web-community`, with the same tags; an installation
that runs them updates the same way with those two names.

```sh
docker compose pull
docker compose up -d
```

With the recovery lab (`install.sh --with-recovery-lab`, [docs/BAREMETAL.md](BAREMETAL.md)),
name the version in its line as well and recreate it; it runs under its own compose
profile, so the two commands above leave it alone. One lab image serves both builds:

```sh
# .env
RESTOW_LAB_IMAGE=ghcr.io/restow-backup/restow-lab:X.Y.Z
```

```sh
docker compose --profile recovery-lab pull recovery-lab
docker compose --profile recovery-lab up -d recovery-lab
```

Neither these commands nor `install.sh` remove the images of the release before:
every update adds two images of several hundred MB to Docker's image store, and a
disk that fills up stops PostgreSQL. Once the new version runs, remove the images of
older releases, keeping the one that runs now and the one before it (for a rollback
without a download). In the installation directory, with the version that ran
before the update in `previous`:

```sh
previous=W.V.U   # the version before the update; it and everything newer stay
for var in RESTOW_IMAGE RESTOW_WEB_IMAGE; do
  ref=$(sed -n "s/^$var=//p" .env | tail -n 1 | tr -d "\"'")
  repo=${ref%@*}
  case ${repo##*/} in *:*) repo=${repo%:*} ;; esac
  [ -n "$repo" ] || continue
  docker image ls --format '{{.Tag}}' "$repo" | while read -r tag; do
    core=${tag%%-*}   # 0.4.11 of 0.4.11 and of 0.4.11-rc.1
    # Version tags only: latest, beta and other moving tags stay.
    printf '%s\n' "$core" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || continue
    # Strictly older than the version before: it, its pre-releases and newer ones stay.
    [ "$core" != "${previous%%-*}" ] || continue
    [ "$(printf '%s\n%s\n' "$core" "${previous%%-*}" | sort -V | head -n 1)" = "$core" ] || continue
    docker image rm "$repo:$tag"
  done
done
```

The repositories come from `RESTOW_IMAGE` and `RESTOW_WEB_IMAGE` in `.env` (the
`ghcr.io/restow-backup/...` names, their `-community` twins or a mirror's), so the
loop only ever looks at the images this installation runs. It removes only tags
that are a version older than `previous`: `latest`, `beta`, a newer release pulled
ahead of time and anything else stays. `docker image rm` with a name removes only
that name; Docker deletes the image once no other name refers to it and refuses an
image that a container still uses, running or stopped, so the loop cannot take away
what a stack runs (a refusal is printed and the loop goes on). Do not add
`--force`. To see what is there first:
`docker image ls <repository>` with the repository of `RESTOW_IMAGE` (and of
`RESTOW_WEB_IMAGE`). An installation built from source (no `RESTOW_IMAGE` in
`.env`, the images are `restow:local` and `restow-web:local`) has no version tags;
see the next paragraph.

Built from source, every `docker compose up -d --build` leaves the image it
replaces without a name, and the build cache grows. Both can go, for the whole host,
once nothing of theirs is needed any more:

```sh
docker image prune --force               # images without a name that no container uses
docker builder prune --force --filter until=24h   # build cache older than a day
```

`docker image prune -a` and `docker system prune -a` remove every image that no
container uses, also those of other projects on the host and the previous Restow
release; do not use them for this. With the updater, old images are removed after
every successful update ([Old images](#old-images)).

Running jobs get 60 seconds to save a checkpoint when the worker stops
(`stop_grace_period: 60s` on the `worker` service; the worker itself waits
50 seconds for them). A Compose file from before 0.3.5 does not have that
line, so Docker stops the worker after 10 seconds; copy it from the current
`docker-compose.yml`. What happens to the runs in progress is described in
[Runs in progress during an update](#runs-in-progress-during-an-update).

Updating to 0.3.5 converts the backup index of Microsoft 365 backups
(`manifest_objects`) into item versions. The worker does it in the
background after the start, one backup at a time; backups, browsing and
restores keep working meanwhile. Follow it in the worker's log:

```sh
docker compose logs worker | grep "manifest index conversion"
```

Once it says `manifest index conversion finished`, the old table is empty,
and from 0.3.6 on the api hands its disk space back to the file system by
itself: it checks every 15 minutes (only the table's size, which reads no
row) and empties the table as soon as nothing is left in it, then stops
checking. Its log says `the old manifest table was emptied and its disk
space given back`. No restart is needed. It does this as the database owner
(`DATABASE_MIGRATION_URL`, the connection its migration step uses), with one
short connection per attempt that it closes again; no other role gets a new
right. On 0.3.5 itself, restart the api once instead
(`docker compose restart api`): its migration step does the same at every
start.

Updating to 0.4.0 applies nine migrations (0035 to 0043) at the api's start;
they change the schema and backfill only the notification recipients and
webhooks, so they take seconds. File share backup and moving the database
([docs/DATABASE.md](DATABASE.md)) need the `docker-compose.yml` of 0.4.0:
after the update, run the 0.4.0 `install.sh` again in the installation
directory, which replaces the compose file and keeps the previous one as
`docker-compose.yml.bak-<timestamp>`. Everything else runs on the older
file. Proxmox VE nodes show the progress of a running backup and ride out
the update only with restow-pve 0.4.0, which installs itself on the nodes.

Updating to 0.4.1 applies one migration (0052) at the api's start; it adds two
columns and takes seconds. The `docker-compose.yml` of 0.4.0 stays. restow-pve
0.4.1 asks for an update two minutes after it starts, then every six hours, and
installs it once no backup or restore runs on the node.

Updating to 0.4.2 applies six migrations (0053 to 0058) at the api's start; they
add a table, columns and indexes and take seconds. The `docker-compose.yml` of
0.4.0 stays. After the server update, new runs wait while Proxmox VE nodes and
agents install 0.4.2 (up to 15 minutes); stopping a running backup needs
restow-pve 0.4.2 on the node and agent 0.4.2 on the machine. "Keep existing
backups where they are" is refused while containers or file shares have restic
repositories; use "move". An existing installation has no time zone of its own
until an owner chooses one (see "The installation's time zone" below).

Updating to 0.4.3 applies no migration, and the `docker-compose.yml` of 0.4.0
stays. Proxmox VE nodes on restow-pve 0.4.2 install 0.4.3 in the step after the
server update (or with **Update nodes and agents now**, see below). Nodes on
restow-pve 0.4.1 ignore that step and "update now"; they update with their own
check, or by hand once no backup or restore runs on the node:
`/opt/restow-pve/bin/restow-pve update`, then restart the PVE daemons
(`systemctl restart restow-pve pvedaemon pvestatd pveproxy pvescheduler`). From
0.4.3 on restow-pve restarts the daemons itself after every update it installs.
Demo hosts can let the demo follow the releases, whose demo images are now
published with them (deploy/demo/README.md).

Updating to 0.4.4 applies four migrations (0059 to 0062) at the api's start: the
tables of the archive capture, new columns and indexes on `archive_items` and
`backup_jobs`, two indexes on `manifest_versions` for the restore explorer, and
the capture ways of the mail jobs that already archive.
The indexes are built inside the migration (see below); on a large archive or
`manifest_versions` table the start takes longer. The `docker-compose.yml` of
0.4.0 stays and no environment variable becomes required. Mail jobs that
archive keep doing exactly what they did: migration 0062 gives each of them
Exchange journaling only for Microsoft 365 mailboxes and no capture way yet for
IMAP and Google Workspace accounts (waiting for a choice), so no capture from the
mailboxes and no takeover of existing mail starts by itself. With a Business or
Service Provider license, the archive page names the jobs where Graph or IMAP
archiving could be switched on, and the job editor says at the IMAP card that no
way is chosen yet; switching a way on in the job starts it, with a one-time
takeover of the mail already in the mailbox. Jobs created after the update, and a
job that switches archiving on, start with the defaults (Graph for Microsoft 365,
IMAP sync for IMAP and Google Workspace). Graph capture is notified of new mail only when the installation's
public URL is `https://` on port 443 and reachable from Microsoft; otherwise every
mailbox is polled every 15 minutes. The journal receiver's limits per sending IP
(`JOURNAL_RATE_PER_IP`, now 600 per minute) and per address
(`JOURNAL_RATE_PER_ADDRESS`, 300) and the capture settings (`ARCHIVE_*`) are
optional; `.env.example` lists them.

From 0.4.0 on, S3 endpoints must use `https://` (or `http://` only on `localhost`,
`127.0.0.1`, `[::1]`). A repository or default repository that already uses `http://`
to another host keeps working after the update, so no backup stops; its card (or
Installation → Default repository, also for `S3_ENDPOINT` in `.env`) asks you in red to
switch it to HTTPS, and changing its location requires `https://`. Test and
development setups with an object store on the compose network set
`S3_ALLOW_INSECURE=true` in `.env`. Details: [docs/STORAGE.md](STORAGE.md), "Encrypted
transport (HTTPS)".

One of the 0.4.0 migrations (`0049_perf_indexes`) adds six small partial indexes
for large installations: on `jobs` (two), `endpoint_runs`, `file_share_runs`,
`pve_runs` and `pve_tasks`. They hold only the rows a few background queries
read (finished backups that have a restore point, the active jobs, the
Proxmox VE backups waiting for their node), but each build reads its whole
table once, and the migrator runs every migration in one transaction, where
Postgres cannot build an index `CONCURRENTLY`: while an index is built, writes
to its table wait. The api serves no request until the migrations are done,
so nothing is lost; the start just takes longer. Expect about a minute per
ten million rows of the table on SSD storage (count them with
`SELECT count(*) FROM jobs;` and the like beforehand), seconds on most
installations, and several minutes for the `jobs` table of a large one.

The same holds for the 0.4.4 migrations `0060_archive_capture` (five indexes on
`archive_items`, one row per archived mail; three of them read every row, the two
partial ones start empty) and
`0061_explorer_parent_index`: two indexes on
`manifest_versions`, the backup index of Microsoft 365 mailboxes, OneDrives and sites,
which the restore explorer lists folders from. That table is usually the largest of an
installation (one row per mail, file or event, and per change of one); during the build,
backups of Microsoft 365 wait to record their restore point. Count it beforehand with
`SELECT count(*) FROM manifest_versions;` and plan the update outside the backup window
when it holds tens of millions of rows.

If the updater ever wrote `RESTOW_IMAGE` and `RESTOW_WEB_IMAGE` into `.env`,
those two lines decide which images the services run. Change them, or remove
them to go back to building from the source checkout. `RESTOW_UPDATER_IMAGE`
names the updater's own image; the updater writes it only pinned by digest
(see [The updater updates itself](#the-updater-updates-itself)).

Watch the migrations and the start:

```sh
docker compose logs -f api
```

The log shows `restow: applying database migrations`, then
`restow: starting role 'api'`.

### 3. Manual steps

A release that needs anything beyond the commands above (a new required
variable, a changed Compose file, a one-off command) lists every step, in
order, under *Upgrade Notes* and *Breaking Changes*. Do them in that order,
before or after `docker compose up -d` exactly as written. The updater
cannot know about such steps: it applies the image and restarts the
services. Read the notes first, and update by hand when they list anything
else.

## The Updates tab

Installation, Updates (provider administrators; changing anything, including
*Check now*, needs the provider team's owner role). It shows the running version, the release
channel, the newest version with its tag and release date, a link to the
release notes (and the notes themselves, rendered safely, collapsed), the
status of the last check and whether an update is available.

### Turning the check on

The check is **off** until an administrator turns it on. When it is on, Restow
reads the release list of the update source every six hours (shortly after the
api starts, too, when the last check is older than that) and whenever you press
*Check now*. That is four requests a day, far below what GitHub allows without a
token. It only reads that list: no request carries any data about your
installation, and the result is cached. If the check fails, the tab says why
and keeps showing the last good result:

| Reason                    | Meaning                                                                        |
| ------------------------- | ------------------------------------------------------------------------------ |
| Rate limited              | The source refused more requests for now; the tab shows when it lifts.         |
| Token rejected            | The access token is wrong, expired or revoked.                                 |
| Not found                 | The repository does not exist, or it is private and no token is stored.        |
| Access forbidden          | The token may not read the releases of that repository.                        |
| Source error / no answer  | The source answered with a server error, timed out or could not be reached.    |
| Not a release list        | The address answered, but not with releases.                                   |
| No release published      | The repository has no release yet.                                             |
| Redirect refused          | The source redirected to another host; Restow does not follow it.              |

### Where an available update shows

When a check finds a newer release, provider administrators see it without opening the tab:

- A small blue dot (the accent colour, never green) beside *Version x.y.z* in the sidebar
  footer, on the menu entry *Server & operation* and on *Updates* in the list of sections of
  the installation page. The dot breathes gently unless the system asks for reduced motion;
  its text for assistive technology is "Update to x.y.z available".
- A slim blue bar above the top bar, in the place of the maintenance bar: "Restow x.y.z is
  available", with a link to the release notes and one to the Updates tab. The provider
  team's owner role, which may install an update, sees it; the bar can be closed, and
  closing it is remembered in this browser for that version only. A newer release shows it
  again. It never shows to tenant users. While an update is planned, announced or running,
  the maintenance bar takes its place.
- The notification bell and the alert rules (event `update.available`) announce each
  version once, as before.

The browser reads the version again every 15 minutes and when its window gets focus, so a
tab left open shows a release that the six-hourly check found within a quarter of an hour.

### Source, channel and token

- **Source.** The default is the public releases of
  `https://github.com/restow-backup/restow`. You can point it at another repository:
  a GitHub repository or a Forgejo or Gitea repository (their releases API is
  compatible), for example `https://git.example.com/acme/restow`. Only `https`
  addresses are accepted, without credentials in the URL. The check connects to
  public addresses only: an address in a loopback, private or link-local network
  (for example a Forgejo on your LAN, or a host name that resolves there) is
  refused, unless the operator names its host in `RESTOW_UPDATER_SOURCE_HOSTS`
  (see [Two modes](#two-modes)). Every resolved address is checked when the
  connection is made, and a refused address reads the same as one that does not
  answer. Installing from another repository than the default is a separate
  decision of the operator; see [Two modes](#two-modes).
- **Channel.** *Stable* offers stable releases only. *Beta* also offers
  pre-releases (`0.3.0-rc.1`). Versions are compared as Semantic Versions, so
  a pre-release precedes its release.
- **Access token.** For a private repository, store a read-only access token.
  It is kept encrypted in the database (the same way as other installation
  secrets), used only as an `Authorization` header to the source's own host,
  never shown again (the tab only says whether one is stored, and lets you
  replace or remove it), and never written to a log or the audit log. If you
  point the source at another host, the stored token is removed instead of
  following you there. A private repository is built from source (see below).

Changing the source or the access token needs a recent sign-in, see
[Confirming it is you](#confirming-it-is-you).

`RESTOW_UPDATE_CHECK_URL` is an environment override that predates the tab and
keeps working. Precedence, from strongest to weakest:

1. `RESTOW_UPDATE_CHECK_URL`, when set to an `https` address. The check is on,
   the source is that address, and the tab shows it read-only. No stored token
   is sent to it. Being the operator's own setting, it may point at an internal
   address. Accepted: a GitHub `https://api.github.com/repos/<owner>/<repo>/releases`
   (or `.../releases/latest`), a Forgejo or Gitea `.../api/v1/repos/<owner>/<repo>/releases`,
   or any other `https` address that returns the same JSON. The channel can
   still be changed in the tab.
2. The settings of the tab (switch, source, channel, token).
3. The defaults: off, the public project releases, stable.

### The alert for a new version

Once per new version, Restow raises an "Update available" alert: an entry in
the notification bell of the provider administrators, and the alert rules (on each
tenant's page, Notifications) that list the event *Update available* (e-mail, webhook), in
every tenant. A rule for this event can be created by provider administrators
only; a tenant's own administrators are not told about your updates. The same
version never raises it twice. With a Business or Service Provider key that restricts
updates, the alert names the newest release the key covers; a release it does not cover
shows on the Updates page only.

The integration API (`GET /api/v1/status`, `VersionInfo`) reports the same
state: `running`, `latest`, `updateAvailable`, `updateCheck`, and the fields
`channel`, `latestTag`, `publishedAt`, `checkError` and `maintenance` (an
announced or running update).

## The opt-in updater

The Updates tab shows an **Install** button only when the updater service is
running. Without it, the tab shows the manual steps of this page instead.

### Security note: read this before you enable it

The updater mounts the **Docker socket**. Access to the Docker socket is
root-equivalent access to the host: whoever can make the updater do
something can start any container with any mount, read any file and change
anything on the machine. That is why it is a Compose profile that does
nothing until you start it, and why it is built as small as it can be:

- It is a separate process and container (`ROLE=updater`): the same application
  image, there is no separate updater image, but its own pinned copy of it
  (`RESTOW_UPDATER_IMAGE`, pinned by digest, see below). It
  has no database access and no application secret: it does not get `.env` as
  an environment, so no database password and not `RESTOW_MASTER_KEY`. (It does
  read and rewrite the `.env` file in the mounted project directory, because it
  has to change the image lines; it takes the database user and name from
  it for the backup, and registers every credential-like value in it so that
  none can reach a log.)
- It listens only on the internal Docker network. No port is published.
- The api authenticates to it with a secret the updater generates on its
  first start into a Docker volume (`restow-updater-shared`, mounted read-only
  into the api). The secret is never in the repository, `.env` or any log.
- The read-only status the maintenance page shows (phase, step, progress, a
  failure code) is the only thing the public edge forwards to it. It names no
  version and nothing about the installation; signed-in users see the versions
  in the web interface.
- Its own image never follows `RESTOW_IMAGE`, the line every update rewrites. It
  runs `RESTOW_UPDATER_IMAGE`, pinned by digest, and moves to a new image only
  after an update in image mode succeeded whose images passed the signature
  check below: then it pins that release's verified application image, by
  digest, and recreates itself. No person checks that image; the release
  workflow's signature does ([The updater updates itself](#the-updater-updates-itself)).
  It never runs an image it built from source. It refuses to update while
  `RESTOW_UPDATER_IMAGE` is empty and the Compose file would take the updater's
  image from `RESTOW_IMAGE` (the blocker "updater image not pinned").
- In image mode it installs only release images signed by the project's
  release workflow (see [What is verified](#what-is-verified)).
- `source` mode, which builds an image from a repository, is off unless the
  operator names that repository in `RESTOW_UPDATER_SOURCE_HOSTS` on the host.
  Nobody can switch it on from the web interface.
- Changing the update source or token and announcing an update need a sign-in
  from the last ten minutes, on top of the provider team's owner role
  ([Confirming it is you](#confirming-it-is-you)).

If you would rather not have this on your host, do not enable it: updating by
hand is fully supported and takes a few commands.

### Enabling it

Run this once, on the server, in the directory that holds `docker-compose.yml`
and `.env` (`/opt/restow` for an installation made with the install script):

```sh
docker compose --profile updater up -d
```

Nothing has to be set in `.env` for it, and choosing an update source under
Installation, Updates does not start it: only this command does.

- **There is no separate updater image.** The updater is the application image
  (the one in `RESTOW_IMAGE`, for example
  `ghcr.io/restow-backup/restow-community:0.2.1`) started with `ROLE=updater`;
  every release image since 0.2.0 contains it. `RESTOW_UPDATER_IMAGE` is
  optional. While it is empty, the release stack's Compose file starts the
  updater from `RESTOW_IMAGE`, and on that first start the updater writes
  `RESTOW_UPDATER_IMAGE` into `.env` itself, pinned by digest to the image it
  runs (`ghcr.io/restow-backup/restow:0.2.1@sha256:...`). Pinning changes
  nothing that runs; it only makes sure that the next rewrite of `RESTOW_IMAGE`
  does not reach the updater. If it cannot pin (a locally built image has no
  registry digest, `.env` is not writable), the tab shows the blocker "updater
  image not pinned" and no update starts.
- **The project directory.** The Compose file mounts the directory at
  `/project`, and the updater reads its path on the host from that mount.
  `RESTOW_PROJECT_DIR` (the absolute path, which the install script sets) is
  optional: when it is set, the directory is mounted at the same path instead.
- **The build.** The updater installs the images of the build it runs from: the
  full build updates to `restow` and `restow-web`, the Community build to
  `restow-community` and `restow-web-community` (the image says which,
  `RESTOW_IMAGE_VARIANT`). Starting it from `RESTOW_IMAGE` keeps it on the
  build of the installation. If you set `RESTOW_UPDATER_IMAGE` yourself, use an
  image of the same build: an updater of the other build refuses every update,
  because the digests the api reads from the release notes are those of the
  api's own build. The one exception is the explicit switch of a Community
  installation to the full build ([Switching to the full build](#switching-to-the-full-build)).

To check the image's signature before you give it the Docker socket (the
install script already did this for the images it installed):

```sh
cosign verify ghcr.io/restow-backup/restow:X.Y.Z \
  --certificate-identity https://github.com/restow-backup/restow/.github/workflows/release.yml@refs/tags/vX.Y.Z \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Then open Installation, Updates. The Install card says whether the updater is
ready or what blocks it (Docker not reachable, Docker command line image not
pulled yet, Compose file not found, project directory not matching
`RESTOW_PROJECT_DIR`, `.env` not writable, not enough free space, the updater's
image not pinned). The first start pulls the Docker command line image (see
below), which needs access to Docker Hub; until then the card says it is
preparing.

To remove it again: `docker compose --profile updater rm -sf updater`. The
updater's volume (`restow-updater`, holding the database dumps) stays until you
remove it with `docker volume rm`.

### The updater updates itself

After an update in **image** mode succeeded, and only when the release's images
passed the signature check of [What is verified](#what-is-verified) in that
run, the updater moves itself to the same release:

1. It asks Compose which image the `updater` service would run with
   `RESTOW_UPDATER_IMAGE` set to the release's application image by the
   verified digest (`<repository>:<version>@sha256:<digest>`). If the Compose
   file does not take the updater's image from that variable, nothing is
   written.
2. It writes that reference into `RESTOW_UPDATER_IMAGE`: a digest, never a tag,
   so what runs next is exactly the content whose signature was checked.
3. A short-lived helper container (the pinned Docker command line image, no
   network of its own) runs
   `docker compose --profile updater up -d --no-deps updater` in the project
   directory: a process cannot recreate its own container from inside.
4. The new updater reports in with the new version, and the tab shows it.

**The mounter follows.** When the installation runs the opt-in mounter for NFS
network shares (docs/MOUNTS.md: a `mounter` container exists or
`RESTOW_MOUNTER_IMAGE` is set), the updater moves it to the same verified
image, before step 3: it waits while the mounter changes a share (up to ten
minutes), checks that the Compose file takes the mounter's image from
`RESTOW_MOUNTER_IMAGE`, writes the image there by digest and has a helper
container run `docker compose --profile mounts up -d --no-deps mounter`. Every
rule below applies to it as well: no `source` mode, no switched-off signature
check, nothing with `RESTOW_UPDATER_SELF_UPDATE=false`. A mounter that did not
follow is shown in the tab with the reason and the commands that finish it; it
fails neither the update nor the updater's own move
([docs/MOUNTS.md, "Updates"](MOUNTS.md#updates)).

It never moves itself after an update built from source (nothing is signed
there), when the signature check is switched off
(`RESTOW_UPDATER_VERIFY_SIGNATURES=false`) or when you switch it off with
`RESTOW_UPDATER_SELF_UPDATE=false` in `.env` (then recreate the updater). In
those cases the tab says that the updater runs an older version and shows what
to do by hand: set `RESTOW_UPDATER_IMAGE` to the image in `RESTOW_IMAGE` and run
`docker compose --profile updater up -d updater`.

If the self-update fails, the application update stays successful. The tab
shows a warning with the reason and the command that finishes it:
`docker compose --profile updater up -d updater` (`.env` already names the
verified image). If a new updater does not start at all, put the previous value
back into `RESTOW_UPDATER_IMAGE` (the updater's log names it) and run the same
command.

**The trust model.** The container that holds the Docker socket is root on the
host, so its image matters more than any other. Up to 0.2.0 a person decided
when it changed. Now the release workflow's keyless signature decides: the
updater moves only to an image that Sigstore's transparency log records as
signed by `release.yml` of exactly the tag being installed, and only by the
digest that signature covers. Whoever can make the project's release workflow
sign an image can therefore replace the updater, as they could already replace
the application with it. If that is not acceptable for you, set
`RESTOW_UPDATER_SELF_UPDATE=false` and move the updater by hand.

### Switching to the full build

A Community installation (`restow-community`, `restow-web-community`) has a section
Installation, Edition. It says which build runs, what the Business and Service Provider
modules add, and switches to the full build of the version it runs now:

- **With the updater** (ready, published images): *Switch to the full build* announces
  the switch like an update, with a lead time and a countdown for everyone, and needs
  the provider team's owner role and a recent sign-in. The api reads the release of the
  running version once from the update source (also when the scheduled check is off) and
  takes the digests of the full images from its notes (`restow:` and `restow-web:`).
  The updater then runs the normal pipeline: it verifies both full images against the
  release workflow's signature of that tag, dumps the database, writes
  `RESTOW_IMAGE=ghcr.io/restow-backup/restow:<version>` and
  `RESTOW_WEB_IMAGE=ghcr.io/restow-backup/restow-web:<version>` into `.env`, recreates
  the services and rolls back to the Community images if the full build does not
  start (both builds share one migration set, so nothing is migrated). A recovery lab
  is verified and moved along as in any update ([The recovery lab](#the-recovery-lab)). A mirror is
  respected: `.../restow-community` becomes `.../restow` in the same registry. When the
  switch succeeded the updater moves itself to the full image too, by the verified
  digest ([The updater updates itself](#the-updater-updates-itself)), so later updates
  stay on the full build. If that self-update is off or fails, move the updater by
  hand, as the tab says: until then it refuses further updates, because it would
  install Community images on a full installation.
- **Without the updater**, the section shows the two `.env` lines to copy and
  `docker compose pull && docker compose up -d`.

Only this one direction exists: the updater refuses a switch on a full installation,
and the protocol has no switch to Community (data of licensed features may need
modules the Community build does not have).

A license key can be entered in the same section before the switch. The Community
build keeps it, unread and unverified, in the encrypted secret store (kind
`pending_license_key`); it unlocks nothing there. When the full build starts, and
whenever its License page is opened, it verifies the key exactly like one entered on
that page and installs it, then removes the stored text; a key that does not verify is
removed and the rejection audited (`license.pending_key.rejected`).

### Two modes

Restow picks the mode from the update source and shows it in the tab:

- **Image** (the default source, the project's public releases): verifies and
  pulls `ghcr.io/restow-backup/restow:<version>` for the application and
  `ghcr.io/restow-backup/restow-web:<version>` for the web edge
  (`restow-community` and `restow-web-community` on a Community installation; see
  [What is verified](#what-is-verified)), writes the two image references into
  `.env` (`RESTOW_IMAGE`, `RESTOW_WEB_IMAGE`) and recreates the services. If a
  release publishes no web image digest, the web edge stays as it is and the
  run says so. Where `.env` names the recovery lab's image (`RESTOW_LAB_IMAGE`),
  the lab moves along: see [The recovery lab](#the-recovery-lab).
- **Source** (any other repository, for example your private Forgejo): downloads
  the tagged archive of the repository, with the stored token in an
  `Authorization` header (never in a URL, a command line or a log), builds the
  application and web images locally with `docker build` (the Dockerfile targets
  `runtime` and `web`, or `runtime-community` and `web-community` on a Community
  installation), then recreates the services the same way.

  What is built there runs as the application, with the database and the
  master key. Source mode is therefore **off** unless the operator names the
  repository in `.env` and recreates the updater:

  ```sh
  # One repository (recommended), several separated by commas, or a whole host:
  RESTOW_UPDATER_SOURCE_HOSTS=git.example.com/acme/restow
  ```

  ```sh
  docker compose --profile updater up -d updater
  ```

  An entry is `host/owner/repository` (only that repository) or `host` (every
  repository on that host). GitHub repositories are named `github.com/owner/repo`;
  a bare `github.com` would allow every repository on GitHub, so do not use it.
  Until the repository is listed, the tab says so and offers no install button;
  the updater refuses the request as well (it does not take the api's word for
  it). The api reads the same variable to let the update check reach the listed
  host on a private network.

### Alpha builds

For testing a fix before it is released, the project publishes **unsigned alpha builds**:
every build of the `alpha/*` branches (`.github/workflows/alpha.yml`) pushes the images to
`ghcr.io/restow-backup/restow-alpha` and `ghcr.io/restow-backup/restow-alpha-web` and announces
itself as a pre-release of `https://github.com/restow-backup/restow-alpha`, with the image
digests in the notes like a release. They are not signed, not smoke-tested and not meant for
production data.

Once, on a test installation, in `.env`:

```sh
RESTOW_UPDATER_IMAGE_REPOSITORY=ghcr.io/restow-backup/restow-alpha
RESTOW_UPDATER_WEB_IMAGE_REPOSITORY=ghcr.io/restow-backup/restow-alpha-web
RESTOW_UPDATER_VERIFY_SIGNATURES=false
```

then `docker compose --profile updater up -d updater`. From then on, on this tab: *Use the alpha
channel* (sets the source to the alpha repository and the channel to Beta), save, check, install.
The tab warns while the updater does not verify signatures and while the alpha repository is the
source; each run records `signatureVerified: false`. The digest the alpha release published is
still required and the pulled image must carry it. To go back to the signed releases, remove the
three lines, recreate the updater and use the default source again.

### What is verified

In **image** mode, before anything is stopped:

1. The release must publish the digest of the application image (the release
   notes carry `restow: sha256:...`, or `restow-community: sha256:...` for the
   Community build, see below). A release without one is refused: the tab does
   not offer it, and the updater ends the run as *unchanged* with
   `fetch.digest_missing`. The web edge changes only when the release also
   publishes `restow-web: sha256:...` (`restow-web-community: sha256:...`), and
   the recovery lab, where it runs, only when it publishes `restow-lab: sha256:...`.
2. Each image is checked in the registry, by that digest, with
   [cosign](https://docs.sigstore.dev/cosign/) (keyless): it must carry a
   signature whose certificate was issued by
   `https://token.actions.githubusercontent.com` for exactly
   `https://github.com/restow-backup/restow/.github/workflows/release.yml@refs/tags/v<version>`,
   the release workflow run of the version being installed, and the signature
   must be in Sigstore's transparency log. A digest someone typed into release
   notes, an image built anywhere else and the image of another release all
   fail this (`fetch.signature_invalid`, *unchanged*, nothing pulled).
3. Only then is the tag pulled, and the local image must carry the verified
   digest (`fetch.digest_mismatch` otherwise).

cosign runs in a short-lived container of
`ghcr.io/sigstore/cosign/cosign:v3.1.3` pinned by digest (the version the
release workflow signs with), without capabilities, read-only, through the same
Docker daemon. It needs outbound HTTPS to the registry (`ghcr.io`) and to
Sigstore's trust root (`tuf-repo-cdn.sigstore.dev`). The run records
`signatureVerified` and the tab shows it.

If you mirror the images (`RESTOW_UPDATER_IMAGE_REPOSITORY`), copy the
signatures with them (`cosign copy`); otherwise every update fails the check. A
test installation without signed images can switch the check off with
`RESTOW_UPDATER_VERIFY_SIGNATURES=false` in a Compose override of the updater
service (it is deliberately not in `docker-compose.yml`); the digest is still
required and checked, and every run says that the signature was not checked.

In **source** mode nothing is signed: the archive is fetched over https from a
repository on the operator's allowlist, with the stored token if there is one,
and built as it is. The updater checks the host and repository against the
allowlist, the size of the archive and that it holds a `Dockerfile`; it does
not check who wrote the code, a signature of the tag, or what the `Dockerfile`
does. Trust in that repository is the whole protection, which is why only the
operator can allow it.

The two helper images run with pinned digests too: the Docker command line
image (`docker:27-cli`, see below) and cosign. `RESTOW_UPDATER_CLI_IMAGE` and
`RESTOW_UPDATER_COSIGN_IMAGE` accept only references with a digest.

### Confirming it is you

Changing the update source, storing, replacing or removing the access token,
and announcing an update (also with a lead time of zero) need, besides the
provider team's owner role, a sign-in from the last ten minutes: with a
passkey, or the password together with the authenticator code (or an OIDC
sign-in). An older session gets a "Confirm it is you" dialog. With a passkey
you confirm in place and the change is made right away; otherwise you sign in
again and come back to the tab to repeat it. Switching the check on or off, the
channel, *Check now*, cancelling and dismissing need no fresh sign-in. The API
answers such a request from an older session with `403`
`urn:restow:problem:recent-sign-in-required`.

### What an update does

The administrator picks the version and a lead time (immediately, 1, 5, 15, 30
minutes or 1 hour) and confirms. Opening the install dialog checks for releases
once more first (0.6.2): the last check may be up to six hours old, and a release
published since (a hotfix after the version the tab announced) is then offered as
well, chosen as the newest, with a line that names it; every newer release the
licence key covers can still be chosen instead. Until that check answers nothing
can be chosen; if it fails, the dialog keeps the list of the last successful check
and says so. With the check switched off, the dialog uses the last check as before. From then on **every signed-in person**, not
only administrators, sees a banner with a live countdown, and a toast when it
is announced. Cancelling is possible until the update starts. At the start,
everyone sees a full-screen notice with the steps and the progress.

1. **Prepare.** Checks that Docker answers, the Compose file is there, `.env`
   is writable, there is room for the update ([Disk space](#disk-space)), the
   database is not being moved ([docs/DATABASE.md](DATABASE.md)), the target is newer than the running
   version, that the Compose file takes the image of api, worker,
   scheduler and web edge from `RESTOW_IMAGE` and `RESTOW_WEB_IMAGE` (so a
   mixed-version installation cannot result), and that it does not take the
   updater's own image from them.
2. **Verify and download, or build.** Image mode verifies the signatures first
   ([What is verified](#what-is-verified)). Nothing is stopped yet: a failure
   here changes nothing.
3. **Database backup.** `pg_dump -Fc` of the database into the updater's
   volume, checked for readability; the last three are kept (plus the one a
   run that needs attention depends on, so never fewer than you need).
4. **Stop worker and scheduler.** Running jobs get up to 60 seconds to save a
   checkpoint and stop. They continue after the restart from their last
   checkpoint, and the stop does not use up one of their attempts. Machine and
   Proxmox VE backups that run on the agents are not stopped (see
   [Runs in progress during an update](#runs-in-progress-during-an-update)).
5. **Start the new version.** The api is recreated with the new image and
   applies its database migrations as it starts.
6. **Health check.** Waits until the api reports ready and the new version
   (it gives up at once when the api container keeps restarting); then starts
   worker and scheduler, then recreates the web edge, then the recovery lab
   where it runs ([The recovery lab](#the-recovery-lab)).
7. **Done.** Old dumps beyond the three kept and the fetched sources are removed.
   Once the run is recorded as succeeded, the images of releases older than the
   previous one are removed ([Old images](#old-images)).

While the api restarts, the edge answers browsers with a static maintenance
page (in the browser's language, light or dark) and answers API calls with a
`503`; the web interface treats that as "the server is restarting" and reloads
by itself once the new version answers.

#### The recovery lab

An installation with the recovery lab (`install.sh --with-recovery-lab`,
[docs/BAREMETAL.md](BAREMETAL.md)) has `RESTOW_LAB_IMAGE` in `.env`. In image mode the
updater moves that line to the lab image of the target version
(`ghcr.io/restow-backup/restow-lab:<version>`, one image for both builds and so also
for [the switch to the full build](#switching-to-the-full-build)) and handles it like
the other images:

- it checks the lab image's signature in the registry by the `restow-lab:` digest of
  the release notes, with the same signer, before anything is pulled
  ([What is verified](#what-is-verified)); a lab image without a valid signature, or
  a pulled lab image with another digest, ends the run as *unchanged*;
- it pulls the lab image before anything is stopped;
- it writes `RESTOW_LAB_IMAGE` together with the other two lines and recreates the
  `recovery-lab` service after the web edge;
- a rollback ([When something goes wrong](#when-something-goes-wrong)) puts the
  previous lab line back byte for byte and recreates the lab with it, under the same
  condition as the other images: only while no migration ran.

An installation without the lab (no `RESTOW_LAB_IMAGE` line, or an empty one for a lab
built locally as `restow-lab:local`) is untouched: nothing of the lab is verified,
pulled, written or started. A release that publishes no `restow-lab:` line leaves the
lab on its image, and the run says so. Source mode builds no lab image, so the lab
keeps its image there too. If the lab does not start after an otherwise successful
update, the update still counts as succeeded (the application runs the new version);
the run's log says so and names the command that starts it:
`docker compose --profile recovery-lab up -d recovery-lab`. The images of older lab
releases are not part of [Old images](#old-images); remove them by hand with
`docker image rm ghcr.io/restow-backup/restow-lab:<old version>`.

State lives in the updater's volume (`status.json`), so it survives the api
restarting. The audit log records checks, scheduling, cancellation, start,
success and failure of an update (`update.check`, `update.scheduled`,
`update.cancelled`, `update.started`, `update.succeeded`, `update.failed`); the
individual steps are in the updater's status and log, not in the audit log.

### Runs in progress during an update

Before you confirm, the dialog counts what runs and waits right now, in every
tenant: runs of Microsoft 365 and mail (backups, restores, imports, exports,
restore checks), of servers and clients, of Proxmox VE and of file shares.
With runs in progress it asks what happens to them:

- **Wait until they finish.** The update is announced (its countdown starts)
  once nothing runs any more, after two hours at the latest.
- **Stop them cleanly** (the default). Runs of Microsoft 365 and mail save a
  checkpoint and stop within a minute; they go back to the queue and continue
  after the update. Runs on the agents (servers, clients, Proxmox VE) and of file
  shares are not stopped by the update, so it waits for them, 30 minutes at the
  latest. (Since 0.4.2 an administrator can stop them one by one in the web app;
  see docs/PVE.md and docs/AGENT.md, "Stopping a backup".)
- **Do not wait.** The update is announced right away, as before 0.4.0.

In every case **no new run starts** from the confirmation until the update is
over: the scheduler plans nothing (schedules that fall due meanwhile run on its
first pass afterwards, nothing is skipped), the worker takes no new job from its
queues, file share runs and Proxmox VE backup tasks wait, and the agents of
servers and clients start no backup (see below). This state is kept in
the database (`job_start_pause`), so it holds while the services restart.
Everyone who is signed in sees a banner while the update waits; once it is
announced, the countdown banner takes over. The pause lifts by itself when the
update has finished or was cancelled, and in any case a few hours later (the
longest wait, the lead time and two hours for the update), so an installation
is never left paused. The audit log records `update.jobs_paused` and
`update.jobs_resumed`.

While the update waits, the Updates tab shows what still runs and until when it
waits at the latest. **Start now** announces it at once (what still runs when it
starts is stopped), **Cancel** drops it and new runs start again. Should the
updater refuse the update when the wait is over (it became unavailable or
blocked meanwhile), new runs start again and the administrators get a notice in
the bell.

What happens to a run that the update stops:

- **Microsoft 365, IMAP and mail.** It saves a checkpoint, goes back to the
  queue and continues from there after the update. A stop by an update or a
  restart never uses up one of its attempts (also without a checkpoint), for up
  to 21 days after the run first started. Only when a run has no attempt left
  does it end as failed; its explanation then says that its checkpoint was
  discarded and the next run starts over. Restore points of earlier runs are not
  affected.
- **A worker that was killed** instead of stopped (the stop timeout ran out, the
  host went down) cannot hand its jobs back. The next worker finds them two
  minutes after its start: a job that is still marked as running but started
  before every live worker goes back to the queue with its attempt, and its run
  shows as interrupted. Without this, the job waited for its expiration (23
  hours for a backup).
- **Proxmox VE.** The node helper keeps sending the blocks, the commit and the
  end of a running backup for five minutes while the server is unreachable
  (restow-pve 0.4.0; older helpers about 30 seconds), which covers an update with
  its database migrations. A backup run whose end never reached the server is
  closed as soon as the node's heartbeat no longer lists it (restow-pve 0.4.0),
  otherwise after 48 hours.
- **Servers and clients.** A request of the agent that is in flight while the api
  restarts fails. The run counts as interrupted (not as a failed backup) only
  when the server is still unreachable at its end; otherwise it ends as failed
  and the next scheduled run backs up again. Wait or stop cleanly to avoid this.

**The agents of servers and clients wait for the pause** (agent 0.4.0). The
answers to an agent's configuration request and heartbeat say whether new runs
are paused (`startsPaused`), and the agent asks again every minute while they
are. While paused, or while the server does not answer (the api restarting), a
backup that falls due, a retry and a catch-up wait and start once the pause is
over and the server answers again. Such a wait is neither a missed backup (the
catch-up rules of an agent policy do not apply to it) nor a failed one. A run
that is already running continues and is counted (and waited for) by the dialog
as before. **Back up now** from the web interface stays a waiting task on the
server and is handed to the agent with its first heartbeat after the pause,
whatever the agent's version; `restow-agent backup-now` on the machine says that
the instance is being updated and waits (Ctrl-C stops waiting, nothing was
started). An agent older than 0.4.0 does not know the pause: a backup its own
schedule starts during the pause runs, as before.

An update by hand (`docker compose pull && docker compose up -d`) does none of
the waiting: the worker gets its 60 seconds, and everything above about stopped
runs applies.

### Nodes and agents

Since 0.4.2 the Proxmox VE nodes (restow-pve) and the agents of servers and
clients follow the server. Once the updated server runs, the pause of new runs
does not lift at once: it moves to the phase `fleet` (audit
`update.fleet_started`) and every node and agent behind the new release is told
with its next heartbeat to update now. They install the signed release only
while idle; during the pause they are. The pause lifts as soon as every
reachable node and agent reports the new version (`update.jobs_resumed` with
`reason: fleet_done`), and after 15 minutes in any case (`fleet_deadline`).
Reachable means: called within the last seven minutes. An agent whose tenant (or
the machine itself) paused agent updates is not waited for.

The Updates tab shows the progress (updated, updating, not reachable, updates
paused) and lists the ones still to come with their tenant and last contact.
For the ones that were not reached it shows the command for an update by hand:

```
/opt/restow-pve/bin/restow-pve update                        # Proxmox VE node, as root
sudo restow-agent update                                     # agent 0.4.2 or later (Linux, macOS)
sudo systemctl restart restow-agent                          # Linux agent before 0.4.2 (checks a minute after it starts)
sudo launchctl kickstart -k system/com.restowbackup.agent    # macOS agent before 0.4.2
```

`restow-agent update` installs the offered release at once through the same signed
download as the automatic self-update and restarts the service; while a backup runs on the
machine it refuses ("a backup is running; the update waits") and the agent updates itself
once it is idle. The Updates tab names the command that fits each agent's version.

A node's page and a machine's page also have **Update to <version>** whenever a
newer release is offered, outside an update as well.

**Update nodes and agents now** (0.4.3). When the server already runs the new
release but no update led into this step (it was updated by hand, or the
announcement's answer was lost), nodes and agents that are behind show as
"Update available" on the Updates tab, and an administrator with every tenant
can start the step from the same card: the pause of new runs and everything
above apply as after an update (at most 15 minutes; audit
`update.fleet_started` with `manual: true`). It is not offered while an update
waits for runs, is announced or runs.

Proxmox VE nodes load the storage plugin into pvedaemon, pveproxy, pvestatd and
pvescheduler. Since 0.4.3 restow-pve restarts those four after every update it
installs (as the installer does), and `restow-pve update` restarts the
restow-pve service as well. Nodes on restow-pve 0.4.1 do not act on "update
now" at all; they update with their own check (two minutes after the service
starts, then every six hours) or by hand. A node that a release before 0.4.3
updated restarts the PVE daemons once by itself after the new release starts;
to do it at once:

```
/opt/restow-pve/bin/restow-pve update
systemctl restart restow-pve pvedaemon pvestatd pveproxy pvescheduler
```

### At a chosen time

The install dialog offers **From now** (with a lead time, as before) or **At a
date and time**: a date and a time in the installation's time zone (see below;
the dialog names it) and a countdown before it. The server keeps the plan (`settings.planned_update`, audit
`update.planned`) and confirms it the countdown before the chosen time exactly as
if it had been confirmed then: the same checks, the chosen handling of runs in
progress, the same countdown for everyone. Nothing pauses before. Everyone who
is signed in sees a notice from a day before. Up to 30 days ahead; a time the
clock skips (the switch to daylight saving time) is refused. **Cancel** on the
Updates tab drops the plan (`update.cancelled` with `planned: true`). If the
server was down at the planned time and comes back more than an hour later, the
plan is dropped instead of started (`update.plan_failed`).

### The installation's time zone

Planned updates are read in the installation's time zone, the Updates tab shows
their times in it, and a new tenant starts with it (each tenant keeps a zone of
its own for its schedules, changed in its customer data). It is chosen in the
setup wizard, with the browser's zone preselected, and changed by an owner under
**Installation › Server & operation › Server › Time zone** (`PUT
/api/v1/settings/time-zone`, audit `settings.time_zone.changed`; IANA names
only, such as `Europe/Berlin`, no fixed offsets). The first that is set applies:

1. the zone chosen in the web interface (`settings.time_zone`),
2. `RESTOW_TIME_ZONE` in the server environment,
3. the process zone `TZ`,
4. Europe/Berlin.

An installation set up before 0.4.2 has no zone of its own, so the environment
applies as before until an owner saves one; **Use the server's** takes the
choice back. A plan keeps the zone it was made in: changing the zone afterwards
does not move a planned update.

### Disk space

An update writes a full database dump into the updater's volume, pulls two new
images and lets the new api run its migrations. On a nearly full disk the dump
alone could fill it and stop PostgreSQL in the middle of the update, so the
updater adds up what the update needs before it starts and refuses it when that
is not free (blocker `disk_space`, with the numbers):

| Part       | Estimate |
| ---------- | -------- |
| Dump       | the newest dump plus a quarter; before the first one, the size of the tables without their indexes (an upper bound) |
| Images     | the size of the images that run now (2 GiB when it cannot be read) |
| Migrations | a tenth of the database, at least 1 GiB |
| Margin     | `RESTOW_UPDATER_MIN_FREE_MB` (default 1024 MB) |

Dump and images must fit where Docker keeps its data (the updater's volume and
the image store live there by default); the migrations' room is counted there
too, unless the database lives on another disk, where it must be free instead.
Installation › Database shows the estimate, the disks and how to move the
database to another disk ([docs/DATABASE.md](DATABASE.md)). The kept dumps are
listed in the Updates tab with their size; the provider owner can download or
delete one there (recent sign-in, written to the audit log). A dump holds the
whole database, the encrypted secrets included: keep a downloaded one as
carefully as the master key.

The images of earlier releases would fill the disk over time as well; the updater
removes them after every successful update (next section).

When the disk did fill up, the emergency disk reserve gives PostgreSQL room to start again
without a shell; what can be cleaned up safely, and what never, is in
[docs/DATABASE.md, Disk full](DATABASE.md#disk-full).

### Old images

Every update pulls (or builds) two new images, and the old ones stay in Docker's
image store until someone removes them. Over a year of releases that is many GB; when
the disk is full, PostgreSQL stops. So after a successful update (the new version
answers and the run is recorded as succeeded) the updater removes the images of
earlier releases. It keeps the images of the version that runs now and of the version
before it, so going back by hand ([Rollback](#rollback)) needs no download. An image
is removed only when all of this holds:

- **It is Restow's.** Every name of it (`name:tag` and `name@sha256:…`) is in one of
  this installation's repositories: `RESTOW_UPDATER_IMAGE_REPOSITORY` and
  `RESTOW_UPDATER_WEB_IMAGE_REPOSITORY`, the same repositories of the other build
  (with or without `-community`), the local names `source` mode builds (`restow`,
  `restow-web`, `restow-community`, `restow-web-community`) and the repositories of the
  Restow images Compose resolves for api, worker, scheduler, updater and mounter.
  The web edge's image is only kept, its repository is not taken for Restow's: an
  override may run a stock Caddy there, whose versions are not Restow's. An image
  with a name anywhere else, or with no name at all, is never touched.
- **It is old.** Its release (the `org.opencontainers.image.version` label, else its
  `RESTOW_VERSION`) is older than the version before the current one. A version tag
  counts as the release only in the Restow repositories of the first list
  (the configured ones, their twins, the local names); in a repository known only
  from the compose configuration, an image without such a label stays. An image
  whose release cannot be told stays, and so does one of a newer release.
- **Nothing uses it.** No container on the Docker host uses it, running or stopped,
  of this project or any other.
- **It is not configured.** It is none of the images the compose project names now
  (the updater's and the mounter's pinned images included) and none the run
  replaced.

The updater removes each such image by its ID with `docker image rm`, never forced
(Docker itself refuses an image a container uses). Docker also refuses to remove an
image with more than one name by ID (several tags, such as `restow:0.4.11` and
`restow:0.4`, or the names of two repositories); the updater first takes the other
names off it, one at a time with `docker image rm <name>` and each only after
`docker image inspect` showed that the name still refers to that image, so the
image always keeps a name until it goes by its ID. Its command runners refuse every
other removal: `docker image rm` with anything but image IDs or exactly one name
with a tag or digest, `--force`, and `rmi`, `image prune`, `builder prune`,
`system prune` and `--rmi`. Nothing is removed when the
update failed, was rolled back or needs attention. An image Docker refuses, or a list
that cannot be read, is logged and never changes the outcome of the update. The run's
log in the Updates tab says how many images were removed and their size
(`Removed 3 images of earlier releases (1.9 GB)`; layers they shared with the images
that stay are not freed, so the disk can gain less), and the updater's own log
(`docker compose --profile updater logs updater`) names each image. Images without a
name and the build cache are not touched; see [the commands for manual
updates](#2-new-image-no-or-automatic-migrations), which also apply to an
installation that was updated by hand before.

### When something goes wrong

The updater never guesses. It ends a failed run in exactly one of three states:

- **Unchanged.** It failed before anything was stopped (Docker unreachable, the
  release published no digest, the signature did not verify, the image could
  not be pulled or did not match its digest, the build failed, the backup
  failed). The old version never stopped.
- **Rolled back.** The new version did not come up and the database migrations
  had not run (the updater stops the new api first, then compares the number
  of applied migrations with the one before the update). The previous images
  are running again, `.env` is restored byte for byte, and the tab says which
  step failed and why.
- **Needs attention.** The new api failed *after* its migrations ran. Migrations
  cannot be undone, so the updater does not start the old version on top of a
  migrated database. It stops api, worker and scheduler, keeps the database
  dump and tells you what to do. The web edge keeps showing the maintenance
  page.

**"Checking whether the update was accepted…"** The updater checks Docker,
the Compose configuration, the disk space and the running version before it
accepts an update; the api waits up to a minute for that. If no answer arrives
in time, the api asks the updater for its state again: when it shows the update,
it counts as announced (pause of new runs, `update.scheduled`) and the tab shows
the countdown. When the updater does not answer at all, the pause of new runs
stays until the updater answers again (and ends on its own in any case); the
tab reads again and shows what the updater reports.

If the updater itself is restarted or killed in the middle of a run, the run
is recorded as *interrupted* (unchanged when it had not stopped anything yet,
otherwise needs attention) and nothing is started on its own.

For *needs attention*, restore the dump taken before the update (the tab shows
the exact file name and the previous image references):

```sh
# copy the dump out of the updater's volume (or download it in the Updates tab)
docker compose --profile updater cp updater:/state/dumps/<file> ./<file>
# stop the application and restore
docker compose stop api worker scheduler
# into a fresh database: --clean onto the newer schema would keep its newer tables
docker compose exec -T postgres psql -U restow -d postgres -c "DROP DATABASE restow WITH (FORCE)" -c "CREATE DATABASE restow"
docker compose exec -T postgres pg_restore -U restow -d restow --no-owner --no-acl --exit-on-error < <file>
# put the previous images back into .env (RESTOW_IMAGE, RESTOW_WEB_IMAGE), then switch
# restore mode on with that image, before the worker and the scheduler start
# (only when the previous image is 0.5.0 or later, see below):
docker compose run --rm --no-deps --entrypoint restow api restore-mode on --reason "rollback after a failed update"
docker compose up -d
```

Where the recovery lab runs, put its previous tag back into `RESTOW_LAB_IMAGE` as well and
recreate it: `docker compose --profile recovery-lab up -d recovery-lab`.

`restow restore-mode` exists from 0.5.0 on. When the previous image is older
(an update from 0.4.x to 0.5.0, for example), its command line has no such
command and answers "Unknown command": do not run the `restore-mode on` line and
do not run `docker compose up -d` either. Follow "Rolling back to a version
before 0.5.0" under [Rollback](#rollback) instead: keep the worker stopped and
switch the storage check and retention schedules off before that version starts.

Backups made after the update are in storage but not in the restored database.
Restore mode keeps them: nothing is deleted until a provider owner has checked
the restored database and ended restore mode under Installation, Restore mode
(see [Rollback](#rollback) for the whole procedure). Then report the failure
with the log tail the tab shows.

### Settings of the updater

The compose service sets what it needs. These variables are read by the
updater only (`ROLE=updater`):

| Variable                                 | Default                          | Meaning                                                       |
| ---------------------------------------- | -------------------------------- | ------------------------------------------------------------- |
| `RESTOW_UPDATER_PROJECT_DIR`             | (empty: the mount at `/project`; set from `RESTOW_PROJECT_DIR`) | Absolute host path of the Compose project, mounted at the same path. Empty: the project is mounted at `/project` and its host path is read from the mount. |
| `RESTOW_UPDATER_IMAGE_REPOSITORY`        | `ghcr.io/restow-backup/restow` (Community build: `ghcr.io/restow-backup/restow-community`) | Application image repository for `image` mode (a mirror needs the signatures too). Passed from `.env`. |
| `RESTOW_UPDATER_WEB_IMAGE_REPOSITORY`    | `ghcr.io/restow-backup/restow-web` (Community build: `ghcr.io/restow-backup/restow-web-community`) | Web image repository for `image` mode. Passed from `.env`.    |
| `RESTOW_UPDATER_LAB_IMAGE_REPOSITORY`    | the application repository with `-lab` in place of its build suffix (`ghcr.io/restow-backup/restow-lab` for both builds) | The recovery lab's image repository for `image` mode, used only where `.env` sets `RESTOW_LAB_IMAGE` ([The recovery lab](#the-recovery-lab)). Passed from `.env`. |
| `RESTOW_IMAGE_VARIANT`                   | set by the image (`full` or `community`) | The build the updater belongs to; picks the two defaults above and the targets of `source` mode. Never set it yourself: an unknown value stops the updater. |
| `RESTOW_UPDATER_HEALTH_TIMEOUT_SECONDS`  | `600`                            | How long to wait for the new api (migrations can take a while). |
| `RESTOW_UPDATER_MIN_FREE_MB`             | `1024`                           | Margin on top of what an update needs ([Disk space](#disk-space)). |
| `RESTOW_UPDATER_CLI_IMAGE`               | `docker:27-cli@sha256:851f91d2…` | Image used to run `docker` and `docker compose` (see below); must carry a digest. |
| `RESTOW_UPDATER_COSIGN_IMAGE`            | `ghcr.io/sigstore/cosign/cosign:v3.1.3@sha256:9e5c2f2e…` | The cosign image that verifies signatures; must carry a digest. |
| `RESTOW_UPDATER_VERIFY_SIGNATURES`       | `true`                           | `false` skips the signature check (test installations, unsigned mirrors); digests stay required. Set it in a Compose override only. It also stops the updater from updating itself. |
| `RESTOW_UPDATER_SELF_UPDATE`             | `true`                           | `false`: the updater does not move itself to a release it installed ([The updater updates itself](#the-updater-updates-itself)). Passed from `.env`. |
| `RESTOW_UPDATER_MOUNTER_URL`             | `http://mounter:8091`            | Where the updater asks the opt-in mounter whether it is changing a share before it recreates it ([docs/MOUNTS.md](MOUNTS.md#updates)). |
| `RESTOW_UPDATER_SOURCE_HOSTS`            | (empty: `source` mode off)       | Repositories (`host/owner/repo`) or hosts `source` mode may build from, comma-separated. Passed from `.env`. |

The Compose file itself reads `RESTOW_UPDATER_IMAGE` from `.env` for the updater
service's image (default `restow:local` in `docker-compose.yml`; in the release
stack's file `RESTOW_IMAGE` until the updater has pinned it on its first start).

The published image contains no Docker command line. The updater therefore runs
each `docker` and `docker compose` command in a short-lived helper container of
`RESTOW_UPDATER_CLI_IMAGE` (pulled in the background when the updater starts;
the updater cannot install anything before that, and says so), through the
mounted socket, without network access and with the project directory and the
updater's state volume mounted. If a `docker` binary is present in the
updater's own image, it is used directly instead. The helper containers carry
no registry credentials: the images of the project's public releases need
none; a private registry is not supported in this mode.

The api reaches the updater at `RESTOW_UPDATER_URL` (default
`http://updater:8090`); nothing answers there unless the updater profile runs.
The demo installation never uses it.

### For release maintainers: digests and signatures

The release workflow (`.github/workflows/release.yml`, job `publish`) does both
things the updater requires: it signs the multi-arch index of each image
keylessly with cosign, from the workflow run of the tag, and it writes one line
per image digest into the release notes:

```
restow: sha256:<64 hex digits>
restow-web: sha256:<64 hex digits>
restow-community: sha256:<64 hex digits>
restow-web-community: sha256:<64 hex digits>
restow-lab: sha256:<64 hex digits>
```

An installation reads only the two lines of its own build (the first two for the
full build, the `-community` lines for the Community build). A release without
the `restow:` line (`restow-community:` for the Community build) cannot be
installed from the web interface, and a release whose images were not signed by
`release.yml` for its own tag fails the check. Do not publish digests by hand, and do not move a tag
to another commit: the signature names the tag. Image tags are the release
version without the `v` (tag `v0.2.0` is pulled as
`ghcr.io/restow-backup/restow:0.2.0` and `ghcr.io/restow-backup/restow-web:0.2.0`);
a release without a web digest keeps the web edge as it is, and the run says so.
The `restow-lab:` line (the recovery lab's image, signed the same way) counts for both
builds; the updater reads it only where an installation runs the lab.

## After the update

**Worker nodes** on other hosts (docs/SIZING.md, "Several hosts: worker nodes") are not updated
by the updater: run `sudo bash install.sh --update-worker` on each of them. While an update
started here is under way (from its announcement until the fleet phase ends), the worker and the
standby scheduler of a node of the old release stop working, and a node scheduler gives its
leadership up, so no old scheduler takes over while the main host's is stopped. After the update a
node whose image is older than the migrated database does no work (both check every 30 seconds;
Installation › Cluster shows it as waiting for an update). After `install.sh --update` (nothing
announced) a node stops within 30 seconds of the migration.

```sh
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
docker compose ps
```

`/readyz` answers 503 `not_ready` until the database answers and the worker and the
scheduler have reported in (their first report comes within seconds of starting, and an entry
counts for two minutes); its body names the check that is missing. `/healthz` only says the api
process is up.

Then check the version in the sidebar footer of the web interface, and run
**Verify now** for one tenant: a restore check that passes proves the new
version can still read what the old one wrote.

### Restart required

Now and then a change takes effect only after one service has been
restarted: something an update did in the background has finished, or a
setting is read only at start. Restow then records which service needs a
restart and why. Provider administrators see a notice above every page
("Restart required: worker."), and **Installation > Updates** lists each
service with its reason and the command to run on the server, for example:

```sh
cd /opt/restow && docker compose restart worker
```

When the opt-in updater runs, the command names the installation's own
directory; without it the page assumes `/opt/restow` and says to use your
installation's directory instead (the one with `docker-compose.yml` and
`.env`).

With the updater running, the owner of the provider team also gets a
**Restart now** button. After a confirmation the updater runs
`docker compose restart <service>` for exactly that service, and only for
`api`, `worker` or `scheduler`: never the database, the edge, the updater or
the mounter, and not while an update is announced or running. The audit log
records who asked. A restart briefly interrupts the service; the worker's
running jobs save a checkpoint and continue afterwards without using up an
attempt (its 60 s stop grace period applies). An updater from before 0.3.6 cannot restart services: the
page says so and shows the command, or recreate the updater
(`docker compose --profile updater up -d updater`).

Nothing restarts on its own: the notice stays until the service has started
again, by the button, by the command or by the next update, and then
disappears by itself.

## Licence keys and updates (full build)

A Business or Service Provider licence key covers a set of releases: a beta licence (every
key bought before 1.0) every 0.x and 1.x release, a key bought from 1.0 on every release made
within its update period. The Updates tab offers and installs only covered releases and says
calmly when a newer one lies outside the period; the installed version keeps working with all
modules. A version the key does not cover that is started by hand stops before its database
migrations, so going back needs no restore, or starts as Community with
`RESTOW_RUN_AS_COMMUNITY=1`. Details: [LICENSING.md](LICENSING.md).

## Rollback

- **No migrations in the release:** check out (or pull) the previous version
  and run `docker compose up -d` again; with the release stack, put the previous
  tags back into `RESTOW_IMAGE` and `RESTOW_WEB_IMAGE` first (and into
  `RESTOW_LAB_IMAGE` where the recovery lab runs). The updater does
  this by itself when a new version does not start and its database migrations
  had not run (it moves itself only after a successful update, so a rolled
  back update leaves the updater where it was). After rolling back by hand,
  the updater may run a newer version than the application; that is harmless,
  and the next update aligns them again.
- **With migrations:** migrations are not reversible. The rollback restores the
  database dump taken before the update, and a restored dump knows less than
  the storage: backups, keys and settings made after the dump are in storage,
  not in the database. It therefore starts with **restore mode**
  ([STORAGE.md](STORAGE.md#restore-mode-and-progress-markers)), which deletes
  nothing until a provider owner has checked the restored database:

  1. Stop the application: `docker compose stop api worker scheduler`.
  2. Restore the dump into a fresh database (`--clean` onto the newer schema would keep the
     tables of its newer migrations, and the next migration fails):
     `docker compose exec -T postgres psql -U restow -d postgres -c "DROP DATABASE restow WITH (FORCE)" -c "CREATE DATABASE restow"`,
     then `docker compose exec -T postgres pg_restore -U restow -d restow --no-owner --no-acl --exit-on-error < restow-YYYY-MM-DD.dump`
     (the api provisions the roles and grants again when it starts).
  3. Switch restore mode on with the image you roll back to (`git checkout vPREVIOUS`
     and `docker compose build`, or the previous tags in `RESTOW_IMAGE` and
     `RESTOW_WEB_IMAGE`), while only postgres runs:

     ```sh
     docker compose run --rm --no-deps --entrypoint restow api restore-mode on --reason "rollback to vPREVIOUS"
     ```

  4. Start the stack: `docker compose up -d`. A banner on every page tells
     provider administrators that restore mode is on. Backups and checks run
     as usual; retention, clean-ups, purges, restic forget and prune, the
     orphan sweep and repository repairs do not, and jobs created before the
     restore are held instead of resumed (start them again if they are still
     needed).
  5. Under Installation, Restore mode: compare the storage with the database
     (**Compare now**), import key versions found in storage if the page lists
     any, check the restore points you care about, then end restore mode with a
     short description of what you checked. Keeping data that only storage
     knows is the default: backups written after the dump stay restorable with
     the standalone restore tool and are never cleaned up. The command line can
     do the same: `restow restore-mode check`, `restow restore-mode import-keys`,
     `restow restore-mode off --email <owner> --checked "<what you checked>"`.

  **If step 3 is forgotten,** the worker notices by itself: every storage target
  records how far the database had come when data was last written to it
  (progress markers). At its start and before every deletion pass the worker
  compares them with the database; a target ahead of the database switches
  restore mode on, raises the alert `installation.restore_mode` (bell, the
  provider's notification recipients, and e-mail and webhooks per the
  notification rules) and refuses the deletion. Writes in
  the last minute before the dump may carry no marker yet, which is why the
  command line step comes first.

  **Rolling back to a version before 0.5.0** (which has no restore mode) with
  migrations cannot be protected by that version's code. Keep the worker
  stopped and switch the storage checks and retention off before the old
  version starts, then check the restored database by hand:

  ```sh
  docker compose stop api worker scheduler
  docker compose exec -T postgres psql -U restow -d postgres -c "DROP DATABASE restow WITH (FORCE)" -c "CREATE DATABASE restow"
  docker compose exec -T postgres pg_restore -U restow -d restow --no-owner --no-acl --exit-on-error < restow-YYYY-MM-DD.dump
  docker compose exec -T postgres psql -U restow -d restow -c "UPDATE schedules SET enabled = false WHERE kind IN ('scrub', 'retention')"
  docker compose up -d api scheduler web
  ```

  Better still, do not roll back below 0.5.0 once a release with migrations
  ran: restore the dump into 0.5.0 or later instead.

## Versions and channels

Restow uses Semantic Versioning. Before 1.0.0, a minor version (0.**2**.0)
adds features and may carry migrations; a patch version (0.1.**1**) fixes
problems and carries migrations only when a fix needs one. Tags are
`vMAJOR.MINOR.PATCH`; pre-releases are marked `-rc.N`. The *stable* channel
offers releases only; the *beta* channel also offers the pre-releases.
