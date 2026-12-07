# Next Level Family Restaurant

The point-of-sale the restaurant staff use, and the design material it was
built from.

**Architecture:** one Node.js 22 server (Fastify, TypeScript) serving the API,
the live order alerts over WebSocket and the React staff app, with
PostgreSQL 16 as the only data store. It can run on a Raspberry Pi 5 in the
restaurant (billing keeps working when the internet drops) or on one cloud
server with a managed PostgreSQL. Details:
[docs/audit/PROJECT_ARCHITECTURE.md](docs/audit/PROJECT_ARCHITECTURE.md).

```
.
├── pos/aws/backend   the server (the folder name is historical; nothing runs on AWS)
├── pos/aws/db        migrations 001–013 with rollbacks, menu loaders
├── pos/web           the React staff app and guest QR menu
├── pos/tools         verification and security tools for test servers
├── docs/audit        audit reports, cloud sizing, load tests
├── docs/archive      superseded documents, kept for history
└── design/           the prompt pack and screen mockups the UI came from
```

**Status: not production-ready.** All tests pass and the system has been
load-tested, but only on one Windows laptop with 3.66 million synthetic bills.
It has not yet run on the restaurant's hardware or on a cloud server, and
printers, payments, backups and failover are unverified. See
[docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md](docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md)
§0 for the measurements and the remaining blockers.

**Documentation:**

| Need | Read |
|---|---|
| Install on one machine (Pi or Linux server) | [DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md) |
| Cloud VPS: automated provisioning, backups, monitoring, releases, recovery | [deploy/README.md](deploy/README.md) and [deploy/RUNBOOK.md](deploy/RUNBOOK.md) |
| Every server setting | [pos/aws/backend/.env.example](pos/aws/backend/.env.example) and guide §4 |
| On-site (local-first) plan, hardware and network | [docs/audit/DEPLOYMENT_PLAN.md](docs/audit/DEPLOYMENT_PLAN.md) |
| Cloud sizing, costs and acceptance tests | [docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md](docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md) |
| Development setup and test accounts | [pos/README-POS.md](pos/README-POS.md) |
| Printing | [pos/PRINTING.md](pos/PRINTING.md) |
| Verifying a test server | [pos/tools/verify/README.md](pos/tools/verify/README.md) |
| Older plans (Supabase, AWS Lambda, Firebase, Flask) | [docs/archive/](docs/archive/README.md) — historical only |

> **The public website lives in its own repository.** It is a separate Next.js
> deploy that talks to this POS over HTTP — it reads the menu from
> `/api/website/menu` and posts orders to `/api/website/*`, authenticated with
> a key from `WEBSITE_API_KEYS`. Those endpoints, the `website_orders` tables
> and the Website Orders board are all part of the POS and stay here; only the
> site's own source moved out.

---

## The two-stage alarm

The thing the restaurant actually runs on, and the reason the realtime layer
exists at all:

```
guest orders (website or the QR code on their table)
        ↓
   RECEPTION rings          billing · manager · admin

reception presses "Accept to Kitchen"
        ↓
   KITCHEN rings            kitchen · manager · admin
```

A website order joins at the same point, but only once Razorpay confirms the
50% advance — the webhook is the only thing that can move an order out of
`PENDING_PAYMENT`. No member of staff can mark an order paid.

Who is subscribed to which channel is decided on the server, not by the
browser choosing to ignore a message, so a cook's device never receives an
order nobody has accepted yet.

Alert tones are synthesised in the browser rather than loaded as files: the
server sits inside the restaurant and has to keep ringing with the internet
down, and a tone that has to fetch an mp3 can fail silently at exactly the
wrong moment.

---

## Who can do what

| Role | Sees |
|---|---|
| `admin` | Everything, including staff accounts and the audit log |
| `manager` | Everything except staff accounts and the audit log |
| `owner` | Dashboard, bill history and the audit log — strictly read-only |
| `billing` | The tills, tables, and the QR + website order boards |
| `kitchen` | The kitchen display only. Never sees money |
| `cafe_billing` | The outside cafe counter only |
| `waiter` | The waiter tablet only: takes table orders and follows their own. Cannot bill, accept or reject, or see other waiters' orders |

A waiter order goes to reception's QR orders board (Waiter orders view), which
accepts or rejects it. Accepting sends it to the kitchen and puts it on the
table's running bill in one step. Details:
[docs/features/WAITER_ORDERING_PLAN.md](docs/features/WAITER_ORDERING_PLAN.md).

The session token carries **only a user id**. The role is read from Postgres on
every request, so changing someone's access — or deactivating a staff member
who has just walked out — takes effect on their next tap, with no re-login.

---

## Rules that are load-bearing

1. **Bills are immutable.** Enforced by `REVOKE UPDATE, DELETE` in
   `pos/aws/db/migrations/002_privileges.sql`, not by omitting a button. The
   app must connect as `pos_app`, never a superuser, or the guarantee is
   silently lost. A correction is a new bill.
2. **Only alcohol is taxed.** Food and cafe lines never are. It looks like a
   bug; it is the rule.
3. **A mixed table settles into two bills**, `FOOD-` and `ALC-`, with any
   discount split pro-rata and the rounding remainder on the last group, so
   the parts sum to exactly the discount given.
4. **The kitchen never sees money on its screen**, and the screen's payload
   carries none; the printed KOT shows prices only when `KOT_SHOW_PRICES` is
   on (default on, the owner's choice).
5. **Website money is integer paise**, never a float.

---

## Running it

Full instructions: [pos/README-POS.md](pos/README-POS.md); for a real install,
[DEPLOYMENT_GUIDE.md](DEPLOYMENT_GUIDE.md).

```bash
# a disposable Postgres
docker run -d --name nlfr-pg -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_USER=postgres -e POSTGRES_DB=posdb -p 5432:5432 postgres:16-alpine

# schema, privileges, and the real 202-dish menu
# (production install: see DEPLOYMENT_GUIDE.md — 001–004 and 006–011;
#  on Supabase also 005, see DEPLOYMENT_GUIDE.md §3.2)
psql "$DB" -f pos/aws/db/migrations/001_init.sql
psql "$DB" -c "CREATE ROLE pos_app LOGIN PASSWORD 'change-me';"
psql "$DB" -f pos/aws/db/migrations/002_privileges.sql
psql "$DB" -f pos/aws/db/migrations/003_signout.sql
psql "$DB" -f pos/aws/db/migrations/004_bill_voids.sql
psql "$DB" -f pos/aws/db/migrations/006_kitchen_ticket_cancelled.sql
psql "$DB" -f pos/aws/db/migrations/007_qr_guest_session.sql
psql "$DB" -f pos/aws/db/migrations/008_fk_indexes.sql
psql "$DB" -f pos/aws/db/migrations/009_phone_search_index.sql
psql "$DB" -f pos/aws/db/migrations/010_stats_day_cache.sql
psql "$DB" -f pos/aws/db/migrations/011_qr_order_retry_key.sql
psql "$DB" -f pos/aws/db/migrations/012_revoke_schema_migrations.sql
psql "$DB" -f pos/aws/db/migrations/013_waiter_orders.sql
cd pos/aws/db && npm install && DATABASE_URL="$DB" node scripts/seed-menu.mjs

# the POS server — JWT_SECRET must be 32+ characters or it refuses to sign in
cd pos/aws/backend && npm install && \
  JWT_SECRET="$(openssl rand -base64 48)" npx ts-node src/server/index.ts

# the staff front-end. Its dev proxy expects the server on :8080 (vite.config.ts)
cd pos/web && npm install && npm run dev
```

---

## Tests

```bash
cd pos/aws/backend && npm test    # 470 tests, against posdb_test — see below
cd pos/web && npm run check       # 306 tests + typecheck + build
cd infra && npm test              # 39 CDK assertion tests
```

The browser audit, `pos/web/e2e/audit.e2e.mjs` (70 specs), needs a live server
on a seeded database; its header lists the accounts, tables and bar items.

**The front-end tests need Node 22.22.2 or newer** (or 24.15+), the version
in `.nvmrc`. Their DOM library (jsdom 30, and the undici it loads) uses zlib's
zstd support; on an older Node 22 every test file crashes before it runs with
`Cannot read properties of undefined (reading 'bind')`. The server itself, and
`vite build`, still run on Node 22.12 or newer.

On Windows, run the front-end tests from a path with an upper-case drive letter
(`C:\…`). From `c:\…` Vitest loads itself twice and every file fails with
`Vitest failed to find the current suite`.

Everything runs against a real PostgreSQL — nothing is mocked at the database
boundary — and the end-to-end suites drive a real HTTP listener with real
WebSocket clients connected.

Because they are real, they **truncate every table between tests**, as the
superuser, including the immutable `bills`. They therefore run against a
separate `posdb_test` database and never fall back to your working `posdb` —
see [pos/README-POS.md](pos/README-POS.md#tests) for the one-time setup.

---

## Known gaps

Listed so nobody has to rediscover them.

- **No coupons or offers.** The only discount is a flat rupee amount a cashier
  enters at settlement.
- **The printed receipt has never met a real printer.** The layout is built
  for an 80mm thermal roll and is covered by a test, but it has only ever been
  rendered to a PDF, not to paper on the counter hardware.
- **Never run on arm64 hardware.** Everything is portable Node and Postgres,
  but the first `npm ci` on the Pi is where native modules compile.
- **No live Razorpay keys have been used.** The mock provider covers every
  test; the webhook signature path is tested, the live gateway is not.
- **Cloudflare Tunnel is not set up**, so the public URL the Razorpay webhook
  and the website need is untested.
- **No load testing.** A single restaurant on a Pi 5 is far inside the
  envelope, but that is reasoning, not measurement.
