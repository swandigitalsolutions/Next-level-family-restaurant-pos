# AWS migration plan: Next Level Family Restaurant POS

_Owner: project manager. Started 30 Nov 2026. Region: **ap-south-1 (Mumbai)**._

## 1. What is being migrated (from discovery)

| Part | Today | Notes that drive the AWS design |
|---|---|---|
| Server | One Node 22 process: Fastify 5 + TypeScript (`pos/aws/backend`) serving `/api/*`, the WebSocket `/ws`, the built React app and dish photos | **Stateful in memory**: WebSocket hub (`src/server/wsHub.ts`) and rate limits live in the process. Listens on `PORT` (8080), health at `GET /api/health` |
| Staff app + guest QR menu | React 19 / Vite 8 (`pos/web`), built and served **by the same server** (same origin) | Security headers/CSP are set by the server; guest routes `/menu/<token>` |
| Database | PostgreSQL 16, 21 tables, migrations 001–012 (`pos/aws/db`) | App connects as `pos_app` (never superuser). Bills, voids, audit log and payment markers are append-only by GRANT. Needs `pg_trgm` |
| Photos | 26 MB in `pos/aws/hosting/assets`, plus uploads written to `ASSETS_DIR`, thumbnails via `sharp` | Uploads must survive container restarts and be shared between tasks |
| Payments | Razorpay, website ordering only, **switched off** (`WEBSITE_ORDERS_ENABLED` unset), never tested with live keys | Needs outbound internet; webhook must reach the server |
| Existing hosting | **None in production.** A VPS kit (`deploy/`) and a Raspberry Pi path exist but have never run on real hardware | So "data migration" is a **first load** (schema + menu seed) plus verified dump/restore tooling for whenever a source database exists |
| Dormant AWS code | Cognito / Secrets Manager / API Gateway paths in `src` | Unused by the self-hosted server; left in place (no rewrite of working features) |

## 2. Decisions (Manager, final)

| # | Decision | Why |
|---|---|---|
| D1 | **Region ap-south-1**, 2 Availability Zones | Directive default; restaurant is in India; all services available |
| D2 | **CloudFront → ALB → ECS Fargate**; the container keeps serving the React app, API and WebSocket from **one origin**. S3 is used for logs, backups and migration dumps, **not** for the SPA | The app is designed same-origin: server-set CSP/security headers, `/menu/<token>` guest routes, `/ws`. One image = frontend and backend always deployed at the same version, atomic rollback. CloudFront still caches hashed static files at the edge, so S3 hosting would add drift risk and no speed. Directive allows overriding the default when discovery shows a better fit |
| D3 | **ECS Fargate, ARM64 (Graviton)**, 1 vCPU / 2 GB per task, ECS deployment circuit breaker with automatic rollback | Load tests used < 1 core at 100 sessions and peaked at 354 MB RAM. Graviton is ~20 % cheaper; `sharp` ships arm64 binaries |
| D4 | **Desired count 2 across AZs**, enabled only once cross-task realtime fan-out is implemented and tested (Postgres `LISTEN/NOTIFY` behind the existing broadcast interface). Until then, desired count 1 | The in-memory WebSocket hub would otherwise miss alarms raised on the other task: a kitchen screen connected to task A would not ring for an order accepted on task B |
| D5 | **Photo uploads on Amazon EFS** mounted at `ASSETS_DIR` (encrypted, AWS Backup), seeded from the bundled assets on first start | Zero change to upload/thumbnail code, shared between tasks, survives restarts. S3 would require rewriting the asset pipeline for no business gain at 26 MB |
| D6 | **RDS for PostgreSQL 16, Multi-AZ**, gp3, KMS-encrypted, 14-day PITR, deletion protection, Performance Insights, private isolated subnets, custom parameter group (`pg_trgm`, `pg_stat_statements`, slow-query logging, `rds.force_ssl=1`). Instance class is a CDK parameter; production default `db.m7g.large`, staging `db.t4g.medium` single-AZ | Matches the measured sizing in `docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md` §0.4 within budget; Multi-AZ covers the stall/failover blocker |
| D7 | **No RDS Proxy** | At most 2 tasks × `DB_POOL_MAX` 20 = 40 connections; Proxy adds ~USD 20+/month and session pinning with `statement_timeout`. Revisit above 4 tasks |
| D8 | Migrations run as the RDS master user in a **one-off ECS task** (same image); the app runs as `pos_app` with its own secret. Existing `schema_migrations` bookkeeping from `deploy/scripts/migrate.sh` is reused | Keeps the "never superuser" rule and the append-only GRANTs |
| D9 | **Secrets Manager** for: RDS master (RDS-managed), `pos_app` password, `JWT_SECRET`, `WEBSITE_API_KEYS`, `RAZORPAY_KEY_ID/SECRET/WEBHOOK_SECRET`. Injected as ECS secrets; nothing in code, images or logs | |
| D10 | Private app subnets with **one NAT gateway** | Razorpay API calls need outbound internet; one NAT is the cost/availability balance for a single restaurant (documented risk) |
| D11 | **AWS WAF** on CloudFront (AWS managed common + known-bad-inputs rules, rate-based rule). ALB accepts traffic **only from CloudFront** (managed prefix list + secret origin header) | |
| D12 | **CloudWatch**: logs (30-day retention), Container Insights, alarms (ALB 5xx, unhealthy targets, ECS CPU/memory, RDS CPU/storage/connections/replica lag) → SNS email. **CloudTrail** multi-region trail to an encrypted S3 bucket | |
| D13 | **AWS CDK v2 (TypeScript)** in `infra/`, with `cdk-nag` (AwsSolutions) checks. Stacks: network, data, app, edge, monitoring, ci | Matches the codebase language; synth is verifiable without an AWS account |
| D14 | **GitHub Actions** with **OIDC** (no stored AWS keys): test → build arm64 image → push to ECR → run migration task → deploy ECS (circuit breaker) → smoke test `/api/health` | |
| D15 | Custom domain optional via CDK context (Route 53 hosted zone + ACM certificate in us-east-1 for CloudFront). Without a domain, HTTPS on the CloudFront domain | No domain is known yet |
| D16 | The VPS kit (`deploy/`) and Raspberry Pi path **stay**; AWS is an additional deployment target | No existing functionality removed |

## 3. Data migration approach

There is no production database today, so cutover is:
1. Provision → run migrations 001–012 (skipping 005, Supabase only) → load the menu seeds → create staff accounts.
2. For any future source (a Pi or VPS that went live first): `pg_dump -Fc` → encrypted S3 → `pg_restore` into RDS by the migration task → **verification script** comparing per-table row counts, primary/foreign keys, indexes, constraints, per-series bill counts, max bill numbers, gap check and money sums (paise) between source and target. Source is never deleted; rollback = point DNS back at the source.

The dump/restore/verify tooling is exercised locally between two PostgreSQL 16 containers.

## 4. External blockers known now

- **No AWS account credentials** on this machine and no AWS CLI: `cdk deploy`, live smoke tests and live cost confirmation cannot run here. Everything up to `cdk synth` + cdk-nag + a local production-like run of the exact container image is done and verified.
- No domain name, no GitHub remote, no Razorpay live keys, no restaurant printers.
