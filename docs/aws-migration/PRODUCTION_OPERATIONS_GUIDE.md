# Production operations guide (AWS)

`<env>` = `prod` unless stated. Console region ap-south-1 (WAF and its logs: us-east-1).

## Daily / weekly

| When | Check |
|---|---|
| Opening | Dashboard `pos-<env>`: healthy tasks = desired, no alarm in ALARM. `curl -s https://<url>/api/health \| jq` → `ok:true`, `db:"up"`. Fan-out: `GET /api/realtime/stats` with an admin/manager token → `fanout.listening:true` |
| Weekly | AWS Backup jobs succeeded (vault `pos-<env>-vault`); ECR scan findings for the running tag; RDS storage trend; WAF blocked-request spikes (`aws-waf-logs-pos-<env>`) |
| Monthly | Restore drill: PITR to a scratch instance, run `db-verify.mjs` against live (expect PASS for data as of the restore time), delete the scratch instance. Review CloudTrail for console sign-ins and IAM changes |

## Alarms → what to do

| Alarm | First moves |
|---|---|
| `healthy-targets-low` / `unhealthy-targets` | `aws ecs describe-services --cluster pos-<env> --services pos-<env>-app` (events), `/pos/<env>/app` logs. `config:` lines at start = a refused configuration (missing secret, TRUST_PROXY, DB TLS). `db:"down"` in health = RDS or credentials |
| `alb-5xx` | 502/503 with no healthy target: as above. 504: slow queries (Performance Insights) |
| `target-5xx` | App errors: `aws logs tail /pos/<env>/app --filter-pattern '"level":50'` |
| `response-time-p95`, `rds-cpu`, `rds-*-latency` | Performance Insights top SQL; `pg_stat_statements` |
| `ecs-cpu`/`ecs-memory` | Autoscaling adds tasks up to `appMaxCount` (4). Sustained: raise `appCpu/appMemoryMiB` or max count (above 4 tasks revisit RDS Proxy, D7) |
| `rds-free-storage` | Storage autoscaling raises to the max (500 GB prod); check for runaway tables |
| `rds-connections` ≥ 120 | Expected ≈ tasks × (20 pool + 1 LISTEN) + ops. Look for leaked sessions in `pg_stat_activity` |

## Releases

GitHub **deploy** workflow (see `AWS_DEPLOYMENT_GUIDE.md` §5). Prod needs an approval in the `prod` environment. Releases are safe during service: tasks roll one at a time (min healthy 100 %), WebSocket clients reconnect to the remaining task and re-read their boards. Prefer quiet hours anyway for migrations that rewrite large tables.

## Running one-off jobs

All use the migrate task definition with a command override (network config as in the deployment guide):

| Job | Command override |
|---|---|
| Migrations / role / seeds / first admin / assets (idempotent) | `["migrate"]` |
| Seed an empty EFS with the bundled photos | `["seed-assets"]` |
| Restore a dump into an empty database | `["db-restore","https://<pre-signed S3 URL>"]` + env `TARGET_URL` (master user, verify-full) |
| Compare two databases | `["db-verify"]` + env `SOURCE_URL`, `TARGET_URL` |

Shell access to running app tasks is off (`enableExecuteCommand=false`). Turn it on temporarily with `-c enableExecuteCommand=true` and `cdk deploy` if needed; turn it off afterwards.

## Secrets and rotation

| Secret | Rotation |
|---|---|
| RDS master | Automatic (RDS-managed, 7 days). Nothing to do |
| `pos_app` (`/app-db`) | `aws secretsmanager put-secret-value` with a new password (≥ 16 chars, no `/@:?#` etc.), run the migrate task (sets the role's password), then force a new deployment of the service (`aws ecs update-service … --force-new-deployment`). Between the migrate run and the restart, running tasks keep working on their existing connections; new connections fail until restarted, so do it in a quiet hour |
| `JWT_SECRET` | Put a new value, force a new deployment. Signs every user out |
| `origin-verify` | Put a new value, then `cdk deploy PosApp-<env> PosEdge-<env>` (both read it by dynamic reference; deploy updates both). Brief 403s while CloudFront propagates |
| `bootstrap-admin` | Only used while no admin exists; leave it, or delete after go-live |
| RDS CA bundle | When AWS publishes a new bundle, update `RDS_CA_SHA256` in the `Dockerfile` (`curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \| sha256sum`) and release. A changed upstream file fails the image build on purpose |

## Backups and restore

PITR 14 days (prod) + AWS Backup daily (35 d) and monthly (400 d) for RDS and EFS. Restores always go to **new** resources first; see `ROLLBACK_PLAN.md`.

## Scaling

Vertical: `-c dbInstanceType=…`, `appCpu/appMemoryMiB` in `config.ts`. Horizontal: tasks 2–4 by autoscaling; any number works with the fan-out (`REALTIME_FANOUT=pg`). Per-task in-memory rate limits multiply with the task count; the WAF rate rules are the global ceiling.

## Cost hygiene

Staging can be scaled to zero tasks between test sessions (`-c appDesiredCount=1` is the minimum in config; use `aws ecs update-service --desired-count 0` and back), and its RDS stopped for up to 7 days at a time. The NAT gateway and ALB bill hourly regardless.

## Known limitations

- One NAT gateway: an AZ outage of the NAT's AZ removes outbound internet (Razorpay, phase 2) until it recovers. Inbound service is unaffected.
- Cross-task realtime is at-most-once; a message raised during a LISTEN reconnect (seconds) is not replayed live, but every board re-reads on its own reconnect and periodically.
- No CloudFront/ALB access logs (they would store the WebSocket token); WAF logs (query redacted) and app logs are the request record.
