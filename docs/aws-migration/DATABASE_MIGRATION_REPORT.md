# Database migration report (MIG-04, MIG-05)

_Run 30 Nov 2026 on the development machine (Windows, Docker 29, PostgreSQL 16 containers). Raw output: `evidence/mig-05-dump-restore-verify.txt` and `evidence/mig-07-local-run.txt`. Not yet run against RDS (no AWS credentials)._

## Situation

There is no production database yet (plan §3). Cutover to AWS is therefore a **first load**: the `migrate` job on an empty RDS (migrations 001–011, 005 skipped; `pos_app` role; menu + cafe seeds; first admin; photos). The dump/restore/verify tooling exists for when a Pi or VPS has gone live first, and was exercised end to end between two PostgreSQL 16 databases.

## Tooling (`deploy/aws/`, all in the image)

| Command | What it does |
|---|---|
| `migrate` (`ops/migrate.mjs`) | Advisory lock → create/alter `pos_app` (LOGIN, NOSUPERUSER, NOBYPASSRLS; password sent as a SCRAM verifier, never plaintext) → `pg_trgm`, `pg_stat_statements` → each pending migration with `psql -f` (no wrapping transaction, as `deploy/scripts/migrate.sh`), recorded in `schema_migrations` → the `verify-schema.sh` checks (minus WAL archiving, which RDS manages) + "pos_app logs in with its secret" → seeds once (`seed:menu-card` marker) → first admin only if none → photos into an empty `ASSETS_DIR` |
| `db-dump` (`data/db-dump.sh`) | `pg_dump -Fc --serializable-deferrable` (consistent, keeps GRANTs) + `.sha256` |
| `db-restore` (`data/db-restore.sh`) | Refuses a non-empty target; checks SHA-256; accepts a file or an `https://` pre-signed S3 URL; creates `pos_app` NOLOGIN so GRANTs land; creates extensions first; `pg_restore --no-owner --single-transaction --exit-on-error` |
| `db-verify` (`data/db-verify.mjs`) | Read-only, one REPEATABLE READ snapshot per side; 25 check groups: server major, extensions, `schema_migrations`, tables, columns, exact row counts, **row-content checksum per table**, PK/FK/unique/check/exclusion constraints, indexes (+ none invalid), sequences, table/sequence/column grants (owner excluded), role attributes, `pos_app` cannot UPDATE/DELETE bills, bills per series (count, max number, gaps), counters not behind max bill number, every money column summed in paise. Prints `RESULT: PASS/FAIL`, exit 0/1, optional `--json` |

## Test performed

1. **Source**: the compose stack's PostgreSQL 16 after the real `migrate` job (migrations, seeds: 26 categories / 202 dishes + 55 cafe items), then **242 bills made through the real API** on both replicas (182 FOOD, 60 CAFE, mixed Cash/UPI/Card, some 10-rupee discounts, idempotent retries), **3 voids**, 1 QR order and kitchen ticket, staff accounts, audit log.
2. `db-dump` (inside the image, `pg_dump 16.16`): 100 KB archive, 22 tables with data.
3. Empty PostgreSQL 16 target (`mig-pg-b`); `db-restore`: checksum OK, restored in one transaction.
4. `migrate` on the target: "migrations: up to date", all 7 checks PASS, `pos_app` given a new password from its (different) secret, seeds skipped by marker.
5. `db-verify` source vs target: **`RESULT: PASS (25 checks, 0 failed, 0 warnings)`**. Highlights: 22 tables, 282 columns, 63 indexes, 14 FKs, 21 checks, 92 grants identical; FOOD 1..182 and CAFE 1..60 with 0 gaps; money in paise: `bills.grand_total=12741500`, `bills.subtotal=12765500`, `bills.discount=24000`, `bill_voids.grand_total=233000`.
6. **Tamper 1** on the target: `UPDATE bills SET grand_total = grand_total + 1 WHERE bill_no='FOOD-000042'` → `RESULT: FAIL (3 failed)`: row content of `bills`, money `bills.grand_total` (12741500 vs 12741600 paise), FOOD total per type. Exit 1.
7. **Tamper 2** (tamper 1 undone): `REVOKE INSERT ON bill_voids FROM pos_app` and one catalog name changed by a trailing space → `RESULT: FAIL (2 failed)`: grants (`bill_voids INSERT pos_app` only in source) and row content of `catalog`. Exit 1.

Two defects found and fixed during the test: the extension list in `db-restore.sh` parsed the wrong column (an extension named "EXTENSION"), and the column-grant check compared inherited table privileges including the restoring owner (false FAIL on a view owned by a different user). Both re-run green above.

## Cutover procedure (Pi/VPS → RDS)

1. Announce a short freeze; stop the source server (no new bills).
2. On the source: `SOURCE_URL=postgres://postgres@127.0.0.1:5432/posdb db-dump.sh /var/backups/pos-cutover.dump`; copy the `.dump` and `.sha256` to `s3://<MigrationBucketName>/dumps/` with `--sse aws:kms`.
3. AWS: deploy foundations and app stack with `-c bootstrap=true` (deployment guide §3–§5) but **do not run migrate yet**.
4. Run the migrate task definition with command `["db-restore","<pre-signed URL, 15 min>"]`, `TARGET_URL=postgres://<master>@<endpoint>:5432/posdb?sslmode=verify-full&sslrootcert=/etc/ssl/certs/rds-global-bundle.pem`, `PGPASSWORD` and `SHA256` as overrides (the master password from the RDS-managed secret).
5. Run `migrate` (sets the `pos_app` password from Secrets Manager; must print "up to date" and all PASS).
6. Run `db-verify` with `SOURCE_URL` (source reachable from the VPC, or restore the same dump into a scratch database next to the source and compare that) → must be **PASS**.
7. `cdk deploy` without bootstrap, smoke test, switch DNS / till bookmarks. Keep the source untouched for the rollback window (`ROLLBACK_PLAN.md` §5).

## Notes for the Manager / Security

- Ownership: restore and migrations run as the RDS master, so tables are owned by the master and `pos_app` can neither ALTER nor re-GRANT (Security requirement 8). Locally the target ran as `postgres` (superuser) because it is a plain container; on RDS the master is `rds_superuser`, not superuser; `pg_restore --no-owner` needs nothing more.
- `pos_app` holds SELECT/INSERT/UPDATE/DELETE on `schema_migrations` (it exists before `002_privileges.sql` grants ALL TABLES). Same on the VPS kit. Kept for parity (`db-verify` compares grants across both); recommend a follow-up `REVOKE ALL ON schema_migrations FROM pos_app` in a new migration, applied everywhere.
