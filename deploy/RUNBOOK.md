# POS server runbook

Commands run as root on the server unless noted. `S=/opt/nlpos/current/deploy/scripts`.
Every procedure is done on **staging first**.

## 1. New server (staging or production)

1. **Buy** (only after approval): Ubuntu 24.04, 4–8 vCPU, 8–16 GB RAM,
   100–200 GB SSD, India region. Create a bucket at a *different* provider,
   with a key limited to it. Point the domain's DNS at the server.
2. **Copy the kit** (the server cannot read the private repository yet):
   on your PC, `git archive --format=tar.gz -o nlpos.tgz <tag>`; copy it with
   `scp` and unpack it in `/root/nlpos-src`.
3. **Configure:** `install -m 600 deploy/deploy.conf.example /etc/nlpos/deploy.conf`,
   fill it in (staging keeps `ACME_CA` set; production clears it). Write the
   **recovery kit** (README "Recovery kit": both encryption passwords, bucket
   details, a separate break-glass bucket key, provider logins) to the
   password manager and the offline copy **before** going on.
4. **Provision:** `bash deploy/scripts/provision.sh <tag>`. The first run stops
   after creating the deploy key: add `/etc/nlpos/deploy_key.pub` to GitHub as
   a **read-only** deploy key, then run it again. It installs everything,
   migrates, makes the first release and the first full backup.
   If you lock yourself out of SSH, use the provider's web console.
5. **First admin and menu:** DEPLOYMENT_GUIDE §7.1 (admin password typed, never
   stored), then the menu as in guide §3.3 with `DATABASE_URL` from
   `/etc/nlpos/pos-server.env`. Staging only: synthetic data, never real staff.
6. **Verify** from a PC: run `pos/tools/verify` workflow, live-security and
   cancel against the HTTPS address (`POS_ALLOW_REMOTE=1`, staging only; they
   need the six test accounts, so staging only). `install-check` and
   `reconnect-live` start their own local server and are not for this step.
   On the server: `bash $S/verify-schema.sh`, `systemctl list-timers 'nlpos*'`,
   `bash $S/monitor.sh` then `cat /var/lib/nlpos/monitor/problems` (empty).
7. **Monitoring service:** create a heartbeat check (every 1 min, alert after 5)
   at any free dead-man/uptime service; set `HEARTBEAT_URL`. Add an external
   HTTPS check of `https://<domain>/api/health` with a 60–90 s grace. Set
   `ALERT_WEBHOOK_URL` (a chat webhook). Trigger one alert to prove it.

## 2. Releases

- **Release:** tag on GitHub after the pull request is merged, then
  `bash $S/release.sh v1.2.3`. It builds, backs up if migrations are pending,
  migrates, verifies, switches, waits up to 90 s for health, and **rolls back
  by itself** on failure (it alerts either way). History: `/opt/nlpos/releases.log`.
- **Rollback by hand:** `bash $S/rollback.sh` (previous) or `rollback.sh <id>`.
  The database is not rolled back; migrations are additive. To undo a
  migration: its `rollback/*.down.sql`, or a restore to before the release (§5).
- **Interrupted migration 008 or 009:** an index build that was cut off stays
  behind as INVALID, `verify-schema.sh` fails and re-running the migration
  stops on its own check. Drop the invalid index named in the error
  (`DROP INDEX CONCURRENTLY <name>;` as postgres), then run the release again.
- **Settings change:** edit `/etc/nlpos/pos-server.env`, `systemctl restart nlpos-server`.
- **Server resize:** `bash $S/pg-tune.sh && systemctl restart postgresql`.
- Release outside service hours; staging gets every release first.

## 3. Cloud performance test (staging, before production)

Reuses `docs/audit/load-test` (see its README). Pass criteria come from
`docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md` §9.

1. On staging, a second database `posdb_load` with **3 years** of synthetic
   history: `setup-loaddb.cjs`, the menu, then
   `gen-history.cjs ... <3 years ago> 1095 5000` (≈5.5 M bills, ≈11 GB).
   Point a second server instance at it, or temporarily switch
   `DATABASE_URL` on staging.
2. Run the load generator **from another machine**, not the server, against
   the HTTPS address, with the `RATE_*` limits raised for that run only.
3. Runs: 50 and 100 sessions at real pace (5 min each); stress at
   ≥ 5× pace for 30 min; 8-hour soak at real pace.
   Pass: 0 errors; till operations p95 < 300 ms, p99 < 1 s; history search
   p95 < 1 s; memory flat over the soak; CPU steal < 10 %.
4. Stall and restart tests during a 100-session run: stop PostgreSQL for 5,
   15 and 25 s (`systemctl kill -s STOP postgresql@16-main`, then `CONT`);
   `systemctl restart nlpos-server`; reboot the VPS. Pass: screens recover by
   themselves, no lost or duplicate bills (`load-integrity.cjs`).
5. Record results in `docs/audit/load-test/results/` and drop `posdb_load`.

## 4. Backups

| What | When (IST) | Kept |
|---|---|---|
| Database full | Mon 03:30 | `BACKUP_RETENTION_FULL` weeks (default 5) |
| Database differential | Tue–Sun 03:30 | until its full expires |
| WAL (every change) | continuously; at most 5 minutes behind when quiet | same window: any moment can be restored |
| Photos and uploads | daily 04:00 | 30 daily, 12 monthly |
| Verification | Wed 05:00 | `pgbackrest verify`, `restic check` (5 % of data read) |

Status: `sudo -u postgres pgbackrest --stanza=nlpos info`; run one now:
`systemctl start nlpos-backup@full`. Monitoring alerts if a backup is older
than 30 h or WAL archiving stalls.

## 5. Disaster recovery

| Event | Do this | Target |
|---|---|---|
| App crashed | systemd restarts it in 3 s; if it keeps failing, `rollback.sh` | minutes |
| Bad release | `rollback.sh` | minutes |
| PostgreSQL won't start | `journalctl -u postgresql@16-main`; disk full → free space; else §5.2 | < 1 h |
| Wrong data written (bad import, mistake) | §5.2 to the minute before | < 1 h, data after that moment lost |
| VPS lost or provider account lost | §5.3 | < 2 h, ≤ 5 min lost |
| Restaurant internet down | Tills cannot reach a cloud POS: 4G fail-over router; paper bills as last resort | — |

### 5.1 Monthly restore drill (does not touch the live database)
`bash $S/dr-drill.sh` (or with a time). It restores the latest backup to a
scratch copy, checks bill numbering and totals, logs the time taken to
`/var/log/nlpos/dr-drills.log`, and deletes the copy.

### 5.2 Point-in-time restore on the same server
Agree the target time (IST, with `+05:30`). `bash $S/restore-pitr.sh "2026-12-01 13:45:00+05:30" --confirm`,
then `systemctl start nlpos-backup@full`. Re-enter bills written after the
target from the paper record.

### 5.3 Rebuild on a new server
1. New VPS as §1.1–1.3, **same** `deploy.conf` (same bucket and passwords).
2. `NLPOS_RESTORE=1 bash deploy/scripts/provision.sh <tag>` (no new database).
3. From the unpacked kit (no release exists yet, so not `$S`):
   `bash deploy/scripts/restore-pitr.sh latest --confirm`, then
   `bash deploy/scripts/restore-photos.sh`, then `bash deploy/scripts/release.sh <tag>`.
4. Point DNS at the new server; staff sign in again (new signing key).
5. `systemctl start nlpos-backup@full`; decommission the old server.

## 6. Production go-live checklist
- [ ] Staging passed §1.6, §3 and one §5.1 drill and one §5.3 rebuild (timed)
- [ ] Production `deploy.conf`: `ACME_CA` empty, own bucket path; recovery kit in the password manager **and** the offline copy, restored from once (§5.3) by someone other than its author
- [ ] First admin by guide §7.1; real staff accounts; no development passwords
- [ ] Heartbeat, HTTPS check and alert webhook proven
- [ ] Printers, restaurant network and 4G fail-over tested (DEPLOYMENT_GUIDE §13)
- [ ] A day of card/UPI payments reconciled; website ordering stays off
