# Testing strategy: AWS migration

_Owner: QA agent, 30 Nov 2026. Companion to `FEATURE_INVENTORY.md` (what exists)
and `QA_TEST_REPORT.md` (what was run and what it found)._

The migration changes **where** the POS runs, not what it does. So the
strategy is the same suites at three points, with each stage adding only the
checks the stage before cannot make:

| Stage | Question it answers | Gate |
|---|---|---|
| 1. Pre-migration (source code, local PostgreSQL) | Does the code do the right thing? | All suites green on the commit that is built |
| 2. Container image (the exact image, locally, production mode) | Does the **image** behave like the code? | Same suites against the container; image facts checked |
| 3. Post-deploy on AWS (staging, then production) | Does the **deployment** (CloudFront, ALB, ECS, RDS, EFS, secrets) preserve it? | Smoke + targeted cloud checks; full e2e on staging |

Nothing is "tested on AWS" that could be tested earlier. A failure at stage 3
should be something only AWS could cause.

---

## Stage 1: pre-migration, on every change

| Suite | Command | Needs | What it proves |
|---|---|---|---|
| Backend typecheck + lint | `cd pos/aws/backend && npx tsc -p . --noEmit && npx eslint src --ext .ts` | — | |
| Backend tests (~315) | `TEST_DATABASE_URL=<pos_app@…/posdb_test> TEST_APP_DATABASE_URL=<same> TEST_ADMIN_DATABASE_URL=<postgres@…/posdb_test> npm test` | PostgreSQL 16 with migrations 001–004, 006–011 in `posdb_test` | Business rules, money, concurrency, roles, webhook, real HTTP and WebSockets |
| Web | `cd pos/web && npm run lint && npm run check` | Node ≥ 22.22.2 or ≥ 24.15 by `engines` (24.13 worked in practice) | Types, 259 component/unit tests, production build |
| Browser suite (61 + 1 specs) | `BASE_URL=… node e2e/audit.e2e.mjs` | A running server with seeds (below) | Real screens in Chromium: tills, QR → kitchen, failures, responsive, a11y, printing amounts |
| DB integrity | `POS_APP_DATABASE_URL=… node pos/tools/verify/db-integrity.cjs` | After the e2e run | Grants, gap-free series, bill arithmetic (incl. T-06 rule) |

Rules that keep the results honest:
- Run the backend suite **with `TEST_APP_DATABASE_URL` set**. Without it, the four
  `app-role` tests (immutability as `pos_app`) are **skipped**, not passed.
- The backend suite TRUNCATEs its database: never run two copies against one
  database (the earlier audit's only flake came from that). Use a second
  database (`posdb_qa` here) for ad-hoc runs.
- Clear `auth_throttle` between repeated e2e runs from one address.
- New tests must fail on the old code first (done for every QA/T test on this branch).
- Never change an expected value to pass. Where a decided rule changed a value
  (T-06), the changed assertions are listed in the QA report.

### What the new QA tests add (gap closure)

`qa-money` (exact paise, T-06 tax after discount, rounding at .005, QR totals),
`qa-concurrency` (parallel bills, settles, QR orders, voids, stock),
`qa-role-matrix-live` (every callable × every role over HTTP, anonymous/forged
tokens, export, owner read-only, deactivated tokens), and `qa-kitchen-webhook`
(every kitchen transition, the guest-visible lifecycle, simultaneous taps, and
the Razorpay webhook over HTTP with exact-byte signatures, duplicates,
`order.paid` after capture, late failures, the switched-off state).
These are the tests most likely to catch a deployment that changes concurrency
(more than one task) or the request bytes (proxies).

---

## Stage 2: the container image

Run against the **same image tag** that will be pushed to ECR, locally, before any deploy.

1. **Image facts** (fail fast):
   - Architecture is `linux/arm64` (Graviton, D3); `sharp` loads its arm64 binary:
     `docker run --rm --platform linux/arm64 <img> node -e "require('sharp')"`.
   - Runs as a non-root user; `NODE_ENV=production`; no secrets, `.env`, test
     data or `node_modules` dev dependencies baked in (`docker history`, `trivy`/`npm audit --omit=dev`).
   - The web build inside the image is the one under test (`index-<hash>.js`
     served at `/` matches `pos/web/dist`).
   - Refuses to start without `JWT_SECRET`, with mock payments in production, or as a DB superuser (F-67).
2. **Database**: start PostgreSQL 16 in Docker. Run the migrations **through the
   image's migration entrypoint** (the one the ECS one-off task will use), then
   seed the menu and the staff accounts. Re-run the migration step to prove
   it is idempotent.
3. **Run the app container** with `DATABASE_URL` as `pos_app`, `ASSETS_DIR` on a
   mounted volume (stands in for EFS), port published on 127.0.0.1.
4. **Suites against the container**:
   - `GET /api/health` → 200, `db: up`.
   - Browser suite: `BASE_URL=http://127.0.0.1:<port> node pos/web/e2e/audit.e2e.mjs`
     (exact steps in `QA_TEST_REPORT.md` §6). Expect 62/62.
   - `db-integrity.cjs` against the container's database.
   - Photo upload, then **restart the container**: the photo is still served (volume works).
   - The backend suite does not need the image (it imports the source); it is
     covered at stage 1 on the same commit.
5. **Two containers, one database** (the D4 question, before desired count 2):
   start two app containers on different ports against one database and check:
   numbering stays gap-free and bills are not duplicated across both (QA-C1 pattern via HTTP).
   Then the realtime check: a QR order accepted through container B must ring a
   kitchen socket connected to container A. **This is expected to fail until
   the `LISTEN/NOTIFY` fan-out lands**, and it is the gate for D4.
6. **Short load**: `loadtest.mjs` 50 sessions × 2 min against the container
   (see `PERFORMANCE_REPORT.md` for the laptop baseline to compare with).

---

## Stage 3: post-deploy on AWS

### 3a. Every deploy (automated in the pipeline, D14)

- `GET https://<cloudfront>/api/health` → 200 and `db: up`, through CloudFront (not the ALB).
- `GET /` returns the app shell with `cache-control: no-cache`; a hashed asset
  returns `immutable`; `/api/*` returns `no-store` (CloudFront is not caching the API).
- Security headers present on `/` and `/api/health` (CSP, HSTS, `X-Content-Type-Options`, frame denial).
- Sign in with a smoke account → `GET /api/auth/me` 200 → sign out.
- WebSocket: open `wss://<host>/ws?token=…` and receive a heartbeat frame within 30 s.
- ECS circuit breaker: a deliberately broken health check rolls back (staging only, once).

### 3b. Staging acceptance (before the first production cut-over, and after infra changes)

- **Full browser suite against staging**:
  `BASE_URL=https://<staging-host> node pos/web/e2e/audit.e2e.mjs`, on a staging
  database seeded like stage 2. Expect 62/62.
- **Client address through two proxies** (F-02, F-31): from one machine, 6 wrong
  passwords for user A lock A only, and user B from the same address still signs
  in. A forged `X-Forwarded-For` header must not reset the lockout. 11 QR orders a
  minute from one table → the 11th refused. (This is how the `TRUST_PROXY` hop
  setting is proven on the real chain.)
- **Webhook through CloudFront + WAF + ALB** (F-42): with website ordering
  enabled on staging and Razorpay **test** keys, a test-mode payment confirms the
  order. A re-serialised body with the original signature → 401 (QA-W2 over the
  real chain). A duplicate delivery → no second confirm.
- **WebSocket across deploys**: a kitchen tab connected during a rolling deploy reconnects and catches up (F-38).
- **EFS**: upload a dish photo, force a new task, and the photo is still served; a thumbnail is generated.
- **RDS**: `db-integrity.cjs` as `pos_app` over TLS; confirm the app's role is
  `pos_app` (`SELECT current_user`), **not the master user** (the startup
  superuser check does not catch RDS's master, F-22); `pg_trgm` present (search works); `rds.force_ssl` enforced.
- **Multi-AZ failover** (staging, once): reboot with failover during a short load;
  expect transient errors on in-flight requests only, no duplicate or missing bill numbers afterwards (`db-integrity.cjs`).
- **CSV export** of a large range completes through CloudFront/ALB (no idle-timeout cut).
- **Load**: `loadtest.mjs` 50 and 100 sessions × 10 min from outside AWS;
  compare with the laptop numbers (p95, errors), accounting for internet latency.
- **Restore drill**: PITR restore to a new instance, then `db-integrity.cjs` on it.

### 3c. Production cut-over

- 3a smoke on the production URL.
- One real bill per till (food, bar, cafe) on the real printer (PRINTING.md), voided afterwards with a reason.
- One QR order from a phone on the restaurant Wi-Fi, through reception to the kitchen screen; both alarms heard.
- Reprint or re-issue table QR codes if the hostname changed (F-30).
- `db-integrity.cjs` at the end of the first day.

### Not testable without access (blockers, recorded)

No AWS credentials on this machine: stage 3 cannot be run here. Razorpay live
keys, the restaurant's printers and Wi-Fi, and a domain are also unavailable.
Stages 1 and 2 (except the image itself, which the Migration agent is building)
are fully runnable locally.
