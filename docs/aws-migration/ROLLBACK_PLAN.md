# Rollback plan

Rule zero: **bills are never deleted to roll back.** The database is append-only for bills, voids, audit log and payment markers; rollbacks move code and traffic, not history.

## 1. Bad application release (most common)

| Situation | What happens / what to do |
|---|---|
| New tasks fail health or crash | ECS deployment circuit breaker rolls back to the previous task definition automatically; the deploy workflow fails with "rollout FAILED". Nothing to do but read `/pos/<env>/app` logs |
| Release is healthy but wrong (a bug) | Re-run **deploy** (workflow_dispatch) on the previous good commit: the image tag already exists in ECR (immutable), the migrate task is a no-op, the service rolls to it. Or by hand: `aws ecs update-service --cluster pos-<env> --service pos-<env>-app --task-definition pos-<env>-app:<previous revision>` then `aws ssm put-parameter --name /pos/<env>/app/image-tag --value <previous tag> --overwrite` (so a later `cdk deploy` keeps it) |
| Migration task failed | The workflow stops **before** touching the service, the old version keeps serving. Each migration file runs on its own (no wrapping transaction, as on the VPS); a failed file is not recorded in `schema_migrations`. Fix forward, or apply its `pos/aws/db/migrations/rollback/<nnn>.down.sql` (006–011 have one) as the master user from a one-off task, then delete its `schema_migrations` row |

Web app and API are one image, so a rollback can never leave them at different versions.

## 2. Database problems

| Situation | Action |
|---|---|
| Instance or AZ failure (prod) | Multi-AZ fails over automatically (typically 1–2 min; the DNS name is unchanged; the pool reconnects, the fan-out LISTEN connection reconnects with backoff) |
| Data damaged by an operator or a bug | Point-in-time restore (14 d prod / 7 d staging) to a **new** instance: `aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier <id> --target-db-instance-identifier pos-<env>-pitr --restore-time <UTC>`; verify it with `db-verify.mjs` against the live one; then repoint `DB_HOST` (CDK change: import the restored instance) or copy the affected rows back by hand. Never restore over the live instance |
| Older than PITR | AWS Backup recovery points (daily 35 d prod, monthly 400 d) in vault `pos-<env>-vault` |
| Accidental stack deletion | RDS has deletion protection and a final snapshot; KMS key, secrets, EFS, buckets, ECR, log groups are retained |

## 3. Photos (EFS)

Restore the file system (or single paths) from AWS Backup into the same EFS (`/pos-assets`), or re-run the `seed-assets` command on an empty directory to get the bundled photos back.

## 4. Infrastructure change went wrong

`cdk deploy` failures roll back the CloudFormation stack by themselves. To undo a successful but unwanted change: `git revert` the infra commit and `cdk deploy` again. Data-bearing resources use RETAIN/SNAPSHOT removal policies, so a revert cannot delete them.

## 5. Migration from a Pi/VPS onto AWS (cutover)

The source is never modified or deleted. Before cutover: dump → restore → migrate → `db-verify` PASS (see `DATABASE_MIGRATION_REPORT.md`). Freeze writes on the source during the final dump. Rollback = point DNS (or the tills' bookmark) back at the source and keep using it; bills made on AWS after cutover must then be copied back with a fresh dump/verify in the other direction, so decide go/no-go within the first service.

## 6. Leaving AWS entirely

The VPS kit (`deploy/`) and the Pi path are unchanged (D16). `db-dump.sh` against RDS (as the master user, TLS `verify-full`) produces an archive that `db-restore.sh` loads into the VPS PostgreSQL; verify, then switch DNS.
