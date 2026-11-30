# Project architecture — Next Level Family Restaurant POS

_Audit of 21 Nov 2026, branch `audit/pos-stability-and-deployment` (from
`origin/main` at `5e33036`), revised after the management decisions of the
same day. Verified by reading the code and running it; see
[TEST_RESULTS.md](TEST_RESULTS.md)._

## Which repository

Two repositories exist under `swandigitalsolutions`:

| Repository | What it is | Last activity |
|---|---|---|
| `Next-level-family-restaurant-pos` (named in the audit brief) | The **previous** generation: Flask + Firebase, with an AWS migration in progress | `main` 19 Sep 2026; one branch `fix/reject-non-finite-and-out-of-range-amounts` 19 Nov 2026 (Flask only) |
| `Next-level-family-restaurant-pos-New` | The **current** POS. The Flask version was removed (`d06bedb`); every later fix and audit is here | `main` 12 Nov 2026 (`5e33036`, PR #3) |

This audit covers **`-New`**. The old repository's 19 Nov fix (refuse
NaN/Infinity amounts, cap tax at 100%) was checked against `-New`: the
TypeScript server already does both (`lib/money.ts` `toFloat`,
`catalogAdmin.ts` `taxRateOf`), and prices are re-read from the menu on the
server, so the client cannot send a tax rate at all.

## Shape

One Node.js process and one PostgreSQL database. Designed to run on a
Raspberry Pi 5 inside the restaurant; it runs unchanged on any Linux VPS.

```
 tills, tablets, phones (browser)                guests' phones (QR on the table)
        │  HTTP + WebSocket (/api, /ws)                 │  /menu/<token>, /api/qr/*
        ▼                                               ▼
 ┌──────────────────────── Node 22 · Fastify 5 ─────────────────────────┐
 │  src/server/        auth (JWT, Werkzeug hashes), rate limits, CSP,   │
 │                     WebSocket hub (two-stage alarm), static files    │
 │  src/handlers/      15 business handlers (billing, kitchen, QR, …)   │
 │  src/lib/           money, pricing from menu, stock, counters, audit │
 └───────────────────────────────┬──────────────────────────────────────┘
                                 │ pg, as role pos_app (never superuser)
                        PostgreSQL 16 — 21 tables, migrations 001–010
```

| Part | Path | Stack |
|---|---|---|
| Server | `pos/aws/backend` | TypeScript 5, Fastify 5, `@fastify/websocket`, `pg`, `jsonwebtoken`, `sharp` (dish photos) |
| Staff + guest web app | `pos/web` | React 19, React Router 7, Vite 8, TypeScript 6; tests: Vitest 5 + jsdom 30 |
| Database | `pos/aws/db/migrations` | PostgreSQL 16; migrations 001–010 (005 Supabase only), rollbacks for 006–010 in `rollback/`; seed scripts for the 202-dish menu and 55-item cafe menu |
| Browser test suite | `pos/web/e2e/audit.e2e.mjs` | Playwright 1.63, 61 scenarios |
| Photos | `pos/aws/hosting/assets` | Dish photos served at `/assets/*`, with their credits |
| Verification tools | `pos/tools` | API workflow, security, reconnect, install and history-scan checks for test servers |
| Dormant AWS code | Cognito, Secrets Manager and API Gateway paths inside `pos/aws/backend/src` | Still imported; unused by the self-hosted server; due for a separate refactor. The AWS CDK stacks, Lambda WebSocket handlers and legacy static pages were removed on 24 Nov 2026. The directory name `aws/` is historical |

Package manager: **npm**, with a lockfile per package (`npm ci`). No Docker
files. No CI configuration in the repository.

### Runtime versions

| | Needs | Why |
|---|---|---|
| Server, `vite build`, production | Node **22.12+** | `engines` in `pos/aws/backend/package.json` |
| Front-end tests (`npm run check`) | Node **22.22.2+** or 24.15+ | jsdom 30 and undici 8 need zlib zstd. **Corrected in this audit** (was declared as 22.12) |
| Database | PostgreSQL 16 (17 also used by earlier audits) | |

## Roles (verified in code and by API tests)

| Role | Can use |
|---|---|
| `admin` | Everything, including Staff and Audit log |
| `manager` | Everything except Staff and Audit log; can cancel (void) bills |
| `owner` | Dashboard, Bill history, Audit log — read-only |
| `billing` (cashier) | Food, bar tills; tables; QR and website boards; bill history |
| `kitchen` | Kitchen display only; never receives money fields |
| `cafe_billing` | Outside-cafe till only |

The roles in the brief's examples that **do not exist**: Super Admin, Waiter,
Inventory Manager (stock is edited by admin/manager in Menu). There is no
multi-restaurant tenancy.

The session token carries only the user id; the role is read from Postgres on
every request, so a role change or deactivation applies on the next tap.

**Sign-in protection** (`lib/loginGuard.ts`, added in this audit): failed
sign-ins are counted per person (username + device address), per account and
per address, each over 15 minutes, so one person's mistakes never lock out
colleagues. Stored as hashes in `auth_throttle`.

**QR guests** have no account. Since this audit, each guest's phone gets a
signed **guest session** with its first order (`lib/guestSession.ts`); reading
orders requires it, so a guest sees only their own (migration 007).

## Data rules enforced by the database, not just the screens

1. **Bills, voids, the audit log and payment markers are append-only**:
   `pos_app` has no UPDATE/DELETE on them (002, 004). Verified: the app role
   is refused UPDATE, DELETE and TRUNCATE on `bills`.
2. **Bill numbers are gap-free per series** (`FOOD-`, `ALC-`, `CAFE-`), from a
   row-locked counter. Verified over 81 bills.
3. **Only alcohol is taxed**; a mixed table settles into a FOOD bill and an
   ALC bill, discount split pro-rata.
4. **Prices come from the menu on the server**; anything the till sends for
   price, name, kind or tax is ignored.
5. A sale is one transaction: bill, stock decrement, counters and audit entry
   commit together or not at all.
6. **Cancelling an accepted order closes its kitchen ticket**; an order the
   kitchen has handed over cannot be cancelled (migration 006, this audit).

## Services needed to run

| Service | Required | Notes |
|---|---|---|
| PostgreSQL 16 | Yes | Local (Pi/VPS) or hosted (Supabase, with migration 005 and TLS) |
| Node server | Yes | Serves the API, WebSocket and the built front-end |
| Reverse proxy / tunnel | For HTTPS | Caddy on a VPS, or Cloudflare Tunnel on the Pi |
| Razorpay | Only for website ordering | Switched off (`WEBSITE_ORDERS_ENABLED` unset). Never tested with live keys |
| Public website | Separate repository | Reads `/api/website/menu`; posts orders only once ordering is on |

### Environment variables (names only; values are secrets)

`DATABASE_URL`, `JWT_SECRET` (32+ chars; the server refuses to start without
it; also keys the QR guest sessions, so changing it ends guests' ability to
follow orders placed before the change), `NODE_ENV`, `HOST`, `PORT`, `STATIC_DIR`, `ASSETS_DIR`, `DB_POOL_MAX`,
`DB_CA_BUNDLE` / `sslmode` (hosted DB), `RESTAURANT_TZ`, `RESTAURANT_GSTIN`,
`TRUST_PROXY`, `WEBSITE_ORDERS_ENABLED`, `WEBSITE_API_KEYS`,
`PAYMENT_PROVIDER`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`,
`RAZORPAY_WEBHOOK_SECRET`. Every setting, with safe placeholders, is in `pos/aws/backend/.env.example`
(added 24 Nov 2026); explanations are in `DEPLOYMENT_GUIDE.md` §4.

## Existing documentation

Current: `README.md` (index), `pos/README-POS.md` (development),
`DEPLOYMENT_GUIDE.md` (install), `pos/PRINTING.md`, and the reports in
`docs/audit/`. Superseded documents (the 12 Nov Supabase plan, the earlier QA
audit, the three-track PRD, the September hardening pass, the Pi notes and the
AWS Lambda documents) moved to `docs/archive/` on 24 Nov 2026.
