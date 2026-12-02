# AWS architecture: Next Level POS

_Region ap-south-1 (Mumbai), two AZs (ap-south-1a/1b). Decisions D1–D16 in `AWS_MIGRATION_PLAN.md`. Code: `infra/` (CDK v2, TypeScript), `Dockerfile`, `deploy/aws/`, `.github/workflows/`._

## Diagram

```mermaid
flowchart LR
  subgraph Users
    T[Tills, kitchen screens,<br/>manager browsers]
    G[Guests: QR menu]
  end
  subgraph Global["Global / us-east-1"]
    WAF[AWS WAF web ACL<br/>managed rules + rate limits]
    CF[CloudFront<br/>HTTPS, HTTP/2+3, HSTS]
    ACM1[ACM cert<br/>custom domain only]
  end
  subgraph VPC["VPC ap-south-1 (2 AZs)"]
    subgraph Public
      ALB[ALB<br/>SG: CloudFront prefix list only<br/>403 unless X-Origin-Verify]
      NAT[NAT gateway x1]
    end
    subgraph Private_app["Private app subnets"]
      E1[ECS Fargate task A<br/>arm64, 1 vCPU / 2 GB]
      E2[ECS Fargate task B]
      M[One-off migrate task]
    end
    subgraph Isolated["Isolated data subnets"]
      RDS[(RDS PostgreSQL 16<br/>Multi-AZ, KMS, PITR 14 d)]
      EFS[(EFS: ASSETS_DIR<br/>dish photos + uploads)]
    end
  end
  SM[Secrets Manager]
  ECR[ECR]
  CW[CloudWatch logs, metrics,<br/>alarms -> SNS email]
  CT[CloudTrail -> S3]
  BK[AWS Backup vault]
  RZ[Razorpay API<br/>phase 2, off]
  GH[GitHub Actions<br/>OIDC role]

  T & G -->|HTTPS + WSS| CF
  WAF --- CF
  ACM1 --- CF
  CF -->|HTTP, or HTTPS with a domain<br/>+ secret origin header| ALB
  ALB --> E1 & E2
  E1 & E2 <-->|SQL + LISTEN/NOTIFY fan-out| RDS
  E1 & E2 -->|NFS over TLS| EFS
  M --> RDS & EFS
  E1 & E2 -.->|outbound| NAT -.-> RZ
  SM -.->|injected at start| E1 & E2 & M
  ECR -.-> E1 & E2 & M
  E1 & E2 & M -.-> CW
  BK -.-> RDS & EFS
  GH -->|push image, run migrate,<br/>update service| ECR
```

## Request paths

| Path | CloudFront behaviour | Origin | Notes |
|---|---|---|---|
| `/api/*`, `/ws`, default (SPA routes, `/menu/<token>`) | CachingDisabled, AllViewerExceptHostHeader (all headers, cookies, query strings; WebSocket upgrade), all methods | ALB → task :8080 | The server sets CSP and security headers; CloudFront adds HSTS |
| `/assets/*` (Vite hashed bundles, dish photos, thumbnails), `/fonts/*` | CachingOptimized, honours the server's `Cache-Control` (1 year immutable for hashed files, 7 days photos) | same | One origin, so web app and API always ship at the same version |

## Why one origin (D2)

The container serves the SPA, API, WebSocket and photos. Same-origin keeps the server-set CSP, the `/menu/<token>` guest routes and `/ws` working unchanged, and a rollback is one task-definition revision.

## Realtime across tasks (MIG-02)

`REALTIME_FANOUT=pg` (set only in the ECS task definition): each broadcast goes to local sockets first, then `pg_notify('pos_realtime', …)`. Every task holds one dedicated `LISTEN` connection (`application_name=pos-realtime-listen`; keepalive probe every 20 s; reconnect with backoff) and delivers other tasks' messages to its own hub. A task ignores its own messages by instance id. Payloads over the 8000-byte NOTIFY limit are chunked in one statement (one transaction) and reassembled. The role→channel rules stay in `wsHub.ts` on every task. Delivery across tasks is at-most-once; a till that reconnects re-reads its board (`web/src/lib/realtime.ts`). `/api/health` reports `realtime.fanout` (listening, published, received, dropped).

## Client address and the CloudFront-only ALB

The task sets `TRUST_PROXY=<VPC CIDR>` and `TRUST_PROXY_HOPS=2` (Security's implementation in `security.ts`): the viewer address is the one CloudFront appended. This is safe only because nothing but CloudFront can reach the ALB:

1. ALB security group ingress = the `com.amazonaws.global.cloudfront.origin-facing` managed prefix list, on the single listener port (looked up at deploy time by a custom resource, or `-c cloudfrontPrefixListId=`).
2. Listener default action = fixed 403. One rule forwards only when `X-Origin-Verify` equals the Secrets Manager value CloudFront sends.

Both are asserted in `infra/test/stacks.test.ts` ("ALB lock 1", "ALB lock 2"). Note: the prefix list weighs ~55 rules against the security-group rule quota (60), so the ALB has exactly one listener port (80 without a domain, 443 with one).

## In-memory, per-task state with two tasks

| State | Where | Behaviour with N tasks | Correctness problem? |
|---|---|---|---|
| WebSocket hub, heartbeat, revalidation sweep | `wsHub.ts`, `index.ts` | Each task owns its sockets; fan-out covers cross-task delivery; each task revalidates its own sockets | No (fixed by MIG-02) |
| Per-route rate limits | `security.ts` `installRateLimits` | Counters per task: effective limit ≈ N × configured (ALB round-robin) | No: limits are abuse ceilings, WAF rate rules apply globally in front, account lockout is in Postgres (`auth_throttle`) |
| Export concurrency (`EXPORT_MAX_CONCURRENT=2`) | `index.ts` | Up to 2 per task (4 with 2 tasks) | No: protects each task's event loop; DB load of 4 streamed exports is acceptable |
| Thumbnail in-flight map | `thumbnails.ts` | Two tasks may both build the same thumbnail once; write-then-rename on EFS keeps it atomic | No (duplicate work only) |
| Login lockout, idempotency, counters, stats cache | Postgres | Shared | No |
| Session signing | `JWT_SECRET` from one secret | A token from task A works on task B | No |

## Security posture (summary)

Private subnets for tasks, isolated subnets for RDS/EFS, no public IPs on tasks; security groups reference each other (no CIDR ingress except the CloudFront prefix list). Everything at rest is KMS-encrypted (customer key with rotation for RDS, EFS, secrets, Performance Insights, dumps bucket, backups); in transit: TLS viewer, RDS `rds.force_ssl=1` with `verify-full` against the Amazon RDS CA bundle baked into the image, EFS mounts with TLS + IAM. Containers run as uid 1000 with a read-only root filesystem; secrets arrive via ECS `secrets`, never plain env. The app connects as `pos_app` (never superuser: bills, voids, audit log and payment markers are append-only by GRANT). WAF: IP reputation, common rule set (body-size rule counts only, for photo uploads), known bad inputs, rate limits. CloudTrail multi-region with log-file validation. cdk-nag AwsSolutions runs on every synth; each acknowledged finding carries a written reason in code.
