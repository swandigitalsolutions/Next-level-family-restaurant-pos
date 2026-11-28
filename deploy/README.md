# Deploying the POS on one VPS

A provider-neutral kit for **Ubuntu 24.04** on one VPS: Node.js 22, the React
app, **PostgreSQL 16 on the same server**, **Caddy** for HTTPS and **systemd**.
Procedures: [RUNBOOK.md](RUNBOOK.md). Application settings:
[`pos/aws/backend/.env.example`](../pos/aws/backend/.env.example) and
[DEPLOYMENT_GUIDE.md](../DEPLOYMENT_GUIDE.md) §4.

**Status:** prepared and syntax-checked only. No script here has run on a
real server yet; the first run is the staging server (RUNBOOK §1).

## What it gives you

| Need | How |
|---|---|
| Secure provisioning | `scripts/provision.sh`: firewall (SSH only from listed admin addresses; 80/443), key-only SSH, fail2ban, automatic security updates, checksum-verified Node.js, app as an unprivileged service with a hardened systemd unit |
| Database | PostgreSQL 16 on localhost only; settings sized to the machine by `scripts/pg-tune.sh` (overridable in `deploy.conf`); slow-query, lock-wait and checkpoint logging |
| Migrations | `scripts/migrate.sh` applies only unrecorded migrations, one `psql -f` each (008/009 cannot run in a transaction), recording them in `schema_migrations`; `scripts/verify-schema.sh` checks the result |
| HTTPS | Caddy obtains and renews the certificate; security headers; the app listens on 127.0.0.1 only |
| Persistent storage | Code in `/opt/nlpos/releases/*` (read-only); photos and uploads in `/var/lib/nlpos/assets`; secrets in `/etc/nlpos` (root, 0600) |
| Encrypted backups | pgBackRest (database, AES-256, weekly full + daily differential) and restic (photos) to any S3-compatible bucket at another provider |
| WAL archiving and point-in-time recovery | Continuous WAL archive (switched at least every 5 minutes, so up to about 5 minutes at risk); `scripts/restore-pitr.sh` restores any moment in the retention window (about 4–5 weeks) |
| Monitoring | `scripts/monitor.sh` every minute: app health, PostgreSQL, HTTPS, disk, memory, connections, lock waits, WAL archiving, backup age, CPU steal; alerts on change to a webhook; heartbeat to an external dead-man service |
| Versioned releases and rollback | `scripts/release.sh <tag>` builds a new release, backs up before migrations, switches atomically and **rolls back by itself** if not healthy in 90 s; `scripts/rollback.sh` switches back by hand |
| Disaster recovery | `scripts/dr-drill.sh` restores into a scratch copy and checks it without touching the live database; RUNBOOK §5 covers each failure |

## Sizing (5,000 orders/day, 100 sessions, 100 orders/min peak, 3 years)

Three years at 5,000 orders/day is about 5.5 million bills, roughly 10–12 GB
of database with indexes (3.2 GB per year measured), plus room for WAL,
releases and logs. Load tests on a laptop with 3.66 million bills (see
`docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md`) used well under one CPU core
for the app at 100 sessions and handled 1,141 orders/min under stress.

| | Minimum | Comfortable |
|---|---|---|
| vCPU | 4 | 6–8 |
| RAM | 8 GB (PostgreSQL gets ~2 GB shared buffers) | 12–16 GB |
| Disk | 100 GB SSD/NVMe | 150–200 GB |

These are estimates until the cloud performance test (RUNBOOK §3) passes on
the chosen VPS. **Shared-CPU plans vary; measure CPU steal during that test.**

**Proposed staging candidate: CloudOnFire Elite (8 vCPU, 16 GB RAM, 150 GB NVMe).**
`pg-tune.sh` would set shared_buffers 4 GB, effective_cache_size about
11 GB, maintenance_work_mem 1 GB and 8 parallel workers; three years of
data plus WAL spool, releases and logs fit in 150 GB with room to spare.
Before buying, confirm: an Ubuntu 24.04 image, a full virtual machine (KVM;
`provision.sh` refuses containers such as OpenVZ/LXC), an India region,
whether vCPUs are dedicated or shared, the price including GST, and the
provider's own snapshot/backup options. Not yet verified.

## Backup keys and protection

- Two encryption passwords (`PGBACKREST_CIPHER_PASS`, `RESTIC_PASSWORD`,
  each 24+ characters and different; `provision.sh` refuses otherwise) and the
  bucket key live in root-only files on the server. That copy is lost with the
  server, so the **recovery kit below must exist off the server before the
  first backup is taken**: without it no backup can be restored.
- Give the server a bucket key limited to that one bucket. It needs delete
  rights to expire old backups, so a compromised server could also delete
  backups: turn on the bucket's **versioning / object lock** with a retention
  of at least 30 days if the storage provider offers it.
- Change the passwords only by creating a new bucket path and taking a new full
  backup; old backups stay readable with the old passwords.

## Recovery kit (stored off the server)

If the whole VPS is lost (deleted account, provider failure, ransomware), the
root-only files go with it. Everything needed to rebuild from backups must
also exist in two places that do not depend on the VPS provider.

**What it holds**

| Item | From |
|---|---|
| `PGBACKREST_CIPHER_PASS`, `RESTIC_PASSWORD` | `/etc/nlpos/deploy.conf` |
| Bucket endpoint, region, bucket name and path, `STANZA` | `/etc/nlpos/deploy.conf` |
| A **separate break-glass bucket key** (read and list only, that bucket) | created at the storage provider, never put on the server |
| Storage-provider account login and its two-factor recovery codes | storage provider |
| VPS-provider account login and its two-factor recovery codes | VPS provider |
| Domain/DNS account login | registrar |
| Release tag last deployed, `DOMAIN`, alert and heartbeat URLs | `releases.log`, `deploy.conf` |

Not needed: the application secrets in `pos-server.env` (a rebuild generates
new ones; staff sign in again) and the GitHub deploy key (a new one is made).

**Where.** (1) The company password manager, in one entry
"NLPOS production recovery kit", shared with at least two named people (the
restaurant's owner and the Swan Digital Solutions administrator). (2) An
offline copy: printed, or on an encrypted USB drive whose passphrase is in
the password manager, kept sealed in a locked place away from the
restaurant's tills. Never in the git repository, email, chat or the VPS
provider's notes, and never on the server alone.

**When.** Write both copies after filling in `deploy.conf` and before
running `provision.sh` (RUNBOOK §1 step 3). Update both on the same day
whenever a password, bucket key or account changes; keep old encryption
passwords for as long as backups made with them are retained (30+ days).
When someone with access leaves, rotate the passwords and keys they knew.

**Proof.** The restore drill before go-live (RUNBOOK §5.3, a rebuild on a new
server) is done using **only** the kit from the password manager, with the
break-glass key; repeat each quarter and record the date in `releases.log`
notes or the handover. A kit that has not restored a backup is not a kit.

## Budget (₹2,500/month including GST)

That leaves about ₹2,100 before tax, which rules out managed PostgreSQL;
hence the database on the same VPS. Off-site object storage for this data
(well under 100 GB) costs a small fraction of the budget at S3-compatible
providers. Low-cost VPS plans with 4 vCPU / 8 GB and 100 GB+ exist in this
range at several providers; **confirm the current price, region (India),
disk type and CPU type before buying.** Keep the backup bucket at a
different provider from the VPS.

**What this budget cannot buy:** a standby server or managed database
failover. Recovery from losing the VPS is a rebuild from backups (RUNBOOK
§5.3): target under 2 hours, up to about 5 minutes of data lost.

## Layout

```
deploy/
├── deploy.conf.example        settings per server → /etc/nlpos/deploy.conf
├── scripts/                   provision, pg-tune, db-init, migrate, verify-schema,
│                              release, rollback, backup, monitor, restore-pitr,
│                              restore-photos, dr-drill, lib
├── systemd/                   app service, backup and monitor timers
├── caddy/Caddyfile.template   HTTPS reverse proxy
└── postgres/pgbackrest.conf.template
```
