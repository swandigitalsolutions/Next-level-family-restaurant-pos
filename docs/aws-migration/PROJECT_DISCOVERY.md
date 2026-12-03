# Project discovery

_Project manager, 30 Nov 2026. Read from the source, not assumed._

## Repository

| Path | Contents |
|---|---|
| `pos/aws/backend` | The server: Node ≥ 22.12, Fastify 5, TypeScript 5, `pg`, `@fastify/websocket`, `@fastify/static`, `jsonwebtoken`, `sharp`. Tests: `node:test` via ts-node, 37 test files. Lint: ESLint 8. The folder name `aws` is historical |
| `pos/aws/db` | 11 SQL migrations (`001_init` … `011_qr_order_retry_key`; `005_supabase_lockdown` is Supabase-only), rollbacks for 006–011, and menu seeds (`seed-menu.mjs` 202 dishes, `seed-cafe.mjs` 55 cafe items) |
| `pos/aws/hosting/assets` | 26 MB of dish photos and brand assets, with credits |
| `pos/web` | React 19, React Router 7, Vite 8, TypeScript 6. Tests: Vitest 5 + jsdom. Lint: oxlint. Browser suite: `e2e/audit.e2e.mjs` (Playwright) |
| `pos/tools` | API workflow, security, reconnect and install checks for test servers |
| `deploy/` | Single-VPS kit: provisioning, pgBackRest backups, PITR, monitoring, releases/rollback, systemd units, Caddy. Prepared but never run on a real server |
| `docs/audit` | November 2026 audit: architecture, functional, security, test results, load tests (3.66 M synthetic bills) |
| `docs/archive` | Superseded plans, including an earlier AWS Lambda/Cognito design that was never deployed and was deliberately removed on 24 Nov 2026 |
| `design/` | UI prompt pack and HTML mockups |

Package manager: **npm**, with a lockfile per package. Before this project: no Dockerfile, no CI, no git repository in this copy (initialised by the Manager as the baseline commit `808225a`).

## Runtime architecture (current)

```
browsers (tills, tablets, kitchen screen)     guests' phones (QR)
        │  /api/*, /ws                               │ /menu/<token>, /api/qr/*
        ▼                                            ▼
 ┌──────────────── one Node process (Fastify) ─────────────────┐
 │ static React app · REST "callable" API · WebSocket hub      │
 │ JWT auth (role re-read from DB every request) · CSP         │
 │ rate limits + login guard · photo thumbnails (sharp)        │
 └───────────────────────────┬─────────────────────────────────┘
                             │ pg pool as role pos_app
                     PostgreSQL 16 (21 tables)
```

- **API shape:** a few REST routes (`/api/health`, `/api/auth/{login,me,logout}`, `/api/website/menu`, `/api/razorpay/webhook`, `/api/reports/export`, `/api/credits/photos`, QR guest routes) plus one RPC-style dispatcher `POST /api/callable/:module/:action` for the 10 staff handler modules (billing, catalogAdmin, dashboard, kitchen, qrOrdersAdmin, queries, staffAdmin, tablesAdmin, websiteOrdersAdmin, login).
- **Screens** (`pos/web/src/App.tsx`): login, guest menu `/menu/:token`, photo credits, kitchen, dashboard, food billing, alcohol billing, cafe till, QR orders, website orders (feature-flagged), orders, menu/catalog, tables, staff, audit log.
- **Roles:** admin, manager, owner (read-only), billing, kitchen, cafe_billing.
- **State held in process memory:** WebSocket connections and the alarm channels, rate-limit counters, export concurrency, thumbnail cache. This is what blocks running more than one instance without changes (addressed by MIG-02).
- **Files written at runtime:** uploaded dish photos and thumbnails under `ASSETS_DIR`.
- **External integrations:** Razorpay (website ordering only, off by default, never tested live). The public website is a separate repository that calls `/api/website/*` with an API key. Printing happens in the browser (see `pos/PRINTING.md`).
- **No scheduled jobs or queues** were found in the server. Backups and monitoring are VPS cron/systemd jobs in `deploy/`.

## Findings that shape the migration

1. **Nothing is in production.** There's no live database to move, so the cutover is a first load plus verified dump/restore tooling for later.
2. The app is **same-origin by design** (server-set CSP, guest URL routes, WebSocket), so it's served from one origin behind CloudFront (plan D2).
3. **Single-instance assumptions** (WebSocket hub, uploads on local disk) must be resolved before running 2 tasks (D4, D5).
4. The existing audit claims no open Critical/High security issues. That claim is being **independently re-verified** by the security review, not trusted.
5. Dormant Cognito/API Gateway code is still imported. It's left in place unless the security review shows it is reachable and dangerous.
6. Local tooling: Docker 29 and Node 24 are present. **No AWS CLI and no AWS credentials**, so a live deployment is externally blocked.

Detailed inventories: [FEATURE_INVENTORY.md](FEATURE_INVENTORY.md) (QA), [API_INVENTORY.md](API_INVENTORY.md) and [DATABASE_SCHEMA_AUDIT.md](DATABASE_SCHEMA_AUDIT.md) (Migration), [SECURITY_AUDIT_PLAN.md](SECURITY_AUDIT_PLAN.md) (Security), [TESTING_STRATEGY.md](TESTING_STRATEGY.md) (QA). The current architecture in full: [../audit/PROJECT_ARCHITECTURE.md](../audit/PROJECT_ARCHITECTURE.md). The target: [AWS_MIGRATION_PLAN.md](AWS_MIGRATION_PLAN.md).
