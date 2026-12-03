# Next Level POS: Technical Documentation and Audit Report

| | |
|---|---|
| **System** | Next Level Family Restaurant point-of-sale (staff app, guest QR menu, kitchen display) |
| **Code audited** | The working copy's `main` branch at commit `93606fc`. **That copy has not yet been pushed to this GitHub repository.** It includes the AWS infrastructure (`infra/`), the `Dockerfile` and migration 012, which this repository's `main` does not yet have. Some sections therefore describe code that is not on GitHub yet |
| **Audit date** | 3 December 2026 |
| **Audit method** | Read the source code, database migrations, Dockerfile, deployment scripts, infrastructure code, CI workflows and project documents. No code, schema or configuration was changed. Nothing was deployed or run against a server. |
| **Readers** | The restaurant owner, IT staff and engineers who will install, host or maintain the system |

### How to read the status marks

Every important statement in this report carries one of these marks:

| Mark | Meaning |
|---|---|
| **[Code]** | Confirmed by reading the source code or configuration in this repository |
| **[Doc]** | Stated in the project's own documents or scripts, but not yet executed on real hardware or a real server |
| **[Unverified]** | Cannot be confirmed from the repository. Must be checked on site or with a supplier |

---

## Contents

1. [Executive summary](#1-executive-summary)
2. [Technology stack and system architecture](#2-technology-stack-and-system-architecture)
3. [User roles and access permissions](#3-user-roles-and-access-permissions)
4. [Database structure](#4-database-structure)
5. [API overview](#5-api-overview)
6. [Hardware, operating system and software requirements](#6-hardware-operating-system-and-software-requirements)
7. [Local (on-premises) installation and deployment](#7-local-on-premises-installation-and-deployment)
8. [Online (cloud) hosting and deployment](#8-online-cloud-hosting-and-deployment)
9. [New restaurant installation and configuration](#9-new-restaurant-installation-and-configuration)
10. [Environment variables and third-party integrations](#10-environment-variables-and-third-party-integrations)
11. [Security](#11-security)
12. [Backups and recovery](#12-backups-and-recovery)
13. [Maintenance and updates](#13-maintenance-and-updates)
14. [Troubleshooting](#14-troubleshooting)
15. [Recommended deployment architecture and estimated costs](#15-recommended-deployment-architecture-and-estimated-costs)
16. [Items that could not be verified, and discrepancies found](#16-items-that-could-not-be-verified-and-discrepancies-found)

---

## 1. Executive summary

- **What it is.** One Node.js server serves the whole system: the REST API, live order alerts over WebSocket, the React staff app, the guest QR menu and dish photos. PostgreSQL 16 is the only data store. Staff use the app in a web browser, so tills, tablets and phones need no installed POS software. **[Code]**
- **Where it can run.** The repository supports three ways to host it:
  1. **On-premises.** A Raspberry Pi 5 or a Linux machine in the restaurant. Billing keeps working when the internet is down.
  2. **Single cloud VPS.** Ubuntu 24.04 with Caddy for HTTPS. Provisioning, backup and monitoring scripts are included.
  3. **AWS.** ECS Fargate, RDS PostgreSQL and CloudFront, defined with the AWS CDK.

  **Management chose the on-premises ("local-first") route** (recorded in `docs/audit/DEPLOYMENT_COMPARISON.md`). **[Code] / [Doc]**
- **Phase 1 scope.** Food, bar and cafe billing, table sessions, QR ordering at the table, a two-stage alarm (reception, then kitchen), the kitchen display, bill history, the dashboard, the audit log, and staff and menu management.
  - Website pre-ordering with Razorpay payments exists in the code but is **switched off** on both the server and the staff app. **[Code]**
- **Test status.** The project's latest QA report on integrated `main` (`0edc6e9`) records:
  - backend 375/375 passing;
  - browser end-to-end 62/62;
  - smoke 21/21.

  The auditor did not re-run these tests. **[Doc]**
- **Production readiness.** The project's own README says **"not production-ready"**. The system has never run on the restaurant's hardware, on a cloud server or on AWS. Printers, payments, backups and failover are untested on real equipment. **[Doc]**
- **Single-restaurant product.** The restaurant's name and logo are hard-coded in several screens and on the printed receipt. The bundled menu is this restaurant's own menu. **Setting it up for another restaurant needs code changes** (§9.1). **[Code]**

---

## 2. Technology stack and system architecture

### 2.1 Technology stack

| Layer | Technology | Version (from manifests) | Source |
|---|---|---|---|
| Runtime | Node.js | Backend `>=22.12`. Web build `^22.22.2 \|\| >=24.15.0`. `.nvmrc` = `22.22` | `pos/aws/backend/package.json`, `pos/web/package.json`, `.nvmrc` **[Code]** |
| HTTP server | Fastify | `^5.12.5` | backend `package.json` **[Code]** |
| Realtime | `@fastify/websocket` (ws) | `^11.3.1` (ws 8.23.1 per git log) | **[Code]** |
| Static files | `@fastify/static` | `^10.1.4` | **[Code]** |
| Database driver | `pg` | `^8.12.0` | **[Code]** |
| Sessions | `jsonwebtoken` (HS256) | `^9.0.3` | **[Code]** |
| Image processing | `sharp` (native module) | `^0.35.4` | **[Code]** |
| Backend language | TypeScript, compiled with `tsc` | `^5.5.0` | **[Code]** |
| Frontend | React with React Router | React `^19.2.8`, react-router-dom `^7.18.4` | `pos/web/package.json` **[Code]** |
| Frontend build | Vite, TypeScript | Vite `^8.3.0`, TS `~6.0.2` | **[Code]** |
| QR codes | `qrcode` | `^1.5.4` | **[Code]** |
| Database | PostgreSQL 16. Extensions `pgcrypto` and `pg_trgm` | 16 | migrations, Dockerfile, CDK (`VER_16_13`) **[Code]** |
| Tests | Node test runner (backend), Vitest (web), Playwright (end-to-end) | — | **[Code]** |
| Lint | ESLint (backend), oxlint (web) | — | **[Code]** |
| Container | Docker multi-stage, `node:22-bookworm-slim`, arm64 and amd64, `tini` as PID 1 | — | `Dockerfile` **[Code]** |
| VPS tooling | Ubuntu 24.04, Caddy, systemd, pgBackRest, restic, fail2ban | — | `deploy/` **[Code]** |
| AWS tooling | AWS CDK v2 `2.276.0`, cdk-nag `3.0.2` | — | `infra/package.json` **[Code]** |
| CI/CD | GitHub Actions: `ci.yml` (build, lint, test, image smoke), `deploy.yml` (ECS deploy through OIDC) | — | `.github/workflows/` **[Code]** |

**Package manager:** npm, with a `package-lock.json` in each package. There is no root workspace. Each folder (`pos/aws/backend`, `pos/web`, `pos/aws/db`, `infra`) is installed on its own. **[Code]**

**Note on folder names.** The server lives in `pos/aws/backend`. The project's README explains that the `aws` in that path is historical. The same server code runs on-premises, on a VPS and on AWS. **[Doc]**

### 2.2 Repository layout

```
.
├── pos/aws/backend      Server (Fastify + TypeScript): src/server, src/handlers, src/lib, test/
├── pos/aws/db           SQL migrations 001–012 (+ rollback/), menu seed scripts and data
├── pos/aws/hosting      Bundled dish photographs and photo credits
├── pos/web              React staff app and guest QR menu (Vite)
├── pos/tools            Verification and security tools for test servers
├── pos/scripts          Windows PowerShell backup/restore scripts (development only)
├── deploy/              Single-VPS kit: scripts, systemd units, Caddy, pgBackRest config
├── deploy/aws           Container entrypoint, migration task, dump/restore tools, local compose run
├── infra/               AWS CDK app (network, data, app, edge, monitoring, CI stacks)
├── Dockerfile           One image for the server and the one-off operations jobs
├── compose.aws-local.yml  Local production-like run (Postgres + migrate + 2 app replicas)
├── docs/                Audit reports, AWS migration documents, load tests, archive
└── design/              UI prompt pack and mockups
```

### 2.3 Runtime architecture

```
 Browsers (tills, kitchen screen, manager phone)        Guest phones (table QR code)
          │  HTTP(S) + WebSocket /ws                           │  HTTP(S)  /menu/:token, /api/qr/*
          ▼                                                    ▼
 ┌────────────────────────────────────────────────────────────────────────────┐
 │  ONE Node.js process (pos/aws/backend/dist/server/index.js), port 8080      │
 │                                                                            │
 │  Security layer: rate limits · security headers · CSP · error scrubbing    │
 │  /api/auth/*          sign-in, me, sign-out (JWT, role read from DB)       │
 │  /api/callable/:module/:action   9 authenticated modules (§5.2)            │
 │  /api/qr/*            public guest QR menu and orders                      │
 │  /api/website/*       public website API (closed unless enabled)           │
 │  /api/razorpay/webhook  payment webhook (closed unless enabled)            │
 │  /api/reports/export  streamed CSV export                                  │
 │  /ws                  WebSocket hub: channels live_orders / kitchen /      │
 │                       website_orders, chosen on the server by role         │
 │  /assets/*            dish photos + generated thumbnails (sharp)           │
 │  /*                   built React app (pre-compressed .br/.gz), SPA        │
 └───────────────────────────────┬────────────────────────────────────────────┘
                                 │ pg pool (DB_POOL_MAX), role pos_app (never superuser)
                                 ▼
                     PostgreSQL 16 database `posdb`, 21 tables
```

**[Code]**: `pos/aws/backend/src/server/index.ts`.

**Key design points [Code]:**

- **Handlers shared across hosting targets.** The business handlers were written as AWS Lambda handlers. `server/event.ts` adapts Fastify requests into Lambda-shaped events, so the same handler code runs on every target.
- **Realtime.** With one process (on-premises or VPS), the WebSocket fan-out happens in memory (`server/wsHub.ts`). With several processes (AWS, `REALTIME_FANOUT=pg`), alerts also travel between processes through PostgreSQL `LISTEN/NOTIFY` (`server/pgFanout.ts`).
- **Role checks happen on the server.**
  - The session token holds only a user id. The role is read from PostgreSQL on every request.
  - Open WebSockets are re-checked every 15 seconds (`WS_REVALIDATE_MS`).
  - A role change or deactivation therefore takes effect immediately.
- **Bills cannot be changed or deleted.** Migration `002_privileges.sql` revokes `UPDATE` and `DELETE` on `bills`, `audit_log` and `website_payments` from the application role. `bill_voids` is also write-once (`004`). The server refuses to start if it connects as a superuser, because a superuser ignores these revokes.
- **Money arithmetic.** Calculations run in integer paise with half-up rounding (`lib/money.ts`). Prices are always re-read from the database on the server. Prices sent by a browser are ignored.

### 2.4 Business workflow: the two-stage alarm **[Code]**

```
Guest orders by QR (or a paid website order, when enabled)
      → RECEPTION channel rings   (roles: billing, manager, admin)
Reception presses "Accept to Kitchen"   (kitchen.acceptOrderToKitchen)
      → KITCHEN channel rings     (roles: kitchen, manager, admin)
Kitchen: QUEUED → PREPARING → READY → DONE   (kitchen.setKitchenTicketStatus)
```

Alert tones are generated in the browser (Web Audio), not loaded from audio files. They therefore keep working without internet access. **[Code]** (`pos/web/src/alarm/`)

### 2.5 Bill series and numbering **[Code]**

| Series | Prefix | Counter row | Used by |
|---|---|---|---|
| Food | `FOOD-` | `foodBill` | Food till, food part of a table |
| Bar | `ALC-` | `alcoholBill` | Bar till, bar part of a table |
| Cafe | `CAFE-` | `cafeBill` | Outside-cafe till |
| QR order | `QR-` | `qrOrder` | Guest QR orders |
| Website order | `WEB-` | `website` | Website pre-orders (off) |

A table with both food and drinks settles into **two bills**: one `FOOD-` and one `ALC-`.

---

## 3. User roles and access permissions

### 3.1 Roles

The database permits exactly six roles: `users.role CHECK (... IN ('admin','manager','owner','billing','kitchen','cafe_billing'))`. **[Code]**

The legacy names `staff` and `cafe` are accepted and mapped to `billing` and `cafe_billing`.

| Role | Purpose | Screen after sign-in |
|---|---|---|
| `admin` | Full control, including staff accounts and the audit log | Dashboard |
| `manager` | All operations, menu, tables, reports. **No** staff management and **no** audit log | Dashboard |
| `owner` | View only: dashboard, bill history, audit log. The app hides every control that writes | Dashboard |
| `billing` | Food and bar tills, table sessions, QR order board (reception) | Dashboard |
| `kitchen` | Kitchen display only. **Never sees prices or money** | Kitchen |
| `cafe_billing` | Outside-cafe till only | Cafe |

**There is no waiter role in `main`.** A waiter-tablet module (`FEAT-W`) is in progress on the separate branch `feat/waiter-ordering`. The project tracker records it as 30% complete with an unmerged migration 013. It is **not part of the audited code**. **[Doc]**

### 3.2 Screen access (staff app)

**[Code]** `pos/web/src/lib/nav.ts`. The server enforces the same rules again (§3.3).

| Screen (path) | admin | manager | owner | billing | kitchen | cafe_billing |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| Dashboard `/dashboard` | ✔ | ✔ | ✔ (view) | ✔ | | |
| Food billing `/billing` | ✔ | ✔ | | ✔ | | |
| Bar billing `/alcohol` | ✔ | ✔ | | ✔ | | |
| Cafe billing `/cafe` | ✔ | ✔ | | | | ✔ |
| QR orders `/qr-orders` | ✔ | ✔ | | ✔ | | |
| Website orders `/website-orders` (hidden while switched off) | ✔ | ✔ | | ✔ | | |
| Kitchen `/kitchen` | ✔ | ✔ | | | ✔ | |
| Bill history `/orders` | ✔ | ✔ | ✔ (view) | ✔ | | |
| Menu `/menu` | ✔ | ✔ | | | | |
| Tables & QR `/tables` | ✔ | ✔ | | | | |
| Staff `/staff` | ✔ | | | | | |
| Audit log `/audit` | ✔ | | ✔ | | | |

Public pages that need no sign-in: `/login`, `/menu/:token` (guest QR menu) and `/credits` (photo credits).

### 3.3 Server-side permission matrix (API actions)

**[Code]** `lib/config.ts` role groups and `assertRole` calls in `handlers/callable/*.ts`. Unless a row says otherwise, "Ops" means admin, manager and billing.

| Module · action | Allowed roles |
|---|---|
| `staffAdmin` · listStaff, createStaff, updateStaff, deactivateStaff | admin |
| `catalogAdmin` · upsertCategory, deleteCategory, upsertCatalogItem, uploadItemImage, deleteCatalogItem | admin, manager |
| `tablesAdmin` · createTable, updateTable, regenerateQrToken | admin, manager |
| `billing` · createBill (FOOD / ALCOHOL) | Ops |
| `billing` · createBill (CAFE), findBillByClientRef | admin, manager, billing, cafe_billing |
| `billing` · openTable, settleTable, releaseTable | Ops |
| `billing` · voidBill (cancel a bill, reason of 4–300 characters required) | admin, manager |
| `kitchen` · acceptOrderToKitchen | Ops |
| `kitchen` · setKitchenTicketStatus | admin, manager, kitchen |
| `qrOrdersAdmin` · setQrOrderStatus, pushQrOrderToBill | Ops |
| `websiteOrdersAdmin` · all actions (module returns 404 while website ordering is off) | Ops |
| `dashboard` · getRollingStats | admin, manager, owner, billing |
| `dashboard` · rebuildStats | admin |
| `queries` · listCategories | admin, manager, billing, cafe_billing, kitchen |
| `queries` · listCatalogItems (contains prices) | admin, manager, billing, cafe_billing |
| `queries` · listTables, getTableSession, saveTableSession, listWebsiteOrders, getWebsiteOrder, qrAdminTables, qrAdminOrders, qrPulse | Ops |
| `queries` · listBills, dayTotals | Ops + cafe_billing |
| `queries` · getBill | Ops + cafe_billing + owner |
| `queries` · listOrders | Ops + owner |
| `queries` · auditLog | admin, owner |
| `queries` · dashboard | admin, manager, owner, billing |
| `queries` · listKitchenTickets | admin, manager, kitchen |
| `GET /api/reports/export` (CSV) | admin, manager |
| `GET /api/realtime/stats` | admin, manager |

### 3.4 Realtime channel subscription by role **[Code]** (`server/wsHub.ts`)

| Role | live_orders (reception alarm) | kitchen (kitchen alarm) | website_orders |
|---|:-:|:-:|:-:|
| admin, manager | ✔ | ✔ | ✔ |
| billing | ✔ | | ✔ |
| kitchen | | ✔ | |
| cafe_billing, owner | | | |

The server decides each subscription, not the browser. A cook's device therefore never receives an order before reception accepts it.

---

## 4. Database structure

### 4.1 Overview **[Code]**

- **Engine.** PostgreSQL 16, one database (`posdb`), schema `public`.
- **Migrations.** Twelve numbered files in `pos/aws/db/migrations/`. Rollback scripts exist for 006 to 012 in `migrations/rollback/`.
- **Tables.** 21 application tables, plus `schema_migrations`, which the deployment tooling creates.
- **Identifiers.** Primary keys are text ids (for example `u_…`, `item_food_7`, `bill_…`). They are kept from an earlier Firestore data model.
- **Money.** Stored as `numeric(10,2)` rupees on bills and as integer paise on website orders.
- **Business dates.** `date_key` (`YYYY-MM-DD` in the restaurant's time zone) and `hour` are written when the row is created.

### 4.2 Migrations

| File | What it does | Notes |
|---|---|---|
| `001_init.sql` | Creates 19 tables, indexes, `pgcrypto`, seeds `counters` and `stats_rolling` | Cannot be re-run |
| `002_privileges.sql` | Grants to `pos_app`. **Revokes UPDATE/DELETE** on `bills`, `audit_log` and `website_payments` | Requires `pos_app` to exist first |
| `003_signout.sql` | `users.tokens_valid_from` (server-side sign-out cutoff) | |
| `004_bill_voids.sql` | `bill_voids` table (write-once record of cancelled bills) | |
| `005_supabase_lockdown.sql` | Locks tables away from Supabase's public Data API | **Supabase only.** Skipped by both migration runners |
| `006_kitchen_ticket_cancelled.sql` | Adds `CANCELLED` to kitchen ticket status | Can be applied during service |
| `007_qr_guest_session.sql` | `qr_orders.guest_session_hash` (guest privacy) | Apply outside service hours |
| `008_fk_indexes.sql` | Foreign-key indexes, `CREATE INDEX CONCURRENTLY` | **Must not run inside a transaction** |
| `009_phone_search_index.sql` | `pg_trgm` and a trigram index on phone digits, built concurrently | Run as `postgres`. Not inside a transaction |
| `010_stats_day_cache.sql` | `stats_day_cache` (dashboard cache of closed days) | |
| `011_qr_order_retry_key.sql` | `qr_orders.client_ref`, `request_hash` (retry-safe QR orders) | |
| `012_revoke_schema_migrations.sql` | Revokes all privileges on `schema_migrations` from `pos_app` | Missing from `DEPLOYMENT_GUIDE.md` §3.2 (see §16) |

**Required set for a new install:** 001–004 and 006–012, in that order. Both automated runners apply exactly this set: `deploy/scripts/migrate.sh` and `deploy/aws/ops/migrate.mjs`. **[Code]**

### 4.3 Tables

| Table | Purpose | Key columns and constraints |
|---|---|---|
| `users` | Staff accounts | `uid` PK. `username_lower` unique. `role` (6 values). `status` active/inactive. `tokens_valid_from` (003) |
| `user_credentials` | Password hashes, separate from profile data | `uid` PK → users. `password_hash` (Werkzeug format: scrypt or pbkdf2) |
| `categories` | Menu categories | `kind` food/alcohol/cafe. `sales_channel` RESTAURANT/OUTSIDE_CAFE. Active name unique per kind |
| `catalog` | Menu items | `price ≥ 0`. `tax_rate`. `stock_qty` (NULL = not tracked). `brand`, `bottle_size` (bar). `image_path` |
| `restaurant_tables` | Dining tables | `table_no` unique. `qr_token` unique. `status` available/occupied. `open_session_id` |
| `table_sessions` | An open or settled table | `items` jsonb. Totals. `settled_bill_ids` |
| `bills` | Final bills (**insert-only**) | `bill_no` unique. `type` FOOD/ALCOHOL/CAFE. `source` table/counter/website/cafe. Totals. `payment_method`. `items` jsonb. `client_ref` unique (retry safety). GIN `search_tokens` |
| `bill_voids` | Cancelled-bill records (**insert-only**) | `bill_id` PK → bills. `reason`. `voided_by_uid` |
| `counters` | Bill and order number sequences | `foodBill`, `alcoholBill`, `cafeBill`, `qrOrder`, `website` |
| `qr_orders` | Guest QR orders | `public_ref` PK. Status NEW→ACCEPTED→PREPARING→READY→SERVED / CANCELLED. `guest_session_hash`, `client_ref` |
| `kitchen_tickets` | Kitchen display tickets | Unique (`source`, `source_id`). Status QUEUED/PREPARING/READY/DONE/CANCELLED. Holds no prices |
| `audit_log` | Who did what (**insert-only**) | `actor_*`, `action`, `entity_*`, `details` jsonb |
| `stats_rolling` | Live dashboard snapshot (one row) | jsonb: today, trend, payment mix, top items, hourly |
| `stats_day_cache` | Cached totals of closed days (010) | Cleared for a day when a bill from that day is cancelled |
| `stats_daily` | Daily totals | **Not referenced by the current server code** (legacy) |
| `auth_throttle` | Sign-in lockout counters | Hashed keys only. No raw usernames or IP addresses are stored |
| `app_config` | Key/value configuration | **Not referenced by the current server code** (legacy) |
| `website_orders` | Website pre-orders (phase 2) | Status and payment-status state machines. Paise amounts |
| `website_order_idempotency` | Idempotency keys for website orders | |
| `website_payments` | Razorpay webhook markers (**insert-only**) | `marker_id` PK |
| `ws_connections` | WebSocket connection registry from the old AWS Lambda design | Used only by the Lambda fallback in `lib/broadcastClient.ts`. The self-hosted server keeps sockets in memory |

### 4.4 Database roles

| Role | Used by | Rights |
|---|---|---|
| `postgres` (or the RDS master `posadmin`) | Migrations, backups, administration | Superuser / owner |
| `pos_app` | The running server | SELECT/INSERT/UPDATE/DELETE on tables, **except** no UPDATE/DELETE on `bills`, `bill_voids`, `audit_log`, `website_payments`, and no access to `schema_migrations`. Must be `NOSUPERUSER NOBYPASSRLS` |

### 4.5 Data volume (measured by the project, on a laptop) **[Doc]**

- **Per year.** About 3.2 GB of database per year at 5,000 orders a day.
- **Three years.** Estimated at about 10–12 GB with indexes (`deploy/README.md`).
- **Small restaurant.** At about 150 bills a day, the on-premises plan estimates about 1 GB after several years (`docs/audit/DEPLOYMENT_PLAN.md`).
- **Load test.** The project tested with 3.66 million synthetic bills.

---

## 5. API overview

### 5.1 Conventions **[Code]**

- **Format.** JSON over HTTP on port 8080.
- **Authentication.** Staff calls use `Authorization: Bearer <JWT>`. The token comes from `/api/auth/login` and expires after 12 hours.
- **Request body limits.** 2 MB for most requests. 20 MB for `catalogAdmin/uploadItemImage` only, and the image itself is capped at 12 MB.
- **Errors.** Errors return `{ "error": { "code", "message" } }` with a correct status code: 400, 401, 403, 404, 409, 413, 422, 429, 500 or 503. A 5xx response never contains database messages or stack traces.
- **Caching.** All `/api/*` responses carry `Cache-Control: no-store` unless a route sets its own value.

### 5.2 Endpoints

| Method and path | Auth | Purpose |
|---|---|---|
| `GET /api/health` | Public | `{ok, db, time}`. Returns 503 if the database is down. Used by load balancers and monitoring |
| `GET /api/credits/photos` | Public | Attribution for the Creative Commons dish photos |
| `POST /api/auth/login` | Public, rate-limited and lockout-protected | Returns `{token, expiresIn, user}` |
| `GET /api/auth/me` | Bearer | Current user (role read fresh from the database) |
| `POST /api/auth/logout` | Bearer | Server-side sign-out: tokens issued before now are revoked. Always returns 200 |
| `POST /api/callable/:module/:action` | Bearer, role checked per action | All staff operations (§3.3). Modules: `staffAdmin`, `catalogAdmin`, `tablesAdmin`, `billing`, `kitchen`, `qrOrdersAdmin`, `websiteOrdersAdmin`, `dashboard`, `queries` |
| `GET /api/reports/export?type=food\|alcohol\|cafe\|all&from=YYYY-MM-DD&to=YYYY-MM-DD` | Bearer (admin, manager) | Streamed CSV. At most `EXPORT_MAX_CONCURRENT` (default 2) at once. Logged in the audit log |
| `GET /api/realtime/stats` | Bearer (admin, manager) | Live connection counts |
| `GET /api/qr/menu/:tableToken` | Public | Guest menu for a table |
| `POST /api/qr/orders` | Public, rate-limited per IP and per table | Place a guest order. Prices are re-computed on the server. Up to 40 lines and 50 of each item |
| `GET /api/qr/orders/:ref` | Public (guest session header) | Order status for the guest's phone |
| `GET /api/qr/tables/:tableToken/orders` | Public | The table's orders for today, limited by the guest-privacy fix (migration 007) |
| `GET /api/website/menu` | `X-API-Key` (from `WEBSITE_API_KEYS`) | Menu for the separate public website |
| `POST /api/website/orders` | `X-API-Key` + `Idempotency-Key` | Create a website order and a Razorpay order for a 50% advance. **Returns 503 unless `WEBSITE_ORDERS_ENABLED=true`** |
| `GET /api/website/orders/:ref` | `X-API-Key` + `X-Order-Token` | Website order status. **503 while disabled** |
| `POST /api/razorpay/webhook` | HMAC-SHA256 signature (`X-Razorpay-Signature`) | Payment confirmation. Accepts `payment.captured` and `order.paid` only in INR and only for the exact advance amount. **503 while disabled** |
| `GET /ws?token=<JWT>` | JWT in the query string; role re-checked every 15 s | Live alerts. Inbound frames are capped at 4 KiB. Tokens are removed from logs |
| `GET /assets/*` | Public | Dish photos (cached for 7 days) and generated thumbnails |
| `GET /*` | Public | The React app. Hashed files are cached for one year. `index.html` is revalidated on each load |

### 5.3 Business rules enforced by the server **[Code]**

- **Payment methods.** Only `Cash`, `Card` or `UPI` (`lib/money.ts`). The POS is not connected to any card terminal or UPI provider.
- **Discount.** May not exceed the subtotal.
- **Tax.**
  - **Food bills are always taxed at 0%.** The server ignores any `tax_percent` sent by a browser (`billing.ts`).
  - **Bar items** use the tax rate on each item. The menu editor defaults it to 18%. Tax is calculated after the discount, spread across the lines.
  - **Cafe items** have no tax.
- **Line limits.** Up to 200 lines per bill and 999 of each item.
- **Cancelled bills (voids).** Allowed for admin and manager only. A reason is required. The original bill stays unchanged, and a reprint is marked "CANCELLED — NOT A VALID BILL".
- **Stock.** Stock goes down when items are sold and never below zero. Items with `stock_qty` set to NULL are not tracked.

---

## 6. Hardware, operating system and software requirements

> **Important.** None of the hardware below has been tested with this software. The figures come from the project's own plans and laptop measurements. Every item marked **[Doc]** must pass the on-site tests in §7.8 before going live.

### 6.1 Server: on-premises

| | Minimum (from the project's plan) | Recommended |
|---|---|---|
| Device | Raspberry Pi 5, **8 GB** RAM **[Doc]** | Same, plus a second Pi 5 kept ready as a standby with the system preloaded **[Doc]** |
| Storage | M.2 NVMe HAT + **256 GB NVMe SSD**. The database must not run on a microSD card **[Doc]** | Same, plus a separate USB SSD (128 GB or more) for local backups **[Doc]** |
| Power | Official 27 W USB-C supply (5 V / 5 A) **[Doc]** | Line-interactive UPS, 600–1000 VA, with USB so the Pi shuts down cleanly through NUT **[Doc]** |
| Clock | **Pi 5 RTC battery.** Bill dates depend on it during power cuts when there is no internet **[Doc]** | Same |
| Cooling | Case with an active cooler **[Doc]** | Same |
| OS | Raspberry Pi OS Bookworm, 64-bit **[Doc]** | Same |

**Alternative.** Any 64-bit Linux machine (arm64 or amd64) can run the same software. The Docker image is built for both architectures. **[Code]**

**Sizing note.** The project measured the server at:
- **RAM:** about 354 MB at peak;
- **CPU:** under half of one core on average, at 100 simultaneous sessions. **[Doc]**

These measurements were taken on a Windows laptop, not on a Pi. The project's test H-2 (10 or more tills billing on a Pi for 10 minutes) has not been run. **[Unverified]**

### 6.2 Server: cloud VPS (from `deploy/README.md`)

Sized for 5,000 orders a day, 100 sessions, 100 orders a minute at peak, and 3 years of history **[Doc]**:

| | Minimum | Comfortable |
|---|---|---|
| vCPU | 4 | 6–8 |
| RAM | 8 GB | 12–16 GB |
| Disk | 100 GB SSD/NVMe | 150–200 GB |
| OS | **Ubuntu 24.04 LTS**, full virtual machine (KVM). `provision.sh` refuses OpenVZ/LXC containers **[Code]** | Same |
| Region | India | Same |

A single small restaurant is far below this load. The VPS kit's own budget target is ₹2,500 a month (§15).

### 6.3 Server: AWS (from `infra/lib/config.ts`) **[Code]**

| | Staging | Production |
|---|---|---|
| Region | ap-south-1 (Mumbai) | ap-south-1 |
| App | ECS Fargate, 1 task × 1 vCPU / 2 GB (scales to 2) | 2 tasks × 1 vCPU / 2 GB (scales to 4) |
| Database | RDS PostgreSQL 16, `db.t4g.medium`, single-AZ, 20–100 GB | `db.m7g.large` **Multi-AZ**, 50–500 GB |
| Backups | RDS 7 days; AWS Backup 14 days | RDS 14 days; AWS Backup 35 days |
| Photos | EFS | EFS |

### 6.4 Server software

| Software | Required version | Source |
|---|---|---|
| Node.js | **22.22.2 or newer on the 22 line** (or 24.15+). The backend alone accepts 22.12+, but the web app's `engines` field requires `^22.22.2 \|\| >=24.15.0`. The VPS kit pins 22.23.5 | **[Code]** |
| npm | The version bundled with Node | **[Code]** |
| PostgreSQL | **16**, with `pgcrypto` and `pg_trgm` (contrib) | **[Code]** |
| PostgreSQL client tools | 16 (`pg_dump` must not be older than the server) | Dockerfile **[Code]** |
| Reverse proxy (cloud) | Caddy (automatic Let's Encrypt HTTPS) | `deploy/caddy` **[Code]** |
| Backups (VPS) | pgBackRest, restic | `deploy/` **[Code]** |
| Optional (on-premises) | `cloudflared` (Cloudflare Tunnel), only for remote owner access or the public website menu | **[Doc]** |

### 6.5 Client devices (tills, kitchen screen, phones)

The app runs entirely in a browser. Requirements that follow from the code and the printing guide:

| Device | Requirement | Source |
|---|---|---|
| Any staff device | A current Chrome or Edge browser. **Version 131 or newer** for correct receipt page sizing | `pos/PRINTING.md` **[Doc]** |
| Billing tills (Food, Bar, Cafe) | Printing goes through the browser (`window.print()`) and the operating system's printer driver. **Windows PCs, laptops or touch POS terminals are the safe choice.** Android needs the printer maker's print service, which has not been tested | **[Code]** / **[Doc]** |
| Kitchen display | A 10-inch or larger tablet, or a TV with a small PC. Sound on, screen sleep off, permanently powered | **[Doc]** |
| Guest phones | Any modern browser. They scan the table QR code | **[Code]** |
| Manager / owner | Any phone or laptop browser | **[Code]** |

**The repository does not specify CPU, RAM or screen size for tills.** Because the client is a browser app (about 100 KB compressed), any device that runs a current Chrome or Edge well is suitable. Choose till specifications with the hardware supplier. **[Unverified]**

### 6.6 Peripherals

| Item | Requirement | Status |
|---|---|---|
| Receipt printer, one per billing counter | 80 mm thermal, auto-cutter, ESC/POS, USB (LAN optional), with a **Windows driver**. Tested models are not listed. `PRINTING.md` names Epson TM-T82/T88, TVS RP 3160, Rugtek and Posiflex as compatible types | **[Doc]**. Never printed on a real printer |
| Kitchen printer | **Not supported.** The kitchen uses the screen only | **[Code]** |
| Cash drawer kick | **Not supported.** The browser cannot send the ESC/POS pulse. Use a manual or key drawer | **[Code]** |
| Card terminal / UPI | Not connected to the POS. Staff record the method (Card or UPI) by hand | **[Code]** |
| Barcode scanner | Not used by the code | **[Code]** |

### 6.7 Network (on-premises)

| Item | Requirement | Status |
|---|---|---|
| Router | Two Wi-Fi networks: **staff** and **guest**. DHCP reservations. Ideally firewall rules between them (VLAN) | **[Doc]** |
| Server address | **Fixed** (DHCP reservation). Printed QR codes contain the server address, so a change breaks every printed code | **[Code]** (`Tables.tsx` uses `location.origin`) |
| Internet | Not needed for billing, the kitchen or QR ordering on the restaurant network | **[Code]** / **[Doc]** |
| Optional 4G backup router | Only for remote owner access and the website menu during broadband outages | **[Doc]** |

---

## 7. Local (on-premises) installation and deployment

Source: `DEPLOYMENT_GUIDE.md`, checked against the code. Steps the guide marks "not yet run on a Pi" are flagged **[Doc]**.

### 7.1 Target layout

```
Raspberry Pi 5 (arm64)  —  fixed LAN address, e.g. 192.168.10.10
├── PostgreSQL 16  (posdb, role pos_app, localhost only)
├── Node 22 LTS
│   └── pos-server (systemd)  :8080   API + WebSocket + web app + photos
├── /etc/pos-server.env       secrets (mode 600)
├── /var/lib/pos/assets       uploaded dish photos (persist, back up)
└── /mnt/usb/pos-backups      nightly dumps
Tills / kitchen / guests → http://<pi-address>:8080
```

### 7.2 Prepare the machine **[Doc]**

1. Install Raspberry Pi OS Bookworm 64-bit, booting from the NVMe SSD.
2. Set the time zone with `sudo timedatectl set-timezone Asia/Kolkata`. Fit the RTC battery.
3. Install the packages:
   ```bash
   sudo apt update
   sudo apt install -y postgresql postgresql-contrib git ufw
   ```
   Confirm that the installed PostgreSQL is **16**. Bookworm's default PostgreSQL may differ, so use the PostgreSQL project's apt repository if needed. **[Unverified]**
4. Install Node.js 22 from NodeSource and confirm `node -v` shows **v22.22.2 or newer** (see §6.4).
5. Create the service user: `sudo useradd -r -m -d /var/lib/pos pos`.
6. Give the Pi a fixed address with a DHCP reservation on the router.

### 7.3 Get the code

```bash
sudo git clone <repository-url> /opt/nlpos && sudo chown -R pos: /opt/nlpos
cd /opt/nlpos && git checkout <release-tag>      # always a tag, never a branch
```

### 7.4 Database **[Code: SQL]**

```bash
sudo -u postgres createdb posdb
sudo -u postgres psql -c "CREATE ROLE pos_app LOGIN PASSWORD '<openssl rand -base64 24>';"
cd /opt/nlpos/pos/aws/db/migrations
for f in 001_init 002_privileges 003_signout 004_bill_voids 006_kitchen_ticket_cancelled \
         007_qr_guest_session 008_fk_indexes 009_phone_search_index 010_stats_day_cache \
         011_qr_order_retry_key 012_revoke_schema_migrations; do
  sudo -u postgres psql -d posdb -v ON_ERROR_STOP=1 -f $f.sql || break
done
```

- **Include `012`.** The guide's loop stops at 011. The automated runners apply 012 (see §16).
- **Never wrap 008 or 009 in a transaction.** They build indexes with `CREATE INDEX CONCURRENTLY`.
- **Record each applied migration** in a `schema_migrations(name, applied_at)` table, as the guide shows. Later updates depend on it.

### 7.5 Configuration

Create `/etc/pos-server.env`, owned by root with mode 600. Start from `pos/aws/backend/.env.example`:

```ini
DATABASE_URL=postgres://pos_app:<url-encoded password>@127.0.0.1:5432/posdb
JWT_SECRET=<openssl rand -base64 48>
NODE_ENV=production
HOST=0.0.0.0
PORT=8080
STATIC_DIR=/opt/nlpos/pos/web/dist
ASSETS_DIR=/var/lib/pos/assets
DB_POOL_MAX=20
RESTAURANT_TZ=Asia/Kolkata
RESTAURANT_NAME=<restaurant name>
```

The full list of variables is in §10.

### 7.6 Build and run

```bash
cd /opt/nlpos/pos/aws/backend && npm ci && npx tsc -p .
cd /opt/nlpos/pos/web && cp .env.example .env && npm ci && npm run build
```

- **systemd unit.** Use the unit in `DEPLOYMENT_GUIDE.md` §6.2: runs as user `pos`, `Restart=always`, a hardened sandbox, `MemoryMax=2G`. Then run `sudo systemctl enable --now pos-server`.
- **Firewall.** `ufw` allows SSH and port 8080 from the LAN range only.
- **Native modules.** `sharp` is a native module and has **never been installed on arm64** in this project. If it fails to load, the server does not start. **[Unverified]**

### 7.7 First admin and setup **[Code]**

- **No accounts on a fresh database.** A fresh database has **no users**. No seed creates staff.
- **Create the first admin.** Use the documented procedure (`DEPLOYMENT_GUIDE.md` §7.1). It hashes the typed password with the server's own `generatePasswordHash` and inserts `users` and `user_credentials` rows in one transaction.
- **Development accounts must never exist on a real install.** Older documents mention accounts such as `admin/admin123`.

### 7.8 On-site acceptance tests (from `docs/audit/DEPLOYMENT_PLAN.md` §8) **[Doc]**

All of these tests are pending.

| # | Test | Pass when |
|---|---|---|
| H-1 | Install on the Pi | `/api/health` is up and a dish photo uploads (`sharp` works) |
| H-2 | Load on the Pi | 10 or more tills bill at once for 10 minutes without errors |
| H-3 | Receipt printing at each counter | Short and 15-line bills print on one slip with one cut. A mixed table prints two slips |
| H-4 | Printer offline | The bill is still saved and can be reprinted from Bill history |
| H-5 | Kitchen screen | The alarm is audible over service noise and the screen never sleeps |
| H-6 | Wi-Fi coverage | Every till, the kitchen and the furthest tables stay connected |
| H-7 | UPS | Runtime is measured, and NUT shuts the Pi down cleanly |
| H-8 | Clock | The time is still correct after a power cut with the internet unplugged |
| H-9 | Backup and restore | A full restore succeeds |
| H-10 | Internet outage | Billing continues with broadband unplugged |
| H-11 | QR on the chosen network design | A guest can order, and staff routes cannot be reached from the guest network |
| H-12 | Remote access | The owner's access requires a Cloudflare Access PIN |
| H-13 | Sign-in protection | The Pi sees each till's own address |
| P-1 | Payments | Card and UPI totals reconcile against the POS for one day |
| P-2 | GSTIN | Printed on receipts once issued |

### 7.9 Network security on-premises **[Code] / [Doc]**

- **Plain HTTP on the LAN.** Tills reach the Pi over plain HTTP, so passwords and tokens cross the LAN unencrypted. The mitigation is a separate staff Wi-Fi network, or TLS on the LAN with Caddy and an internal certificate authority.
- **Guest network.** Guests must be on a separate network. The plan offers two designs for QR ordering:
  - **N1:** guests use the internet, through a tunnel that exposes only the QR paths.
  - **N2:** guests reach one port on the Pi through a router firewall rule, and a Caddy path filter. This design is untested.
- **Remote owner access.** Use a separate Cloudflare Tunnel hostname behind **Cloudflare Access** (email one-time PIN). Never expose `/api/auth`, `/api/callable`, `/ws`, `/api/reports` or `/` on a public hostname without Access.

---

## 8. Online (cloud) hosting and deployment

Two cloud paths exist in the repository. **Neither has ever been deployed.**

### 8.1 Option A: single VPS (`deploy/`) **[Code]**, never run **[Doc]**

**What the kit sets up:**

| Need | How |
|---|---|
| Provisioning | `scripts/provision.sh`: SSH only from listed admin addresses, key-only SSH, fail2ban, automatic security updates, checksum-verified Node.js, unprivileged `nlpos` service user |
| Database | PostgreSQL 16 on localhost only. `pg-tune.sh` sizes it to the machine. Slow-query and lock logging |
| HTTPS | Caddy with automatic Let's Encrypt certificates and HSTS. The app listens on `127.0.0.1:8080` only |
| Migrations | `migrate.sh` applies only unrecorded migrations (skips 005). `verify-schema.sh` checks the result |
| Releases | `release.sh <tag>`: build, back up if migrations are pending, migrate, switch, and **roll back automatically** if not healthy within 90 s. `rollback.sh` rolls back by hand |
| Backups | pgBackRest (AES-256; weekly full, daily differential, continuous WAL; point-in-time restore about 4–5 weeks back) and restic (photos) to an S3-compatible bucket at a **different provider** |
| Monitoring | `monitor.sh` every minute: app, PostgreSQL, HTTPS, disk, memory, WAL, backup age, CPU steal. Alerts go to a webhook, plus an external heartbeat |
| Disaster recovery | `dr-drill.sh` (monthly restore test), `restore-pitr.sh`, and a rebuild on a new server in under 2 hours with up to about 5 minutes of data lost |

**Deployment steps (`deploy/RUNBOOK.md` §1):**

1. **Buy the server and storage.** Ubuntu 24.04, 4–8 vCPU, 8–16 GB RAM, 100–200 GB SSD, India region. Also create a backup bucket at another provider. Point DNS at the server.
2. **Copy the code to the server.** `git archive` a release tag, then `scp` it to the server.
3. **Fill in the settings.** Copy `deploy.conf.example` to `/etc/nlpos/deploy.conf` (mode 600) and fill it in. **Write the recovery kit** to a password manager and to an offline copy before going further.
4. **Run provisioning.** `bash deploy/scripts/provision.sh <tag>`. The first run creates a deploy key. Add it to GitHub as read-only and run the script again.
5. **Create the first admin and load the menu.** Follow `DEPLOYMENT_GUIDE.md` §7.1 and §3.3.
6. **Verify the install.** Run the `pos/tools/verify` scripts against staging, then `verify-schema.sh` and `monitor.sh`.
7. **Configure monitoring.** Set up the heartbeat service, an external HTTPS check of `/api/health`, and the alert webhook.

**Operational limits of this option:**

- **One server.** There is no standby server. Recovery from a lost VPS is a rebuild from backups.
- **Internet dependency.** **The tills need the internet.** If the restaurant's line fails, billing stops. The runbook's mitigation is a 4G fail-over router, with paper bills as the last resort.

### 8.2 Option B: AWS (`infra/`, `Dockerfile`, `.github/workflows/deploy.yml`) **[Code]**, never deployed **[Doc]**

**CDK stacks (`infra/bin/app.ts`):**

| Stack | Contents |
|---|---|
| PosNetwork | VPC (2 AZs), subnets, 1 NAT gateway, flow logs, security groups |
| PosData | RDS PostgreSQL 16 (encrypted, deletion protection), Secrets Manager, EFS for photos, AWS Backup, S3 bucket for dumps, KMS |
| PosCi | ECR repository, image-tag parameter, GitHub OIDC deploy role (scoped to a GitHub environment) |
| PosApp | ECS cluster and Fargate service, ALB that accepts traffic from CloudFront only, migration task definition |
| PosEdgeGlobal (us-east-1) | WAF (IP reputation, common rules, known bad inputs, rate rules for all traffic, login and QR orders), CloudFront certificate |
| PosEdge | CloudFront distribution, Route 53 DNS |
| PosMonitoring | CloudWatch alarms → SNS (email), dashboard, CloudTrail |

**Deployment outline:**

1. **Prerequisites.** An AWS account, a domain with a Route 53 hosted zone, and a GitHub repository with `staging` and `prod` environments. **A domain is mandatory:** the production configuration refuses to synthesize without one, so that CloudFront never reaches the ALB over plain HTTP.
2. **Deploy the infrastructure.**
   ```bash
   cd infra && npm ci
   npx cdk deploy --all -c env=staging -c account=<id> -c githubRepo=<owner/repo> \
     -c alarmEmail=<email> -c domainName=<pos.domain> -c hostedZoneId=<Z…> -c hostedZoneName=<domain>
   ```
   Use `-c bootstrap=true` on the first deploy, so the service starts at 0 tasks.
3. **Push the image.** Build and push it through GitHub Actions `deploy.yml`, which uses OIDC and needs no long-lived AWS keys.
4. **Run the migration task.** Run the ECS task with command `migrate`. It:
   - creates `pos_app` (SCRAM password from Secrets Manager);
   - applies the migrations;
   - checks 21 tables and the privileges;
   - optionally seeds the menu and creates the first admin from the bootstrap secret.
5. **Start the service.** Scale the service to its desired count. `REALTIME_FANOUT=pg` is set, so alerts reach all tasks.

Full procedure: `docs/aws-migration/AWS_DEPLOYMENT_GUIDE.md`. **Blocker recorded in the project tracker (MIG-09):** no AWS credentials, so `cdk deploy` has never been run. **[Doc]**

### 8.3 Local production-like test (any PC with Docker) **[Code]**

`bash deploy/aws/local/up.sh` starts:

- PostgreSQL 16;
- the migration job;
- **two** app replicas from the production image (`compose.aws-local.yml`).

`node deploy/aws/local/smoke.mjs` then runs 21 smoke checks. The CI `image` job runs the same steps.

---

## 9. New restaurant installation and configuration

### 9.1 What is hard-coded (requires code changes and a rebuild) **[Code]**

| Item | Location | Change needed |
|---|---|---|
| Name on every **printed receipt** | `pos/web/src/components/Receipt.tsx:60` ("NEXT LEVEL FAMILY RESTAURANT") | Edit and rebuild the web app |
| App header and sign-in screen | `pos/web/src/app/Shell.tsx:55`, `pos/web/src/screens/Login.tsx:66,85` | Edit and rebuild |
| Printed table QR cards | `pos/web/src/screens/Tables.tsx:180` | Edit and rebuild |
| Browser title and description | `pos/web/index.html:18-19` | Edit and rebuild |
| Logo and favicon | `pos/web/public/brand/logo-badge.png`, `logo.jpeg`, `public/favicon.svg` | Replace the files and rebuild |
| Guest menu fallback name | `pos/web/src/screens/GuestMenu.tsx:159` (used only if the server sends no name) | Optional |
| **Food tax rate = 0%** | `pos/aws/backend/src/handlers/callable/billing.ts:112` | A restaurant that must charge tax on food needs a code change. **Confirm the tax treatment with the restaurant's tax adviser** |
| Currency ₹ and `en-IN` formatting | `pos/web/src/lib/format.ts` | Fixed to India |
| Website payment currency (INR) | `lib/razorpay.ts`, `paymentWebhook.ts` | Fixed |
| Bill prefixes FOOD/ALC/CAFE/QR/WEB | `001_init.sql` seed, `lib/config.ts` | Fixed |
| Bundled menu and photos | `pos/aws/db/data/menu-card.json` (26 categories, 202 dishes), `cafe-card.json` (55 items), `pos/aws/hosting/assets/menu/` | **Do not run the seed scripts** for a different restaurant. Enter its menu in the app, or replace the JSON data first |

**Multi-restaurant support.** The system is **single-tenant**: one database and one server per restaurant. The code has no support for several branches sharing one installation. **[Code]**

### 9.2 What is configurable without code changes

| Setting | How |
|---|---|
| Restaurant name on the guest QR menu | `RESTAURANT_NAME` (server environment) |
| Business time zone (bill dates, "today", reports) | `RESTAURANT_TZ` (default `Asia/Kolkata`) |
| GSTIN on receipts | `VITE_RESTAURANT_GSTIN` in `pos/web/.env`. **Build time:** the web app must be rebuilt. If blank, the receipt leaves the line out |
| Staff accounts and roles | Staff screen (admin) |
| Tables and QR codes | Tables & QR screen (admin, manager) |
| Menu, categories, prices, bar tax rates, stock, photos | Menu screen (admin, manager) |
| Rate limits, timeouts | Environment variables (§10) |

### 9.3 New restaurant checklist

1. **Branding.** Apply the code changes in §9.1. Set `RESTAURANT_NAME` and `VITE_RESTAURANT_GSTIN`. Build and tag a release for this restaurant.
2. **Hardware and network.** Install and connect the equipment listed in §6.
3. **Server.**
   - Install it as in §7 (on-premises) or §8 (cloud).
   - Generate a **new** `JWT_SECRET` and a **new** `pos_app` password. Never reuse another restaurant's secrets.
4. **First admin.** Create one as in §7.7. Then create one account per person. Shared logins defeat the audit log.
5. **Menu.**
   - Create the categories, then the food, bar and cafe items with prices.
   - For bar items, set the bottle sizes and tax rates.
   - Set stock counts where stock is tracked.
   - Upload dish photos (JPEG, PNG or WEBP, up to 12 MB; they are converted to WEBP).
6. **Tables and QR codes.**
   - Create the tables.
   - **Print the QR codes from a browser opened at the address guests will use.** The code contains that address.
   - Regenerate a table's token if its card is lost.
7. **Printers.**
   - Install the driver on each till and set the paper to "80 mm receipt / roll".
   - In Chrome, set margins to None, turn headers and footers off, and set scale to 100.
   - Optionally launch Chrome with `--kiosk-printing` to skip the print dialog.
   - Test with a print to PDF first (`pos/PRINTING.md`).
8. **Kitchen screen.**
   - Sign in as a `kitchen` user.
   - **Tap once** to enable sound. Browsers block audio until the user interacts with the page.
   - Turn screen sleep off.
9. **Backups.** Configure them and prove one restore before the first real service (§12).
10. **Rehearsal.**
    - Run a mock service on a **separate rehearsal database**. Bills cannot be deleted, so test data must not go into the live database.
    - Walk through the floor checks in `DEPLOYMENT_GUIDE.md` §8:
      - a food bill (no tax);
      - a bar bill (with tax);
      - a mixed table (two bills);
      - QR order → reception alarm → kitchen alarm → "Ready" on the guest's phone;
      - the kitchen screen shows no prices;
      - a cancelled bill drops out of the dashboard total.
11. **Go live.** Switch to the production database. Keep a numbered paper bill pad on standby.

---

## 10. Environment variables and third-party integrations

### 10.1 Server environment variables

Read by `pos/aws/backend/src` and `deploy/aws/ops`, with defaults taken from the code. **[Code]**

**Required**

| Variable | Description |
|---|---|
| `DATABASE_URL` | PostgreSQL URL as `pos_app`. The server **refuses to start** if it connects as a superuser or a `BYPASSRLS` role. On AWS it is built from `DB_HOST`/`DB_PORT`/`DB_NAME` and the `POS_APP_SECRET` secret by the entrypoint |
| `JWT_SECRET` | 32 characters or more. Signs staff and guest sessions. The server refuses to start without it. Changing it signs everyone out |

**Recommended**

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | — | Set to `production`. Turns on the production safety checks |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Use `127.0.0.1` behind a local reverse proxy |
| `STATIC_DIR` | unset (API only) | The built web app (`pos/web/dist`) |
| `ASSETS_DIR` | the bundled assets folder | Dish photos and uploads. Must persist and be backed up |
| `DB_POOL_MAX` | **5** | **Set to 20.** The default is too small for a whole floor of tills |
| `RESTAURANT_TZ` | `Asia/Kolkata` | Business day and reporting time zone |
| `RESTAURANT_NAME` | `Next Level Family Restaurant` | Shown on the guest QR menu |
| `TRUST_PROXY` | loopback | Which proxy may set the client address. `true` is deliberately ignored. On AWS: the VPC CIDR |
| `TRUST_PROXY_HOPS` | `1` | `2` behind CloudFront → ALB. Must be 1–5 |

**Optional limits and timeouts**

| Variable | Default |
|---|---|
| `RATE_LOGIN_PER_MIN` (per IP) | 300 |
| `RATE_LOGIN_USER_PER_MIN` (per username and IP) | 20 |
| `RATE_QR_ORDER_PER_MIN` (per IP) | 300 |
| `RATE_QR_ORDER_TABLE_PER_MIN` (per table) | 10 |
| `RATE_QR_READ_PER_MIN` (per IP) | 6000 |
| `RATE_QR_READ_KEY_PER_MIN` (per guest session or table) | 120 |
| `RATE_WEBSITE_PER_MIN` (per IP) | 600 |
| `EXPORT_MAX_CONCURRENT` | 2 |
| `EXPORT_MAX_ROWS` (AWS Lambda export handler only) | 20000 |
| `WS_REVALIDATE_MS` | 15000 |
| `DB_CONNECT_TIMEOUT_MS` / `DB_STATEMENT_TIMEOUT_MS` / `DB_QUERY_TIMEOUT_MS` | 5000 / 15000 / 20000 |
| `PASSWORD_HASH_METHOD` | scrypt (Werkzeug-compatible) |

**Hosted database TLS**

| Variable | Description |
|---|---|
| `DB_CA_BUNDLE` / `DB_CA_PEM` | CA certificate for `sslmode=verify-full`. The Docker image includes the Amazon RDS CA bundle |
| `DB_SSL` | `true` or `false`. Overrides the URL's `sslmode` |
| `DB_TLS_INSECURE` | **Never set this in production** |
| `PGSSLMODE`, `PGSSLROOTCERT` | Used by the operations tools |

**Multi-instance (AWS)**

| Variable | Description |
|---|---|
| `REALTIME_FANOUT` | `pg` sends alerts across tasks through `LISTEN/NOTIFY`. Leave unset for a single server |
| `REALTIME_PG_CHANNEL` | The notify channel name |
| `PUBLIC_ASSET_BASE_URL` | Absolute base URL for photo links sent to the website |

**Website ordering (keep switched off)**

| Variable | Description |
|---|---|
| `WEBSITE_ORDERS_ENABLED` | `true` opens `/api/website/*` orders and the webhook. Otherwise they return 503 |
| `WEBSITE_API_KEYS` | Comma-separated keys, each 24 characters or more in production. Also required for `GET /api/website/menu` |
| `PAYMENT_PROVIDER` | `razorpay` or `mock` |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Required when the provider is `razorpay` |

**Migration and bootstrap (AWS migration task)**

| Variable | Description |
|---|---|
| `DATABASE_ADMIN_URL`, `DB_ADMIN_USER`, `DB_ADMIN_PASSWORD` | Administrator connection for migrations |
| `POS_APP_SECRET`, `POS_APP_PASSWORD` | Password for the `pos_app` role |
| `SEED_MENU`, `SEED_ASSETS`, `ASSETS_SEED_DIR` | Seed the bundled menu and photos. **Do not use for another restaurant** |
| `BOOTSTRAP_ADMIN_SECRET`, `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN_USERNAME` | Create the first admin once. The password must be at least 12 characters |
| `MIGRATIONS_DIR`, `SKIP_CREATE_DATABASE`, `DB_WAIT_ATTEMPTS`, `POS_ROOT` | Tooling settings |

**Test-only (must never be set on a real install):** `ALLOW_MOCK_PAYMENTS`, `ALLOW_DB_SUPERUSER`, `FUNCTIONS_EMULATOR`.

**Legacy, not used by this server:** `DB_SECRET_ARN`, `DB_PROXY_ENDPOINT`, `AWS_REGION`, `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, `WS_API_ENDPOINT`. They belong to the old Lambda/Cognito design. `RESTAURANT_GSTIN` (server) is defined in `lib/config.ts` with a sample default but **is not used**. Receipts use `VITE_RESTAURANT_GSTIN`.

### 10.2 Web build variables

| Variable | Description |
|---|---|
| `VITE_RESTAURANT_GSTIN` | GSTIN printed on receipts. Read **at build time**. If blank, the line is left out |

### 10.3 VPS deployment settings (`deploy/deploy.conf`)

| Group | Settings |
|---|---|
| Identity | `DEPLOY_ENV`, `DOMAIN`, `ACME_EMAIL`, `ACME_CA` |
| Releases | `REPO_URL`, `NODE_VERSION` (22.23.5), `KEEP_RELEASES` |
| Access | `ADMIN_SSH_CIDRS`, `SSH_PORT` |
| PostgreSQL | `PG_*` sizing, `PG_MAX_CONNECTIONS` (60), `DB_POOL_MAX` |
| Backups | S3 endpoint, region, bucket and keys. `PGBACKREST_CIPHER_PASS`, `RESTIC_PASSWORD` (24 characters or more, different from each other). Retention |
| Monitoring | `HEARTBEAT_URL`, `ALERT_WEBHOOK_URL`, `DISK_ALERT_PERCENT`, `BACKUP_MAX_AGE_HOURS`, `HEALTH_GRACE_SECONDS` |

### 10.4 Third-party integrations

| Integration | Purpose | Status |
|---|---|---|
| **Razorpay** | 50% advance payment for website pre-orders: order creation (REST) and a signed webhook | **In the code, switched off.** Never tested with live keys. The project requires a live test and a security re-audit before enabling it **[Code] / [Doc]** |
| **Public website** (separate repository) | Reads `/api/website/menu`. Would post orders to `/api/website/*` with `X-API-Key` | The website's source is **not in this repository**. Cannot be verified **[Unverified]** |
| **Cloudflare Tunnel and Access** | Optional remote owner access and public menu paths (on-premises) | Documented only **[Doc]** |
| **Let's Encrypt** (through Caddy) | HTTPS on a VPS | Scripted, never run **[Doc]** |
| **S3-compatible object storage** | Encrypted off-site backups (VPS) | Scripted, never run **[Doc]** |
| **Heartbeat / uptime service, chat webhook** | Monitoring alerts (VPS) | No provider is chosen in the repository **[Unverified]** |
| **AWS** (ECS, RDS, CloudFront, WAF, Secrets Manager, EFS, Backup, CloudWatch, SNS, CloudTrail, ECR) | Cloud option B | Code only. Never deployed **[Doc]** |
| **GitHub Actions** | CI and the AWS deploy (OIDC) | Workflows exist. The project tracker records that they had not run on GitHub **[Doc]** |
| **Wikimedia Commons photos** | Bundled dish photos (CC BY / CC BY-SA), credited at `/credits` | **[Code]** |
| Card terminals, UPI, accounting/GST software, SMS/email | — | **None integrated** **[Code]** |

---

## 11. Security

### 11.1 Controls in the code **[Code]**

| Area | Control |
|---|---|
| Passwords | Werkzeug-compatible **scrypt** hashes (default `scrypt:32768:8:1`). PBKDF2 hashes from the old system are still accepted and re-hashed on sign-in. **Minimum length 8.** Stored in a separate `user_credentials` table |
| Sessions | HS256 JWT holding the user id only, 12-hour expiry. Tokens without `exp`/`iat` are rejected. The **role is re-read from the database on every request**. Sign-out, password change and deactivation set `tokens_valid_from`, which revokes all earlier tokens. WebSockets are re-checked every 15 s |
| Sign-in brute force | Three counters over 15 minutes, stored in the database and race-free (`lib/loginGuard.ts`): **6** failures per person and address → 5-minute lock; **20** per account → 15-minute lock; **30** per address → 15-minute lock. Same message for every lock (no account enumeration). Plus HTTP rate limits |
| Authorization | Checked on the server in every handler (§3.3). The kitchen never receives prices. The owner is view-only. Only the server decides WebSocket channels |
| Data integrity | `pos_app` cannot UPDATE or DELETE bills, voids, the audit log or payment markers. The server refuses superuser connections. Bills are retry-safe through a unique `client_ref` |
| Input validation | Prices are always recalculated on the server. Payment methods are limited to Cash/Card/UPI. Discount ≤ subtotal. Line and quantity caps. QR orders are capped at 40 lines × 50. Image uploads are checked by **file signature** and re-encoded to WEBP |
| HTTP hardening | CSP (`default-src 'self'`, `script-src 'self'`, `frame-ancestors 'none'`, …), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, COOP, Permissions-Policy, HSTS over HTTPS, `no-store` on `/api/*` |
| Rate limits | Per IP and per user/table/guest session, matched on the **decoded** path (an encoded URL cannot get around them) |
| Error handling | 5xx responses carry a fixed message. Details go to the log only |
| Logging | WebSocket `token=` values are removed from request logs |
| Proxy trust | Only listed proxies may set the client address. `TRUST_PROXY=true` is refused |
| WebSocket | Inbound frames capped at 4 KiB. Unauthenticated sockets are closed (code 4401) |
| Startup checks | The server refuses to start with a missing or short `JWT_SECRET`, missing Razorpay keys while website ordering is on, mock payments in production, short website API keys, an invalid proxy setting, or an unencrypted remote database in production |
| Webhook | HMAC-SHA256 over the raw body. INR only. Exact amount required. Idempotent with write-once markers |
| Container | Non-root user, read-only application code, no npm/yarn at runtime, checksum-pinned RDS CA bundle. ECS runs it with a read-only root filesystem |
| Secrets in git | `.gitignore` and `.dockerignore` exclude `.env*`, keys and dumps. The local compose secrets in `deploy/aws/local/` are **not** tracked (checked with `git ls-files`) |

### 11.2 Known security gaps and residual risks

1. **Plain HTTP on the restaurant LAN** (on-premises). Credentials and tokens are sent unencrypted. Mitigate with network separation or LAN TLS. **[Doc]**
2. **The WebSocket token travels in the URL** (a browser limitation). It is removed from server logs, but could appear in proxy logs that are not controlled by this code. **[Code]**
3. **Public QR ordering.** Anyone with a photo of a table's QR code can place orders. Reception must accept an order before the kitchen sees it, and per-table rate limits apply. **[Code]**
4. **Rate-limit counters live in memory** (per process). On AWS with several tasks, the per-task HTTP limits multiply, while WAF rules and the database-backed sign-in lockout stay global. **[Code]**
5. **Unfinished security reviews.** The tracker lists SEC-04 (AWS infrastructure review) and SEC-05 (image scan) as "REVIEW REQUIRED", not approved. **[Doc]**
6. **No two-factor authentication** for staff. **[Code]**

### 11.3 Recommended security actions before go-live

- **Accounts.** Remove all development accounts. One account per person. Remove leavers immediately (deactivation takes effect on their next request).
- **Secrets.** Generate fresh secrets per install and keep them out of git.
- **Network.** Separate staff and guest Wi-Fi. Never publish staff routes without Cloudflare Access.
- **Scans.** Run `npm audit` and `semgrep scan --config auto` before each release. The project's CI does not run them.

---

## 12. Backups and recovery

| Deployment | Backup method | Recovery | Status |
|---|---|---|---|
| **On-premises** | `pg_dump -Fc` nightly at 03:30, checked with `pg_restore --list` before it is kept, plus a tar of photos, to a USB drive (kept 30 days). Plan: hourly dumps during service, and an encrypted off-site copy with `rclone crypt` | `pg_restore` into a fresh `posdb` (`DEPLOYMENT_GUIDE.md` §9). Monthly restore drill (`DEPLOYMENT_PLAN.md` §6.2) | Dump and restore verified on a laptop. Cron, off-site copy and alerting **never run on a Pi** **[Doc]** |
| **VPS** | pgBackRest: weekly full, daily differential, continuous WAL (at most about 5 minutes behind), AES-256, to S3-compatible storage at another provider. restic for photos (30 daily, 12 monthly). Weekly verification | `restore-pitr.sh` to any moment in about 4–5 weeks. `dr-drill.sh` monthly. Full rebuild under 2 hours | Scripted, **never run** **[Doc]** |
| **AWS** | RDS automated backups with point-in-time restore (7/14 days), AWS Backup for RDS and EFS (14/35 days), `db-dump.sh` / `db-restore.sh` / `db-verify.mjs` | RDS point-in-time restore, AWS Backup restore | Dump and restore tested between two local containers. **AWS never deployed** **[Doc]** |

**Rules that apply to every option:**

- **Keep a copy off the machine.** A backup on the same machine or disk is not a backup.
- **Keep the encryption passwords off the server.** Store them in the "recovery kit" (password manager plus an offline copy), or the backups cannot be restored.
- **Test restores.** A backup that has never been restored does not count. Do the first full restore before go-live, then monthly.
- **Back up photos as well.** `ASSETS_DIR` holds uploaded dish photos that are not in the database.
- **Bills cannot be deleted.** Rehearsals must use a separate database.
- **Outages.**
  - If the server fails during service, switch to a numbered **paper bill pad**.
  - Restore or move the SSD to the spare Pi.
  - Afterwards, enter the paper bills as new bills. Bills are never edited.

---

## 13. Maintenance and updates

### 13.1 Releasing a new version

| Deployment | Procedure |
|---|---|
| On-premises | 1. Back up first. 2. `git checkout <new-tag>`. 3. Rebuild the backend and the web app. 4. Apply **only new** migrations and record them. 5. `systemctl restart pos-server` (required: the web app's file list is read at startup). 6. Check `/api/health` |
| VPS | `bash /opt/nlpos/current/deploy/scripts/release.sh <tag>` does all of this and rolls back automatically. `rollback.sh` rolls back by hand |
| AWS | GitHub Actions `deploy.yml` builds and pushes the image, runs the migration task, then deploys the ECS service |

- **Timing.** Release outside service hours, and on staging first.
- **Old tabs.** A till still running the old version gets a clean 404 for old files. A page reload fixes it.

### 13.2 Routine tasks

| Frequency | Task |
|---|---|
| Daily | Check that the backup completed (alerting on the VPS; manual on-premises unless alerting is added) |
| Weekly | Review the audit log for cancelled bills. Check disk space |
| Monthly | Restore drill. Apply OS security updates (automatic on the VPS). Reconcile card/UPI totals |
| Quarterly | Recovery-kit drill (VPS). Rotate the passwords of anyone who has left |
| Each release | Run tests, type check and lint (`npm test`, `npx tsc --noEmit`, `npm run lint` in each package). `npm audit` |
| When AWS publishes a new RDS CA bundle | Update `RDS_CA_SHA256` in the Dockerfile |

### 13.3 Logs

| Deployment | Logs |
|---|---|
| On-premises | `journalctl -u pos-server`. Cap journald with `SystemMaxUse=500M` |
| VPS | `journalctl -u nlpos-server`; Caddy access log `/var/log/caddy/access.log` (50 MiB × 10); monitor state `/var/lib/nlpos/monitor/`; drills `/var/log/nlpos/dr-drills.log` |
| AWS | CloudWatch log groups `/pos/<env>/app` and `/pos/<env>/migrate` (30 days), WAF logs, CloudTrail |

---

## 14. Troubleshooting

| Symptom | Likely cause | Check or fix |
|---|---|---|
| Server exits immediately | Configuration refused at startup | `journalctl -u pos-server -n 50` and look for `config:` lines. Usual causes: `JWT_SECRET` missing or short, Razorpay keys missing while website ordering is on, a bad `TRUST_PROXY` |
| Exits with "connects as a superuser" | `DATABASE_URL` uses `postgres` | Connect as `pos_app` |
| Server will not start after install on a Pi | `sharp` native module failed on arm64 | Reinstall dependencies (`npm ci`) on the Pi itself. Check the Node version |
| `/api/health` returns 503, `db: down` | PostgreSQL is down or unreachable | `systemctl status postgresql`; check `DATABASE_URL`; check whether the disk is full |
| First start is slow | Seen once in testing (15 s or more); cause not found | Allow 30–60 s of grace in health checks |
| Every login fails with "Too many failed attempts" | Sign-in lockout | Wait 5–15 minutes. On a cloud server, check `TRUST_PROXY`/`TRUST_PROXY_HOPS`: if every till shows the same address, the address lockout is shared |
| HTTP 429 on QR orders | More than 10 orders a minute from one table | Expected protection. Adjust `RATE_QR_ORDER_TABLE_PER_MIN` if needed |
| Printed QR codes stopped working | The server's address changed, or the token was regenerated | Fix the server's address (DHCP reservation) and reprint from the Tables screen |
| No alarm sound | The browser blocks audio until the user taps the page | Tap the screen once after each reload. Check the device volume |
| A dish photo uploads but shows as broken | Photo folder not writable or not persistent | Check that `ASSETS_DIR` exists and that `ReadWritePaths` covers it |
| Blank till or a MIME error after an update | Old app version still open | Reload the page |
| Receipt prints on A4, or text is cut off on the right | Wrong driver paper size, or a browser older than Chrome/Edge 131 | Set the paper to 80 mm roll, margins None, scale 100 (`pos/PRINTING.md`) |
| A bill was saved but did not print | Printer offline | Reprint from Bill history (marked DUPLICATE). There is no automatic reprint queue |
| Cash drawer does not open | Not supported | Open it manually or with the key |
| Website orders return 503 "feature-disabled" | Website ordering is off (phase 1) | Expected |
| Migration 008/009 interrupted | An index was left `INVALID` | `DROP INDEX CONCURRENTLY <name>;` then re-run (`deploy/RUNBOOK.md` §2) |
| Wrong date on bills after a power cut | No RTC battery and no internet | Fit the Pi 5 RTC battery. Check with `timedatectl` |
| Dashboard totals look wrong | Stats cache | An admin can run `dashboard.rebuildStats` |

**Diagnostic tools in the repository:**

- `pos/tools/verify/`: workflow, security, cancel and reconnect checks against a test server;
- `deploy/scripts/verify-schema.sh`: checks the database schema;
- `deploy/scripts/monitor.sh`: runs the monitoring checks by hand;
- `pos/tools/verify/db-integrity.cjs`: checks bill numbering and totals.

---

## 15. Recommended deployment architecture and estimated costs

### 15.1 Recommendation

**For a single restaurant: on-premises, local-first.** This matches management's recorded decision.

| Why | Detail |
|---|---|
| Works offline | Billing, the kitchen display, alarms, QR ordering on the local network and printing all work with no internet |
| Lowest running cost | Electricity and optional off-site storage only |
| Fits the load | One restaurant is far below the measured capacity |
| Trade-offs | No managed failover. The owner's remote view and off-site backups need internet. Someone on site must look after the hardware |

**Recommended topology:**

```
UPS ─┬─ Router (staff Wi-Fi + guest Wi-Fi, firewall between them) ─ switch
     ├─ Raspberry Pi 5 8GB + NVMe + RTC   (POS + PostgreSQL)  ── USB backup drive
     └─ main counter printer
Staff Wi-Fi: Food till, Bar till, Cafe till (each with an 80 mm USB printer), kitchen screen, manager phone
Guest Wi-Fi: guests' phones → QR menu only
Optional: Cloudflare Tunnel + Access for the owner's remote dashboard; encrypted nightly off-site backup
```

**When to choose the cloud instead:**

- **Single VPS.** Suits a restaurant with **reliable internet plus 4G fail-over**, no one on site to look after hardware, and remote access as a daily need.
- **AWS.** Justified only where high availability (Multi-AZ database, several app instances, WAF) is worth about ₹40,000 or more a month. This is not the case for one restaurant on cost alone.

### 15.2 Estimated costs

All figures are **taken from the project's own estimates**. They were not checked against live prices and **must be confirmed with suppliers**. **[Doc] / [Unverified]**

**A. On-premises (from `docs/audit/DEPLOYMENT_PLAN.md`, November 2026, Indian retail)**

| Item | Qty | Estimate (₹) |
|---|---|---|
| Raspberry Pi 5, 8 GB | 1 | ≈ 7,800 |
| Official 27 W power supply | 1 | ≈ 1,000–1,500 |
| NVMe HAT + 256 GB SSD | 1 | ≈ 3,500–5,000 |
| Case with active cooler | 1 | ≈ 800–1,500 |
| RTC battery | 1 | ≈ 300–600 |
| 32 GB microSD (recovery) | 1 | ≈ 500 |
| USB backup drive, 128 GB or more | 1 | ≈ 1,500–2,500 |
| Line-interactive UPS, 600 VA with USB | 1 | ≈ 2,100–3,300 |
| 80 mm thermal printer (auto-cutter, USB/LAN) | 3 | ≈ 4,000–7,500 each |
| Kitchen display (if no existing device) | 1 | ≈ 12,000+ |
| Spare Raspberry Pi 5 (standby) | 1 | ≈ 7,800 |
| Router with two Wi-Fi networks / VLAN | 1 | Not priced in the repository |
| Optional 4G fail-over router | 1 | ≈ 2,900–5,500 |
| **One-time total** (the plan's own figure) | | **≈ ₹21,000–30,000** without the spare Pi or printers; **≈ ₹45,000–55,000** with 3 printers and a spare Pi |
| **Monthly** | | **≈ ₹150–350** (electricity about ₹50–100 at about 10 W, plus optional off-site storage) |

**Till devices are not costed anywhere in the repository.** The project assumed the restaurant already had them. Three Windows tills (laptops, mini PCs with touch monitors, or Windows touch POS terminals) must be quoted separately. **[Unverified]**

**B. Single cloud VPS (from `deploy/README.md`)**

| Item | Estimate |
|---|---|
| VPS, 4 vCPU / 8 GB / 100 GB or more, India region | Budget target **₹2,500 a month including GST**, covering the VPS and off-site storage. A staging candidate (CloudOnFire Elite, 8 vCPU / 16 GB / 150 GB NVMe) is named but its price is **not verified** |
| Off-site S3-compatible storage (under 100 GB) | "A small fraction of the budget" (no figure given) |
| Domain name | Not priced |
| Restaurant-side hardware | Same as A, minus the Pi, SSD, RTC and spare Pi. **Plus** a 4G fail-over router, which is effectively required |

**C. AWS (from `docs/aws-migration/AWS_COST_ESTIMATE.md`, list prices not checked live, excluding GST)**

| Environment | USD a month | About ₹ a month (at ₹85/USD) |
|---|---|---|
| Production (2 Fargate tasks, RDS `db.m7g.large` Multi-AZ, NAT, ALB, CloudFront, WAF, monitoring, backups) | **≈ 475–520** | ≈ 40,000–44,000 |
| Staging | **≈ 190–215** | ≈ 16,000–18,000 |
| Biggest savings | RDS is about 55% of production. A 1-year reserved instance or `db.t4g.large` could cut it by a third to a half. Stop staging between test sessions (saves about $70) | |

**Excluded from every option:**

- Swan Digital Solutions' setup and support fees.
- Razorpay fees (not used in phase 1).
- Card and UPI terminal rental.
- Internet service.
- Staff training.

---

## 16. Items that could not be verified, and discrepancies found

### 16.1 Could not be verified from the repository

| # | Item | Why |
|---|---|---|
| U-1 | Runs correctly on a Raspberry Pi 5 (arm64), including the `sharp` native module | Never installed on a Pi |
| U-2 | Performance on the restaurant's hardware or on any cloud server | All load tests ran on one Windows laptop |
| U-3 | Receipt printing on a real 80 mm printer; Chrome `--kiosk-printing` behaviour | Only rendered to PDF |
| U-4 | Android tablets as billing tills | Printer print services untested |
| U-5 | UPS runtime, NUT clean shutdown, RTC timekeeping | Hardware tests H-7 and H-8 pending |
| U-6 | VPS provisioning, backups, monitoring and point-in-time restore | Scripts are syntax-checked only and have never run |
| U-7 | AWS deployment | No AWS credentials. `cdk deploy` never run (tracker MIG-09) |
| U-8 | GitHub Actions CI/CD | Recorded as never run on GitHub |
| U-9 | Razorpay live payments and the public website integration | Disabled; website source not in this repository |
| U-10 | All prices and costs | Project estimates from November–December 2026, not live quotes |
| U-11 | Test pass counts (375/375 backend, 62/62 end-to-end, 21/21 smoke) | Taken from the QA report. The auditor did not re-run the suites |
| U-12 | Till CPU, RAM and screen specifications | Not specified anywhere in the repository |
| U-13 | Correct food tax treatment for the restaurant | A legal and tax question. The code fixes food tax at 0% |

### 16.2 Discrepancies between documents and code

| # | Discrepancy | Which is correct |
|---|---|---|
| D-1 | `DEPLOYMENT_GUIDE.md` §3.2 applies and records migrations up to **011**, leaving out **012**. `DEPLOYMENT_PLAN.md` §3 lists only 001–004 and 006–010 | Code: `migrate.sh` and `migrate.mjs` apply **001–004 and 006–012**. Follow §7.4 of this report |
| D-2 | `DEPLOYMENT_GUIDE.md` says Node "22.12 or newer" | The web app's `engines` field requires **22.22.2+** (or 24.15+). The VPS kit pins 22.23.5 |
| D-3 | `pos/web/src/lib/features.ts` comments say the server "keeps serving `/api/website/*` either way" | `server/index.ts` returns **503** for website orders and the webhook unless `WEBSITE_ORDERS_ENABLED=true`. Only `/api/website/menu` stays open, and it needs an API key |
| D-4 | `README.md` says "nothing runs on AWS" | Accurate (not deployed), but the repository now contains a complete AWS CDK deployment that the README does not mention |
| D-5 | `deploy/aws/ops/migrate.mjs` header says "all 10 migrations recorded" The check in the code (line 135) correctly expects **11** (001–004, 006–012). Only the header comment is out of date |
| D-6 | Server `RESTAURANT_GSTIN` with a sample default `22AAAAA0000A1Z5` | Not used. Receipts use `VITE_RESTAURANT_GSTIN` (blank by default). Harmless, but misleading |
| D-7 | `stats_daily`, `app_config` and `ws_connections` tables exist | Not used by the self-hosted server (legacy from earlier designs) |
| D-8 | Older documents in `docs/archive/` describe Supabase, Lambda, Firebase and Flask designs | Historical only. They do not describe the current system |

---

*End of report. Source of truth: the code at commit `93606fc`. Where this report and older documents disagree, this report follows the code and lists the difference in §16.*
