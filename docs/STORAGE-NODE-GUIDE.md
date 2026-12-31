# Storage nodes: a guide for operators

A **storage node** is a machine of its own that keeps Restow's backups on its own disks and
**enforces their locks itself**. Nothing the Restow server sends can overwrite or delete a
backup before its lock ends: not a bug, not an admin who shortens a retention, not an attacker
who has taken over the Restow server with all its keys. This guide explains what a node protects
against, how to set one up, how Restow watches it, and how to restore from it when the Restow
server is gone.

The design and its open questions are in [STORAGE-NODE.md](STORAGE-NODE.md) (German). The
reference for every storage target is [STORAGE.md](STORAGE.md), "Storage nodes".

<!-- GRAPHIC overview -->
![A storage node next to the Restow server](images/storage-node/overview.svg)

## What a node protects against

The node runs a small service, `restow-store`, and speaks to the outside world over one HTTPS
port. Restow can write, read, list, extend a lock and delete what is no longer locked. There is
no call that shortens a lock, overwrites locked data or deletes it early. The node enforces a
**minimum lock** on all backup data (30 days unless set otherwise), even when Restow sends no
lock at all.

How far that holds depends on how the node runs:

| | Container or program ("separate storage") | Appliance ISO ("immutable", Business) |
|---|---|---|
| Taken-over Restow server (root, database, all keys) | holds | holds |
| Stolen admin account, retention shortened on purpose | holds | holds |
| Stolen or intercepted client certificate of the server | holds | holds |
| Clock set forward to make locks run out | holds (the node's own clock) | holds |
| Root on the host the node runs on | does **not** hold (the volume can be deleted) | holds (no login) |
| Physical access to the disks | does not hold | does not hold |

<!-- GRAPHIC image-vs-iso -->
![Separate storage and the appliance: what holds against whom](images/storage-node/image-vs-iso.svg)

Restow says which it is. A node in a container or as a program is shown as **separate storage**,
like an S3 bucket with Object Lock in GOVERNANCE mode. Only the appliance counts as
COMPLIANCE, as immutable in the strict sense.

## Before you start

- **A machine for the node**, at another place than the Restow server if you can: another room,
  another building, a friend's or partner's site. A Linux host with Docker is enough for separate
  storage.
- **One port from Restow to the node**, 8443 by default. Restow connects to the node, never the
  other way round, except once during pairing (below). A VPN between the sites is fine; it adds
  nothing to the locks and takes nothing away. Whoever takes over the VPN still cannot delete.
- **No public certificate and no domain.** The node makes its own certificate. Both sides keep
  the other's certificate at pairing, so an IP address or a name that resolves only locally works.
- **The node reaches Restow once**, during pairing, at the address of the Restow web interface.

## Setting up a node in a container

The pairing dialog in Restow links to **How to set up a node**. Its **Container** tab offers the
same compose file with the image pinned to Restow's release and its digest, as a download; its
**Appliance** tab (Business and up) offers the installer ISO of the release with its checksum and
the commands to check it. Compare the release key's fingerprint the page shows with the README
and the release notes on GitHub: a Restow server that was taken over could show other links.

1. Copy `deploy/storage-node/docker-compose.yml` to the node's host.
2. Set `RESTOW_STORE_ADDRESS` to the address Restow reaches the node at, for example
   `https://10.0.0.5:8443`.
3. In Restow, open **Repositories > Add > Storage node**. Enter the same address. Restow shows a
   command with a one-time code, valid for an hour.
4. Put the code into `RESTOW_STORE_PAIR_CODE` and start the node: `docker compose up -d`. The node
   pairs once after it started. A code that was used is not tried again, so it may stay in the
   file.
   On a machine without Docker, run the command Restow shows next to a running
   `restow-store serve` instead.
5. Restow connects to the node with the new certificates. The dialog then shows the node's
   fingerprint, version, minimum lock and free space.
6. Compare the fingerprint with the node's own:
   `docker compose run --rm restow-store fingerprint`. Then save the node with a name and a role:
   as a **copy** next to your primary, or as the **primary** itself.

The container runs with a read-only root, without capabilities and as its own user. Only its
data volume is writable.

## Setting up the appliance

The appliance is a machine that does nothing but keep backups. It starts only its own signed,
read-only system, has no login over the network or at its screen, and is run from a menu on its
console. Its installer ISO is in **How to set up a node > Appliance** (Business and up), with
its checksum. Whether a release carries one, that page says.

**What it needs**

- An x86-64 machine with UEFI and Secure Boot (on; the appliance relies on it).
- A system disk of at least 8 GB. It is wiped.
- Two or more data disks for the pool, of similar size: two or three are mirrored (RAID1), four
  and more striped and mirrored (RAID10). One disk is refused: a pool without a mirror cannot
  repair itself.
- A network with DHCP, or a fixed address you set at the console.

**Installing**

1. Check the ISO against its checksum on the page (the commands are next to it), write it to a
   USB stick and start the machine from it.
2. The installer shows the fingerprint of Restow's Secure Boot key. Compare it with the page and
   type its first four characters. It then lists the disks; choose the system disk and type
   `ERASE`. It writes the system, reads it back and compares it.
3. Unless the key is enrolled already, the installer shows a one-time password. At the next start
   a blue screen (MokManager) asks to enrol the key: choose **Enroll MOK**, confirm and enter that
   password. From then on the machine starts Restow's signed system and nothing else.

**At the console**

The first start asks for a **console password** twice; every later visit asks for it, with a
growing wait after wrong tries. The menu:

| Key | Item |
|---|---|
| 1 | Status: version, clock, pool, disks, pairing |
| 2 | Network: DHCP or a fixed address, gateway and DNS |
| 3 | Pair with Restow: the code from **Repositories > Add > Storage node** and the address Restow reaches the node at; it shows the fingerprint to compare in Restow |
| 4 | Disks and data pool: make the pool (type `ERASE`), add a disk, replace a failed one |
| 5 | Confirm the clock (below) |
| 6 | Emergency access for restow-restore: a code to write down, and the access file on a USB stick if you want (below) |
| 7 | Mail of the node |
| 8 | Status page |
| 9 | Reset the node: erases everything, after seven days in which Restow warns daily and the console can cancel |
| u | Updates (below) |

No item opens a shell, also not when something fails. Set up the pool (4) before pairing (3):
the service starts only once the pool is there.

**Disks**

The node scrubs the pool, runs the disks' self-tests and keeps snapshots of its own state. When a
disk fails, the pool keeps running on its mirror ("degraded"), Restow shows it, and the node mails
if its mail is set up. Replace the disk under **4**; the pool rebuilds onto it.

**Updates**

The node looks for a new release an hour after it started and then once a day. It takes only
what the release key signed, writes the new version into its second system slot and restarts
into it in the **restart window**, 03:30 by default. If the new version does not start cleanly
three times, the node goes back to the one before and does not try that version again; Restow
shows it. Under **u** you can look now, restart now, set another window or turn automatic
restarts off (the node then waits for **Restart now**), and give the address of a mirror of the
release page for a node without internet.

<!-- GRAPHIC appliance-console -->
![The appliance's console menu](images/storage-node/appliance-console.png)

## How pairing works

Pairing never sends a secret over the network. A man in the middle cannot slip in a key of their
own either, even when Restow is reached over plain HTTP:

1. Restow makes a key pair for this node. The private key is sealed into the tenant's secret
   store and never leaves Restow.
2. The code holds Restow's address, a one-time token and the **fingerprint of Restow's public
   key**.
3. The node fetches the public key and checks it against the fingerprint in the code.
4. The node signs a client certificate for that key with its own key, and accepts it.
5. The node sends Restow its address, its own certificate and the signed client certificate.
6. Before it says yes, Restow connects to the node with these. If that fails, the node shows
   why, and the code stays usable for another try.

<!-- GRAPHIC pairing -->
![Pairing a storage node, step by step](images/storage-node/pairing.svg)

From then on, both sides **pin** the other's certificate. The node accepts only certificates it
signed itself and recorded. Restow trusts only the node certificate it kept at pairing, whatever
name or address the node is reached under.

## Locks

Every object Restow writes to the node carries a lock date. Backup data (packs, manifests, keys,
the data of restic repositories) gets at least the node's minimum lock. If you set immutable
backups on the repository in Restow, it gets longer locks, which Restow keeps extending.

- An **overwrite or deletion under lock** is refused. Restow treats that as "not yet" and deletes
  later, when the lock has ended. Retention therefore never deletes early on a node.
- A lock date **only grows**. Restow can extend it, never shorten it.
- Temporary files (lock files of restic, staging) carry no lock and may be removed at any time.

<!-- GRAPHIC locks -->
![The life of a locked backup on a node](images/storage-node/locks.svg)

## The node's own clock

Whoever sets the clock forward makes locks run out. So the node keeps a time of its own:

- It runs by the **real passage of time** and follows the system clock forward by at most **one
  hour a day**.
- A **larger jump** waits until someone confirms it at the node:
  `restow-store clock confirm`, on the appliance at its console (**5**). Examples are an empty clock battery, a wrong time after a swap,
  or a restart after more than 72 hours. Until then every lock holds; nothing ends early.
- A system clock that **goes back** changes nothing.

<!-- GRAPHIC clock -->
![The node's time, the system clock and a jump that waits for confirmation](images/storage-node/clock.svg)

Restow warns at the repository when a jump is pending, or when the node's time is more than ten
minutes off.

## How Restow watches a node

Every ten minutes Restow asks each node for its **status, signed with the node's key**, and
checks the signature against the certificate kept at pairing. The repository card shows:

- how the node runs (appliance, container, program) and its version;
- space in use, how much is locked and until when;
- the clock;
- the last backup data written;
- whether the node sends its own mail;
- a link to its status page.

<!-- GRAPHIC watching -->
![Restow asks the node every ten minutes and announces what is new](images/storage-node/watching.svg)

A new finding is announced **once per episode** as the event "Storage node reports a problem" in
the bell, in notification rules and in webhooks:

| Finding | Level |
|---|---|
| Space in use at 80 % / 90 % | warning / error |
| Full in less than 14 days at the current growth | warning |
| A clock jump waits for confirmation | warning |
| The node's time is more than 10 minutes off | warning |
| Connections with unknown certificates were refused | warning |
| The status is not signed by the paired node | error |
| The node did not answer, twice in a row (20 minutes) | error |

The history is kept for 30 days. Restow does not keep the node's bytes per area, because on a
node several tenants share, they would name the others.

### The weekly delete attempt

Once a week, and when you press **Drill now** on the repository card, Restow tries what a
taken-over server would try. It writes a small drill object under `restow-drills/` with a lock of
two days, then uses its own access to delete it, overwrite it and shorten its lock. The node
must refuse all three, and the object must stay as it was. The card shows the last run with what
the node answered and how long it took; every run is kept for two years.

- A **failed** drill (the node gave in) is announced every time, as an error, as the event
  "Emergency drill of a storage target failed": locked backups on that node may not be safe.
- A drill that **could not be made** (the node did not answer) is announced once per episode, as
  a warning.

The drill never touches backup data: its requests go only to keys under `restow-drills/`, and it
removes its own drill objects once their lock has ended.

### Reading without the server

Two more drills, for every storage target of a tenant, not only nodes (docs/STORAGE.md,
"Emergency drills"): once a month **server lost** reads a restore point from the primary alone,
and **copy instead of the primary** from each copy. A node as copy gets the second. Both work
the way `restow-restore` does when the server is gone: the keys come from the target, opened
with the master key, and nothing comes from the database. The card shows how much was read and
how long it took. Once a quarter **whole object** restores the largest object of the tenant (up
to 20 GB) in full from the primary, checks it and deletes it again: the restore time to expect.

### Guided drills

Three drills need a person. Restow lists their steps on the repository card, checks by itself
what it can see in the node's signed status, and records what you confirm. Each is due every six
months: a drill that never passed, or whose last pass is older, shows a hint with its button on
the card. A run that is not finished in 14 days ends as an error; a step you mark as **Did not
work** fails it. Both are announced like the other drills. You can cancel a run at any time.

| Drill | What you do | What Restow sees by itself |
|---|---|---|
| **New instance** (any node) | On a separate computer, with the emergency access code and the master key as you keep them offline: `restow-restore list --storage node:https://<node>:8443` (the tenants), `restow-restore list --tenant <id> --key <file>` (their restore points), then restore one with `restow-restore restore`. Confirm each step and that the drill computer is cleaned up. | The node reports a read with the emergency access (it needs one: console menu 6, or `restow-store emergency-code`). |
| **Disk failure** (appliance) | Pull one disk (on a virtual machine: detach one), wait for the node's mail and confirm it arrived, then put a disk in place of the missing one at the console, menu 4. | The pool degraded, the node's mail about it, the pool whole again, and the scrub the node starts by itself as soon as it is. |
| **Silence** (a node that is a copy) | Start it and wait. Confirm the node's mail when it arrives. | Restow does not contact the copy for the node's threshold of silence plus an hour (25 hours by default). Afterwards the node's status shows when it mailed that Restow went silent. |

During the silence nothing of Restow contacts that copy: backups write only to the primary,
nothing is read, checked or deleted there, the node is not sampled and its other drills wait.
Retention and the clean-up of unreferenced data wait too, so the copy never keeps something they
removed meanwhile. After the pause the copy catches up at the next storage check. If a backup that
was already running when the silence began still wrote to the node later than half an hour into
it, the node's mail may come after the pause: then the run ends as an error, not as a failure,
and you can repeat it. The drill needs the node's mail set up (`restow-store mail`), and so does
**Disk failure**.

## The node's own mail

When the Restow server is lost, or someone has switched the backups off, no mail comes from
Restow any more. The node therefore mails its admins **itself**. Its recipients can, and should,
include an address outside the protected environment.

It mails when:

- its space is 80 % or 90 % used;
- **Restow has gone silent**: no contact for 24 hours, or no backup data written for 3 days;
- a clock jump waits for confirmation;
- connections with unknown certificates were refused.

Each event is mailed once when it starts and then reminded once a day while it lasts. A mail that
could not be sent is counted and tried again. Every mail names the node, the event, the time and
the next step, never keys or contents.

<!-- GRAPHIC silence -->
![Funkstille: Restow goes quiet, the node speaks up](images/storage-node/silence.svg)

Set it up with `RESTOW_STORE_SMTP_HOST`, `_PORT`, `_TLS` (starttls, tls or none), `_USER`,
`_PASSWORD`, `_FROM`, `_TO` (comma separated) and `RESTOW_STORE_NAME`, or a `mail.json` in the
node's data folder. Then send a test: `restow-store mail test`. A password is never sent
without TLS.

## The status page

For the technician on site, or when Restow cannot be reached or trusted any more, the node has a
small **read-only** status page. It is off unless you turn it on:

1. Set `RESTOW_STORE_STATUS_LISTEN=:8444` and publish the port.
2. Set its read password: `restow-store status-password` (at least 12 characters).
3. Open `https://<node>:8444`. Compare the certificate fingerprint with the one Restow shows.

The page has no form and no call that changes anything. It sees the status only, never a
backup, a key or an object name. It sets no cookie, and it locks an address out for 15 minutes
after five failed passwords. `RESTOW_STORE_STATUS_ALLOW` limits it to networks.

For monitoring systems the same status is available as `/status.json` and as `/metrics` in the
usual text format.

<!-- GRAPHIC status-page -->
![The node's read-only status page](images/storage-node/status-page.png)

## When the Restow server is lost

Nobody has the server's client certificate any more. Prepare for that day **now**: make a
read-only **emergency access** and keep it **offline, with the master key**. It may read and
list, nothing else; the node refuses every write from it. It comes in two forms:

- **A code** of 14 groups of four characters, short enough to write down or print:
  `restow-store emergency-code`, or on the appliance item **6** of the console (type `NEW`). The
  code holds the key to read with and a check of the node's certificate, not the address: note
  the address next to it. Case does not matter, and a mistyped character is noticed.
- **An access file**: `restow-store emergency-access --address https://<node>:8443 --out
  access.json`. The appliance's console writes it onto a USB stick (FAT) after showing the code,
  when you type `USB`. It mounts the stick only for that, without running anything from it.

Each is shown only once; the node keeps only a fingerprint of the key. To restore, use
`restow-restore` with the master key and either form:

```
restow-restore restore --storage node:https://<node>:8443 --key <master key file> \
  --manifest <manifest> --out <folder>
restow-restore restore --storage node:access.json --key <master key file> \
  --manifest <manifest> --out <folder>
```

With the address, restow-restore asks for the code (or reads `RESTOW_NODE_ACCESS_CODE`), checks
that the node at that address is the node the code belongs to, and reads with it.
`restow-store revoke-emergency-access`, or `REVOKE` under item **6** of the appliance's console,
withdraws every emergency access.

Alternatively, pair a new Restow instance with the node. The data and its locks stay.

<!-- GRAPHIC emergency -->
![Restore from a node without the Restow server](images/storage-node/emergency.svg)

## Commands of restow-store

| Command | What it does |
|---|---|
| `serve` | Runs the node (`--listen`, `--min-lock-days`, `--status-listen`, `--status-allow`, `--pair-code`, `--address`) |
| `pair --code … --address …` | Pairs with a running service |
| `fingerprint` | The node certificate's SHA-256 |
| `clock confirm` | Takes the system clock as the node's time |
| `mail test` | Sends a test mail |
| `status-password` | Sets the read password of the status page (from standard input) |
| `emergency-access --address … [--out FILE]` | Makes a read-only access file for restow-restore |
| `emergency-code` | Makes a read-only access as a code to write down |
| `revoke-emergency-access` | Withdraws every emergency access |
| `version` | The version |

## Questions

**Can a node serve several tenants?** Yes. Each tenant pairs it on its own, and each gets its own
client certificate. Restow keeps their data apart by prefix, as on any shared storage.

**Can I change the node's address?** Pair the node again. A saved node's address and certificate
come from pairing only.

**What if the node is full?** Writes fail and backups to it stop. Restow warns from 80 % on, and
when the growth says "full in less than two weeks". Nothing locked can be deleted early to make
room, which is the point. Add space, or move a tenant to another repository.

**Is the container version worth it without the appliance?** Yes, against everything that comes
through Restow: a taken-over server, a stolen admin account, a mistaken retention. It does not
help against someone who is root on the node's own host. The appliance does.
