# AWS infrastructure: every resource

_Source of truth: `infra/` (CDK v2.276, cdk-nag 3.0.2). Names below are for `<env>` = `staging` | `prod`. Counts from `cdk synth -c env=prod`. Defaults per environment in `infra/lib/config.ts`._

| Setting | staging | prod |
|---|---|---|
| VPC CIDR | 10.40.0.0/16 | 10.50.0.0/16 |
| RDS | db.t4g.medium, single-AZ, 20→100 GB gp3, PITR 7 d | db.m7g.large, Multi-AZ, 50→500 GB gp3, PITR 14 d |
| ECS app tasks | 1 (max 2) | 2 (max 4) |
| AWS Backup retention | 14 d | 35 d daily + monthly (cold after 30 d, kept 400 d) |

## PosNetwork-`<env>` (ap-south-1)

| Resource | Details |
|---|---|
| VPC | 2 AZs (ap-south-1a/1b, fixed: no lookups), DNS on; default SG stripped of all rules |
| Subnets (6) | `public` /24 ×2 (ALB, NAT; no auto public IP), `app` /22 ×2 private with egress (ECS tasks), `data` /24 ×2 isolated (RDS, EFS) |
| Internet gateway, 1 NAT gateway + EIP | One NAT (D10); if its AZ fails, tasks in both AZs lose outbound internet (Razorpay) until it returns; inbound traffic and the DB are unaffected |
| S3 gateway endpoint | Free; ECR layer downloads avoid NAT |
| VPC flow log | REJECT traffic → CloudWatch Logs, 30 d |
| Security groups (5) | `AlbSg` (ingress added by app stack; egress 8080 → AppSg), `AppSg` (in 8080 from AlbSg; out 5432 DbSg, 2049 EfsSg, 443 anywhere), `MigrateSg` (no ingress; out 5432/2049/443), `DbSg` (in 5432 from AppSg, MigrateSg), `EfsSg` (in 2049 from AppSg, MigrateSg). No CIDR ingress anywhere |

## PosData-`<env>`

| Resource | Details |
|---|---|
| KMS key `alias/pos-<env>-data` | Rotation on; encrypts RDS storage, Performance Insights, the RDS-managed master secret, all app secrets, EFS, the dumps bucket, the backup vault. Retained on delete |
| RDS PostgreSQL 16.13 | Private isolated subnets, `PubliclyAccessible=false`, KMS-encrypted, deletion protection, snapshot on delete, Performance Insights (7 d), enhanced monitoring 60 s, logs `postgresql` + `upgrade` to CloudWatch (30 d), CA `rds-ca-rsa2048-g1`, backup window 02:00–03:00 IST, maintenance Mon 03:15–04:15 IST, auto minor upgrades, master user `posadmin` with **RDS-managed secret** (rotated by RDS) |
| DB parameter group | `rds.force_ssl=1`, `shared_preload_libraries=pg_stat_statements`, `log_min_duration_statement=500`, `log_lock_waits=1`, `log_temp_files=10240`, `log_statement=none`, `password_encryption=scram-sha-256`, `idle_in_transaction_session_timeout=300000` |
| Secrets (6, KMS) | `pos-<env>/app-db`, `/jwt` (64), `/website-api-keys` (48), `/razorpay` (placeholders + webhook secret), `/bootstrap-admin` (24), `/origin-verify` (48). Retained on delete. No rotation Lambda (manual procedure, `PRODUCTION_OPERATIONS_GUIDE.md`) |
| EFS file system | KMS-encrypted, General Purpose, Elastic throughput, IA after 30 d (back on first access), resource policy denies non-TLS, anonymous access off, retained; mount targets in the 2 isolated subnets |
| EFS access point `/pos-assets` | uid/gid 1000 (the image's `node` user), created 0750 |
| AWS Backup vault `pos-<env>-vault` + plan `pos-<env>-daily` | Daily 03:30 IST (RDS instance + EFS), prod also monthly; vault KMS-encrypted, retained |
| S3 `AccessLogs` | S3 access logs of the other buckets; SSE-S3, all public access blocked, TLS-only, versioned, expires after 90 d |
| S3 `MigrationDumps` | `pg_dump` archives for data migration: SSE-KMS (data key), public access blocked, TLS-only, versioned, access-logged, expires after 90 d |
| CDK log-retention Lambda | Sets the RDS log-group retention |

Outputs: `DbEndpoint`, `MasterSecretArn`, `BootstrapAdminSecretName`, `MigrationBucketName`.

## PosCi-`<env>`

| Resource | Details |
|---|---|
| ECR `nextlevel-pos-<env>` | Scan on push, **immutable tags** (git SHA), KMS (AWS-managed), keep last 50 images, retained |
| SSM parameter `/pos/<env>/app/image-tag` | The released tag. Written by the deploy workflow after a COMPLETED rollout; read by the app stack's task definitions at deploy time, so `cdk deploy` never reverts the image |
| GitHub OIDC provider | `token.actions.githubusercontent.com`, audience `sts.amazonaws.com` (one per account; created by staging's stack by default) |
| IAM role `pos-<env>-github-deploy` | Trust: `repo:<githubRepo>:environment:<env>` only, 1 h sessions. Allows: ECR push/pull on its repo (+ `GetAuthorizationToken`), `RegisterTaskDefinition`/`DescribeTaskDefinition`, `RunTask` of `pos-<env>-migrate:*` in cluster `pos-<env>`, `DescribeTasks`/`DescribeServices`/`UpdateService` on that cluster/service, `iam:PassRole` of the 4 task roles to `ecs-tasks` only, Get/Put of the image-tag parameter, read of `/pos/<env>/migrate` logs, `DescribeStacks` of `Pos*-<env>`. No CloudFormation deploy rights: infrastructure changes are an operator's `cdk deploy` |

## PosApp-`<env>`

| Resource | Details |
|---|---|
| Custom resource (AwsCustomResource + Lambda) | Looks up the `com.amazonaws.global.cloudfront.origin-facing` prefix list id at deploy time (skip with `-c cloudfrontPrefixListId=`) |
| SG ingress on `AlbSg` | That prefix list, TCP 80 (443 with a domain). The only ALB ingress |
| ALB (internet-facing, public subnets) | Idle timeout 120 s (> 30 s WS heartbeat, > 60 s CloudFront keep-alive), drop invalid headers, desync mitigation defensive, `xff_header_processing.mode=append`, deletion protection in prod. **No access logs** (they would store `/ws?token=`); WAF logs are the request log |
| Listener | HTTP 80, or HTTPS 443 with `origin.<domain>` cert and the recommended TLS policy. **Default action: fixed 403** |
| Listener rule (priority 10) | Forward to the target group only if `X-Origin-Verify` equals the `/origin-verify` secret (CloudFormation dynamic reference; never in the template text) |
| Target group | IP targets :8080, health `GET /api/health` = 200 every 15 s (2 healthy / 3 unhealthy), deregistration delay 30 s |
| ECS cluster `pos-<env>` | Container Insights (enhanced) |
| Log groups | `/pos/<env>/app`, `/pos/<env>/migrate` (30 d, retained) |
| IAM roles (4) | `pos-<env>-app-exec`, `-migrate-exec` (pull image, write logs, read exactly their injected secrets, `kms:Decrypt` on the data key via Secrets Manager only); `pos-<env>-app-task`, `-migrate-task` (EFS ClientMount/ClientWrite only) |
| Task definition `pos-<env>-app` | Fargate **ARM64**, 1 vCPU / 2 GB, image `nextlevel-pos-<env>:<SSM tag>`, command `serve`, user `1000:1000`, read-only root FS, `/tmp` scratch volume, EFS at `/data/assets` (TLS + IAM), container health check, stop timeout 30 s. Env: `NODE_ENV=production`, `REALTIME_FANOUT=pg`, `TRUST_PROXY=<VPC CIDR>`, `TRUST_PROXY_HOPS=2`, `DB_HOST/PORT/NAME`, `DB_SSL=true`, `DB_CA_BUNDLE`, `DB_POOL_MAX=20`, `ASSETS_DIR`, `RESTAURANT_TZ`, `RESTAURANT_NAME`, `AWS_REGION` (+ `PUBLIC_ASSET_BASE_URL` with a domain). Secrets: `POS_APP_SECRET`, `JWT_SECRET`, `WEBSITE_API_KEYS` (+ 3 Razorpay keys when `websiteOrdersEnabled`) |
| Task definition `pos-<env>-migrate` | ARM64, 0.5 vCPU / 1 GB, 30 GB ephemeral, command `migrate`, same image/user/read-only root/EFS. Env adds `SEED_MENU=true`. Secrets: `DB_ADMIN_SECRET` (RDS-managed master), `POS_APP_SECRET`, `BOOTSTRAP_ADMIN_SECRET` |
| ECS service `pos-<env>-app` | Fargate LATEST, private subnets, no public IP, `AppSg`, min 100 % / max 200 %, **circuit breaker with rollback**, grace 90 s, attached to the target group. `-c bootstrap=true` → desired 0 |
| Autoscaling | min = desired, max = `appMaxCount`; CPU target 60 %, memory 75 % |

Outputs: `AlbDnsName`, `ClusterName`, `ServiceName`, `MigrateTaskFamily`, `TaskSubnets`, `MigrateSecurityGroup`.

## PosEdgeGlobal-`<env>` (us-east-1)

| Resource | Details |
|---|---|
| WAF web ACL `pos-<env>-edge` (CLOUDFRONT) | 0 Amazon IP reputation; 1 Core rule set (`SizeRestrictions_BODY` → count); 2 block body-size-labelled requests except `POST /api/callable/catalogAdmin/uploadItemImage`; 3 Known bad inputs; 4 rate `POST /api/auth/login` 300/5 min/IP; 5 rate `POST /api/qr/orders` 500/5 min/IP; 6 rate all 6000/5 min/IP. All configurable |
| WAF logging | `aws-waf-logs-pos-<env>` (30 d), query string, `authorization`, `x-guest-session`, `x-api-key`, `cookie` redacted |
| ACM certificate | Only with `domainName` (DNS-validated in the given zone) |
| Cross-region export writer (CDK Lambda) | Hands the ACL ARN / certificate ARN to the ap-south-1 edge stack |

## PosEdge-`<env>` (ap-south-1; CloudFront is global)

| Resource | Details |
|---|---|
| CloudFront distribution | Origin = ALB (or `origin.<domain>` HTTPS-only TLS 1.2) with header `X-Origin-Verify`; read/keep-alive 60 s. Default, `/api/*`, `/ws`: CachingDisabled + AllViewerExceptHostHeader, all methods, no compression. `/assets/*`, `/fonts/*`: CachingOptimized, compressed. Redirect to HTTPS, HTTP/2+3, IPv6, Price Class 200 (includes India), WAF attached, TLSv1.2_2021 with a domain. **No standard logs** (they always keep the query string) |
| Response headers policy | HSTS 365 d (override), `X-Content-Type-Options`; CSP etc. stay with the server |
| Route 53 A/AAAA aliases | Only with a domain |
| Cross-region export reader (CDK Lambda) | Reads the us-east-1 values |

Outputs: `DistributionDomainName`, `Url`.

## PosMonitoring-`<env>`

| Resource | Details |
|---|---|
| KMS key `alias/pos-<env>-alarms` + SNS topic `pos-<env>-alarms` | Encrypted, TLS-only publish, email subscription if `alarmEmail` |
| 13 alarms (alarm + OK → SNS) | ALB 5xx ≥ 10/5 min; target 5xx ≥ 10/5 min; unhealthy targets ≥ 1; healthy targets < 1 (missing = breaching); p95 latency ≥ 2 s; ECS CPU ≥ 85 %; ECS memory ≥ 85 %; RDS CPU ≥ 80 %; free storage < 5 GiB; freeable memory < 256 MiB; connections ≥ 120; read/write latency ≥ 50 ms. (D12 "replica lag": a Multi-AZ DB *instance* has no replica-lag metric; not applicable) |
| Dashboard `pos-<env>` | Requests/5xx, latency, healthy hosts, ECS CPU/memory, RDS CPU/connections/storage/memory, alarm status |
| CloudTrail `pos-<env>-trail` | Multi-region, global events, log-file validation, KMS key `alias/pos-<env>-cloudtrail`, S3 bucket (SSE-S3 bucket default, objects SSE-KMS by the trail, public access blocked, TLS-only, versioned, Glacier IR after 90 d, expire 730 d), CloudWatch Logs copy (90 d) |

## cdk-nag acknowledgments (all in code, with reasons)

RDS11 default port; IAM4 AWS-managed service-role policies (RDS monitoring, AWS Backup, CDK Lambdas); IAM5 bounded wildcards (ECR auth token, log streams, task-definition revisions, `DescribeManagedPrefixLists`); SMG4 app secrets without a rotation Lambda (master is RDS-rotated); RDS3 staging single-AZ; ECS2 non-secret env vars; S1 the access-log bucket itself; ELB2 / CFR3 access logs off (WebSocket token in the query string); CFR1 no geo restriction; CFR4/CFR5 only without a custom domain (default certificate, HTTP origin); L1 CDK-managed Lambda runtimes.
