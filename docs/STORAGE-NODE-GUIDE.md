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

| | Container or program ("separate storage") | Appliance ISO ("immutable", planned) |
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
  `restow-store clock confirm`. Examples are an empty clock battery, a wrong time after a swap,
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

Nobody has the server's client certificate any more. Prepare for that day **now**:

1. On the node, make a read-only emergency access:
   `restow-store emergency-access --address https://<node>:8443 --out access.json`.
2. Keep `access.json` **offline, with the master key**. It is shown only once, and the node keeps
   only its fingerprint.

To restore, use `restow-restore` with the master key and the access file:

```
restow-restore restore --storage node:access.json --key <master key file> \
  --manifest <manifest> --out <folder>
```

The access may read and list, nothing else. The node refuses every write from it.
`restow-store revoke-emergency-access` withdraws all of them.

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
| `emergency-access --address … [--out FILE]` | Makes a read-only access for restow-restore |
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
