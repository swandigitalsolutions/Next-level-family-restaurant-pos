# Cloud capacity assessment and deployment blueprint

_21 Nov 2026. Requirement under assessment: run Next Level Family Restaurant
POS entirely in the cloud on managed PostgreSQL, at **5,000 orders/day growing
to 20,000**, **50–100 concurrent sessions**, keeping **5–10 years** of history.
Every figure marked "measured" was produced by the scripts in
[`load-test/`](load-test/) against an isolated database (`posdb_load`); nothing
touched the restaurant's data. Figures marked "extrapolated" or "est." are
not measurements. **Nothing was deployed, committed or pushed.**_

_**Updated 23 Nov 2026:** the approved performance fixes are implemented in the
working tree and measured. **Section 0 is the current status.** Sections 1 and
3–5 keep the original 21 Nov "before" assessment as the baseline._

---

## 0. Status after the performance fixes (23 Nov 2026)

**Still not production-ready.** The software blockers found on 21 Nov are fixed
and pass on a laptop with 3.66 million synthetic bills. It has not yet run on
real cloud infrastructure, and hardware and payments remain untested.

### 0.1 What changed

| Finding | Fix | Result |
|---|---|---|
| P-1 search timeouts | Search newest 7, 30, 90, 365 days, then older history, stopping when a page is full; cursor paging | 100-session p95 11.5 s → 0.83 s, no timeouts |
| P-2 phone full scan | Trigram index on phone digits (migration 009) | 3,166 ms → 117 ms; rare or absent number 23–32 ms |
| P-3 exact totals | No all-history count; whole-day totals computed in SQL | History page 168 ms → 9 ms |
| P-4 table release | Two foreign-key indexes, built online (migration 008) | 1,522–2,510 ms → 0.2–10.8 ms |
| P-5 dashboard load | Closed days cached (migration 010); cancellations clear that day; cached void counts are checked against the bills | Warm rebuild 118–139 ms; totals match SQL exactly |
| P-6 shared-IP limits | IP ceilings raised; finer limits per user, table and guest session | 50 and 100 sessions pass at default limits |
| P-7 export cap | Streamed day by day, at most 2 at once | 3,660,669 bills exported, paise match SQL, server peak 192 MB |
| P-8 cafe 2,000-bill cap | Day totals computed in SQL | Correct whatever the list length |

### 0.2 Before and after (3.65–3.66 M bills, tuned local PostgreSQL)

| 100 sessions, realistic pace | Before | After (run 2) |
|---|---|---|
| Requests / errors | 3,111 / 3 | 3,041 / **0** |
| Orders per minute | 72.7 | 126.7 |
| Food bill p95 / p99 | 61 / 848 ms | 46 / 185 ms |
| Open table p99 | 337 ms | 133 ms |
| Settle table p99 | 1,214 ms | 232 ms |
| History page p95 | 322 ms | 21 ms |
| History search p95 / p99 | 11,495 / 15,619 ms | 833 / 870 ms |
| App CPU avg / peak (% of one core) | 7.3 / 86 | 12.9 / 42.9 |
| App RAM peak | 351.9 MB | 354 MB |

**The first 100-session "after" run failed and is kept in the results**
(`load-s100-after-run1-machine-pause.json`): 39 errors in 2,891 requests, 38 of
them HTTP 500, with writes taking up to 20 s. The independent resource sampler
stopped for 21 s at the same moment, then for 4–7 s several times, which points
to the laptop pausing. This is strong evidence but not proof. The rerun, with a
separate heartbeat process, saw no pause and no errors. Integrity checks found
no lost numbers, duplicates or bad totals. **It does show that a database stall
of about 15 s or more produces failed requests at the tills**, so the cloud
acceptance run must include a stall and a failover test.

| Other runs | Before | After |
|---|---|---|
| 50 sessions | 1,495 requests, 0 errors, search p95 8,947 ms | 1,722 requests, 0 errors, search p95 982 ms |
| Stress (100 sessions, 10× pace, 2 min) | 887 orders/min, 1.98 M bills, food p95 3,299 ms | **1,141 orders/min, 3.66 M bills**, food p95 601 ms, 0 server errors, 13 correct 409s |

| Single request (median) | Before | After |
|---|---|---|
| History page 400 | 188 ms | 48 ms |
| Search by name | 151 ms | 62 ms |
| Search by bill number | 12 ms | **49 ms (slower, but no longer unstable)** |
| Search by phone | 3,166 ms | 117 ms |
| Export 1 day / 3 days | 1,396 / 3,987 ms | 206 / 599 ms |
| Audit log page | 154 ms | 15 ms |
| Forced full dashboard rebuild (admin) | 1,367 ms | 1,526 ms, up to 7.9 s when cold |

**Query plans** (`load-test/results/query-plans-after.txt`): table release now
uses index-only scans instead of scanning `bills`; rare phone and name searches
use bitmap index scans. A broad phone term across all history can still use a
parallel table scan (1.8 s), but the app stops at the newest window that fills
the page, so it does not normally run that query.

### 0.3 Remaining bottlenecks

- One app instance: live alarms, rate limits and photos are tied to one server.
- Broad search terms can take about 1–3 s on the first page when cold.
- The address-level sign-in limit (30 failures in 15 minutes) can still block
  all staff behind one public IP.
- `statement_timeout` is untested through PgBouncer (P-10, R-8 not done).
- Above 3.66 M bills, behaviour is extrapolated. Partition or archive beyond
  about 50 M rows.
- Bill numbers above 6 digits have not been checked on real receipts.

### 0.4 Expected requirements (to confirm by cloud load test)

| | 5,000 orders/day | 20,000 orders/day |
|---|---|---|
| App server | 2 vCPU / 4 GB | 4 vCPU / 8 GB |
| Managed PostgreSQL 16 | 4 vCPU / 8 GB, HA standby | 6–8 vCPU / 16–32 GB, HA standby |
| Storage | 100 GB | 300 GB, autoscaling on |
| Settings | `DB_POOL_MAX=20`, `random_page_cost` 1.1, `shared_buffers` ≈ 25 % RAM, `pg_trgm`, `pg_stat_statements` | Same |

### 0.5 Remaining production blockers

1. Load, stall and failover tests on the real cloud stack (A-2, A-3, A-5). The
   stress run here lasted 2 minutes; A-3 requires 30.
2. Restore drill, monitoring and security sign-off (A-6, A-10, A-11).
3. Real restaurant network, printers, kitchen screen and 4G fail-over (A-7, A-8).
4. Payment reconciliation and a Razorpay live test (A-9).
5. Business answer: is 20,000 orders/day one restaurant or several branches?
6. Unverified provider facts: DigitalOcean HA price and managed PostgreSQL in
   BLR1. Repository visibility also needs rechecking.
7. These changes still need review, approval and a commit (A-1).

---

## 1. Verdict (original assessment, 21 Nov, before the fixes)

**Not ready for cloud production at these volumes yet.** The transactional core
— billing, table settlement, QR ordering, kitchen flow — held up under load
with **no duplicated bills, no gaps in any bill-number series and no
arithmetic errors**, even at about 18× the required peak. (Not checked: a
one-to-one reconciliation of every success response against a stored row, and
the QR/kitchen cross-check, which was interrupted — include both in the
acceptance test, A-4.) But the **reporting and search paths do not scale with history**: at
just 2 years of 5,000-orders/day history (3.65 million bills), bill-history
search already **failed with timeouts**, and several other paths grow linearly
toward failure over 5–10 years. Three settings also block normal cloud
operation (per-address rate limits, export/day-list caps). All are fixable
without changing the architecture; most fixes are small.

| Area | Status | Evidence |
|---|---|---|
| Order integrity under concurrency | **Ready (to re-confirm in A-4)** | 0 duplicate retry keys, gap-free numbering in every series, 0 arithmetic errors, 0 deadlocks, across 5 runs incl. a 10× stress |
| Throughput for 20,000 orders/day | **Ready** | Required peak ≈ 49 orders/min; measured 124/min at realistic pace, 887/min under stress |
| Till / kitchen / QR latency at 100 sessions | **Ready after DB tuning** | p95 ≤ 180 ms on the tuned database; p99 spikes ≤ 2.3 s caused by reporting load |
| Bill-history search with years of history | **BLOCKER** | p95 11.5 s, p99 15.6 s and **3 failures (statement timeout)** at 3.65 M bills |
| Phone search, total counts | **BLOCKER (time-bound)** | Full-table scans: 2.2 s at 3.65 M bills, growing linearly |
| Releasing an empty table | **BLOCKER (time-bound)** | 1.3 s at 2 M bills (unindexed foreign keys), growing linearly; 9 ms with the index |
| Dashboard rebuild | **Must fix** | Rebuilt continuously during service; consumes > 1 DB core; scales with daily volume |
| Rate limits behind one public IP | **BLOCKER for cloud** | QR orders capped at **30/min per address**; sign-in at **60/min per address** (measured) |
| Export / cafe day list at 20 k/day | **BLOCKER at 20 k/day** | Export refuses > 20,000 rows; cafe day total reads ≤ 2,000 bills |
| Horizontal scaling / app-server HA | **Architecture limit** | Live alarms, rate limits and photos are in one process / one disk |
| Hardware, printers, payments | **Untested** (unchanged) | See DEPLOYMENT_PLAN §8 |

---

## 2. What the application is (verified in code)

| | |
|---|---|
| Runtime | One Node.js 22 process (Fastify 5, TypeScript), serving API, WebSockets and the built React app |
| Database access | `pg` driver, hand-written parameterised SQL, one pool per process (`DB_POOL_MAX`, default 5; 20 recommended) |
| Transactions | Explicit `BEGIN … COMMIT`; SERIALIZABLE with 5 retries by default, READ COMMITTED for bill writes (row locks on counters/stock/sessions) |
| Migrations | Plain SQL, 001–010 (005 Supabase-only), applied by hand; no migration runner |
| Realtime | In-process WebSocket hub (`server/wsHub.ts`) — alarms reach only sockets on the same process |
| State in the process | Rate-limit counters, WebSocket subscriptions, dashboard refresh coalescing |
| State on disk | Uploaded dish photos (`ASSETS_DIR`) |
| Deployment config | None for the cloud in the repo (no Dockerfile, no CI). Unused AWS CDK stacks for an older Lambda design |
| Tenancy | **One restaurant.** No branch/outlet concept in the schema |

**Consequence:** the app runs as **one server instance** (scale up, not out).
That is sufficient for the measured load (the app process used ≤ 1.1 CPU
cores and ≤ 352 MB RAM at 100 sessions), but app-server high availability
is "restart fast", not "fail over".

**Question for the business:** 20,000 orders a day is chain-scale for one
restaurant (about 2,900 orders in the peak hour). If this means several
branches, the schema needs a branch dimension (bill series, reports and
staff per branch) — a design change to approve separately.

---

## 3. How it was tested

| | |
|---|---|
| Machine | Windows 11 laptop, Intel i7-12700H (20 logical cores), 16 GB RAM, NVMe SSD. Load generator, app server and PostgreSQL 16.15 on the **same machine** (no network latency; contention between them) |
| Data | Synthetic, isolated `posdb_load`: the real menu (202 dishes, 55 cafe, 10 bar), 40 tables, 5,000 orders/day (70 % food, 20 % bar, 10 % cafe), lunch/dinner peaks, the app's exact search tokens, an audit entry per bill, 0.5 % cancellations, 25 % of food orders via QR with kitchen tickets |
| History sizes | **1.98 M bills** (≈ 13 months; 3.4 GB) and **3.65 M bills** (2 years at 5,000/day = 6 months at 20,000/day; 6.3 GB). 5–10-year sizes (9–73 M bills) did not fit on the test disk and are **extrapolated** from the two points |
| Sessions | Role-based virtual users: counter cashiers, waiters (open → add twice → settle), QR guests (menu → order → follow with guest session), reception (accept), kitchen (advance), managers/owner (dashboard, history page, history search, CSV export). Staff hold live WebSockets |
| DB configs | **Default** (`shared_buffers` 128 MB, `random_page_cost` 4) and **tuned** like a small managed instance (`shared_buffers` 1 GB, `effective_cache_size` 3 GB, `random_page_cost` 1.1, `work_mem` 16 MB) |
| Server | Production build, `NODE_ENV=production`, as `pos_app`, pool 20. Rate limits raised for the generator (all virtual users share one address); the limits themselves were tested separately at defaults |
| Not tested | A real cloud network and provider, PgBouncer/managed poolers, failover, multi-day soak, > 3.65 M bills |

**Two bugs in my own test generator were found and fixed before measuring**
(a SQL random-pick that dropped 14 % of rows; SQL `lpad` truncating 7-digit
bill numbers). Neither affects the application.

---

## 4. Measured results

### 4.1 Load runs

| Run | History | DB config | Sessions | Pace | Requests | Errors | Orders/min | Food bill p50 / p95 / p99 (ms) | Open table p99 | History search p95 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1.98 M | default | 50 | real | 1,451 | **0** | 63 | 15 / 46 / 98 | 663 ms | 10.7 s |
| 2 | 1.98 M | default | 100 | real | 2,925 | **0** | 124 | 17 / 545 / **5,769** | 5.9 s | 10.6 s |
| 3 | 1.98 M | tuned | 100 | real | 2,977 | **0** | 124 | 15 / 180 / 1,686 | 2.2 s | 5.8 s |
| 4 | 1.98 M | tuned | 100 | **10×** | 8,631 | 6 (0.07 %) ¹ | **887** | 22 / 3,299 / 4,040 | 3.4 s | 4.7 s |
| 5 | 3.65 M | tuned | 100 | real | 3,111 | 3 (0.1 %) ² | 73 ³ | 9 / 61 / 848 | 337 ms | **11.5 s (p99 15.6 s)** |

¹ Two cooks advancing the same ticket at once; the server correctly refused the second (409). Not data errors.
² **History searches killed by the 15 s statement timeout** (confirmed in the server log).
³ Same 680 orders as run 3; the run lasted longer because manager sessions waited on slow searches.

Resources at 100 sessions (realistic pace): **app process 7–14 % of one
core on average, peaks ≈ 1 core, RAM ≤ 352 MB**. Database: 29–60
transactions/s; cache hit 41–52 % (default) vs **95–98 % (tuned)**.
(Per-process PostgreSQL CPU/RAM sums were unreliable on Windows and are not
reported; database time is taken from `pg_stat_statements`.)

**Where the database time went (run 3):** the dashboard rebuild — four
30-day aggregations — ran **460 times in 330 s** (it is triggered after
bills and loops while bills keep arriving), using more than one core of
database time continuously; history search was second.

### 4.2 Single-request latency of history-dependent paths

| Path | 1.98 M bills, default config | 3.65 M bills, tuned | Growth driver |
|---|---|---|---|
| Dashboard rebuild (after bills) | 2,701 ms | 606 ms (max 1.9 s) | Daily volume × 30 days |
| Dashboard read (cached) | 12 ms | 5 ms | — |
| History page 1 (with exact total count) | 145 ms (max 1.0 s) | 122 ms (max 1.9 s) | **Total history** (count of all bills) |
| History search, bill-number prefix | **7,023 ms** | 6 ms | **Unstable plan** (walks the newest-first index) |
| History search, name | 309 ms | 59 ms (**max 6.4 s**) | Unstable plan |
| History search, phone digits | **4,717 ms** | **2,182 ms (max 5.8 s)** | **Total history** (full scan with regex) |
| Till: today's bills | 12 ms | 59 ms | Daily volume |
| CSV export, 1 day / 3 days | 1.5 s / 4.1 s | 0.45 s / 1.3 s | Rows exported (capped at 20,000) |
| QR board, kitchen tickets | 7 ms, 6 ms | 16 ms, 3 ms | — |

**Configuration alone** (`random_page_cost` 1.1, larger cache) cut each
30-day dashboard aggregate from 941 ms to 246 ms and the top-items query
from 1,117 ms to 352 ms (EXPLAIN ANALYZE, same data).

### 4.3 Specific findings with evidence

| # | Finding | Evidence |
|---|---|---|
| P-1 | **Search uses `ORDER BY created_at LIMIT 25` over all history.** For rare terms the planner walks the newest-first index and discards ~2 M rows (4.9 s); for common terms the opposite plan is fast. Plans flip with statistics. A "matches first" rewrite fixed rare terms (6.9 s → 26 ms) but broke common ones (6.5 ms → 6.8 s), so the real fix is to **bound the search** | EXPLAIN ANALYZE; 3 timeouts in run 5 |
| P-2 | **Phone search is a full-table regex scan** | Parallel Seq Scan, 1.5 s at 2 M |
| P-3 | **History and audit pages compute an exact total** (`count(*)` over all bills / audit rows) on every page | 190–320 ms at 2–3.65 M; linear |
| P-4 | **`bills.table_session_id` and `qr_orders.table_session_id` foreign keys are unindexed** → deleting an empty table session scans both tables | 1,320 ms → **9 ms** after adding the two indexes (built online in < 2 s) |
| P-5 | **Dashboard rebuild runs continuously during service** and aggregates 30 days each time (incl. expanding every bill's items) | 460 rebuilds / 330 s; top-items mean 455 ms → 1,269 ms from 1 to 2 years |
| P-6 | **Per-address rate limits**: QR orders 30/min, sign-ins 60/min, per public IP | Measured at defaults: 45 QR orders → 30 accepted, **15 refused**; 70 sign-ins → **10 refused** |
| P-7 | **CSV export refuses > 20,000 rows** (`EXPORT_MAX_ROWS`) — one day at 20,000 orders/day | Code (`exportReport.ts`) |
| P-8 | **Cafe till totals its day from a list capped at 2,000 bills** | Code (`Cafe.tsx` → `listBills limit 2000`) |
| P-9 | Bill numbers pass 6 digits after ~1 M bills per series (`FOOD-1000000`); unique and correct, but check receipt width | Generator at day 286 |
| P-10 | `statement_timeout` is sent as a connection start-up parameter, which PgBouncer rejects by default | Code (`lib/db.ts`); **not tested against a pooler** |
| I-1 | Transaction safety under contention: counter row locks serialise bill numbers; retries are idempotent (`client_ref`); kitchen accept is idempotent | Integrity checks after runs 1–4: 0 duplicate retry keys, gap-free series (1.98 M bills), 0 arithmetic errors, 0 taxed food/cafe bills, 0 orphaned tables; 0 deadlocks in all runs |
| I-2 | Database restart during operation: the app's pool reconnected by itself | Observed between runs 2 and 3 |

### 4.4 Growth to 5–10 years (extrapolated, not measured)

Storage measured: **≈ 3.2 GB per year at 5,000 orders/day** (all tables and
indexes; bills ≈ 2 KB each including audit, QR and kitchen rows).

| History | Bills | Data (est.) | Phone search, exact counts (linear, est.) |
|---|---|---|---|
| 2 years @ 5 k/day (measured) | 3.65 M | 6.3 GB | 2.2 s / 0.2–0.3 s |
| 5 years @ 5 k/day | 9.1 M | ≈ 16 GB | ≈ 5.5 s / ≈ 0.7 s |
| 10 years @ 5 k/day | 18.3 M | ≈ 32 GB | ≈ 11 s / ≈ 1.4 s |
| 5 years @ 20 k/day | 36.5 M | ≈ 64 GB | ≈ 22 s (**fails at 15 s timeout**) / ≈ 2.8 s |
| 10 years @ 20 k/day | 73 M | ≈ 128 GB | ≈ 44 s (**fails**) / ≈ 5.5 s |

With the fixes in §5, every user-facing path is bounded by a date window or
an index and no longer grows with total history.

---

## 5. Recommended fixes (21 Nov list)

_Status 23 Nov: R-1 to R-7 are implemented in the working tree, uncommitted. R-8
and R-10 are open. R-9 was applied only to the isolated test database._

| # | Fix | Type | Effort | Removes |
|---|---|---|---|---|
| R-1 | Bound history search to a date range (default last 90 days, user can widen) and page by `(created_at, id)` keyset instead of OFFSET | Code (`queries.ts`, Orders screen) | 1–2 days | P-1 timeouts |
| R-2 | Store phone digits in an indexed column (exact / suffix match) instead of a regex over every bill | Code + migration | 1 day | P-2 |
| R-3 | Drop exact totals over all history: "more results" or a capped count | Code | 0.5 day | P-3 |
| R-4 | **Migration 008:** `CREATE INDEX CONCURRENTLY` on `bills(table_session_id)` and `qr_orders(table_session_id)` (partial, non-null) | Migration only | 1 hour | P-4 (measured 1,320 → 9 ms) |
| R-5 | Rebuild the dashboard at most once a minute, and read trend / top items from a small daily rollup table updated at day close | Code + migration | 2–3 days | P-5 |
| R-6 | Rate limits keyed per signed-in session / per table token, with per-IP ceilings raised for the restaurant's known IPs (env settings exist today as a stop-gap: `RATE_QR_ORDER_PER_MIN`, `RATE_LOGIN_PER_MIN`) | Config now; code later | 0.5 day | P-6 |
| R-7 | Stream CSV export (no 20,000-row cap); compute cafe day totals with a SQL aggregate | Code | 1 day | P-7, P-8 |
| R-8 | Set `statement_timeout` with `ALTER ROLE pos_app SET …` instead of a start-up parameter (or connect directly, no pooler) | Code/config | 1 hour | P-10 |
| R-9 | Database parameters: `random_page_cost` 1.1, `shared_buffers` ≈ 25 % RAM, `effective_cache_size` ≈ 75 %, `work_mem` 16 MB, `pg_stat_statements` on | Managed-DB settings | 1 hour | 3–4× on aggregates |
| R-10 | Re-run this load test on the chosen cloud before go-live (acceptance, §9) | Test | 1 day | Laptop-vs-cloud uncertainty |
| Later | Monthly partitioning or archiving of `bills` / `audit_log` beyond ~50 M rows; branch dimension if multi-outlet | Design | — | Long-term size |

Estimated total for R-1 to R-8: **about 7–10 working days** including tests.

---

## 6. Sizing (from measurements, with margin)

Measured at 100 sessions: app ≤ 1.1 cores / 352 MB; DB working set =
the last 30 days of bills plus indexes (≈ 0.3 GB at 5 k/day, ≈ 1.2 GB at
20 k/day) — must stay in cache.

| | Phase 1: 5,000/day, 50–100 sessions | Phase 2: 20,000/day, 100+ sessions |
|---|---|---|
| App server | **2 vCPU / 4 GB** (one instance; restart policy; photos on object storage or backed-up disk) | **4 vCPU / 8 GB** |
| Managed PostgreSQL 16 | **4 vCPU / 8 GB**, HA standby | **6–8 vCPU / 16–32 GB**, HA standby |
| Storage | 100 GB (10 years ≈ 32 GB + indexes, WAL, bloat) | 300 GB (10 years ≈ 128 GB + headroom); autoscale on |
| Connections | Direct, app pool 20 (one instance) — no pooler needed | Same; pooler only if more app processes are added |
| Backups | Provider daily + 7-day point-in-time; **plus** nightly `pg_dump` to object storage, 90-day retention; monthly restore drill | Same; 30-day PITR if available |

---

## 7. Provider comparison (official prices, USD → ₹94; GST 18 % extra)

**Sources:** DigitalOcean pricing pages (droplets, managed databases, Spaces,
backups), read 21 Nov 2026. AWS official Price List files for
**ap-south-1 (Mumbai)**, publication 20 Nov 2026 (RDS, EC2, data transfer).
Monthly = hourly × 730.

### 7.1 Phase 1 (5,000 orders/day)

| Item | DigitalOcean | ₹/mo | AWS Mumbai | ₹/mo |
|---|---|---|---|---|
| App server | Basic 2 vCPU / 4 GB — $24.00 | 2,256 | EC2 m7g.large 2 vCPU / 8 GB — $0.0583/h = $42.56 | 4,001 |
| Server backups | Weekly, 20 % — $4.80 | 451 | EBS snapshots (not priced) | — |
| PostgreSQL | Managed, 4 vCPU / 8 GB, 140–280 GB incl. — $122.10 | 11,477 | RDS db.m7g.large Multi-AZ — $0.479/h = $349.67 | 32,869 |
| HA standby | **Price not stated on DO page** — if equal to a node: $122.10 (unverified) | 11,477 (unverified) | Included in Multi-AZ | — |
| DB storage 100 GB | Included | — | gp3 Multi-AZ $0.262/GB = $26.20 | 2,463 |
| Object storage (dumps, photos) | Spaces $5.00 (250 GB) | 470 | S3 (small; not priced) | — |
| **Total (single DB node)** | **$155.90** | **≈ 14,650** | RDS Single-AZ m7g.large $175.20 + gp3 $13.10 + EC2 $42.56 = **$230.86** | **≈ 21,700** |
| **Total (DB with HA)** | **≈ $278 (HA price unverified)** | **≈ 26,130** | **$418.43** | **≈ 39,330** |

### 7.2 Phase 2 (20,000 orders/day)

| Item | DigitalOcean | ₹/mo | AWS Mumbai | ₹/mo |
|---|---|---|---|---|
| App server | Basic 4 vCPU / 8 GB $48 + backups $9.60 | 5,414 | EC2 m7g.xlarge $0.1166/h = $85.12 | 8,001 |
| PostgreSQL | 6 vCPU / 16 GB (290–580 GB incl.) $244.35; HA standby unverified (+$244.35) | 22,969 (+22,969) | RDS db.m7g.xlarge Multi-AZ $0.958/h = $699.34 + gp3 300 GB MA $78.60 | 73,128 |
| Object storage | $5 | 470 | — | — |
| **Total** | **$307 single / ≈ $551 HA (unverified)** | **≈ 28,850 / ≈ 51,820** | **$863** | **≈ 81,130** |

Other official AWS Mumbai figures used: RDS backup storage beyond the free
amount $0.095/GB-month; RDS Proxy $0.017 per vCPU-hour (not needed for one app
instance); data transfer out $0.1093/GB after the free 100 GB (a POS sends
little); ALB $0.0239/h + $0.008/LCU-h (not needed for one instance); RDS
`db.t4g` burstable classes are cheaper (t4g.large Multi-AZ $0.334/h) but the
continuous dashboard load would exhaust CPU credits — not recommended until
R-5 is done.

**Not verified:** DigitalOcean's HA-standby price, whether managed PostgreSQL
is offered in **BLR1 (Bangalore)**, DO plan connection limits, and AWS EBS gp3
price for the app disk. Confirm before ordering.

### 7.3 Recommendation

- **DigitalOcean (Bangalore)** if managed PostgreSQL is available in BLR1:
  about **₹15,000–26,000/month** for Phase 1 (single node vs HA), the simplest
  operations, flat pricing, daily backups with 7-day restore included. Matches
  a single-instance application well.
- **AWS Mumbai** if DO cannot host the database in India, or if the business
  needs AWS-grade compliance and Multi-AZ guarantees: about **₹21,700
  (Single-AZ) to ₹39,300 (Multi-AZ)/month** for Phase 1.
- Either way: **app server and database in the same Indian region**, HA standby
  on the database, and the fixes in §5 first.

---

## 8. Blueprint

```
 tills, tablets, kitchen screen ─┐                    guests' phones (QR)
   (restaurant broadband + 4G)   │                          │
                                 ▼                          ▼
                     ┌──────── HTTPS (Let's Encrypt) ───────────────┐
                     │  Caddy reverse proxy  (only 443 open)          │
                     │  Node POS server — 1 instance, systemd,        │
                     │  restart on failure, health check /api/health  │
                     └──────┬───────────────────────────┬─────────────┘
                 private network, TLS             nightly dump + photos
                            ▼                           ▼
          Managed PostgreSQL 16 (primary + HA standby)   Object storage (versioned,
          daily backups + 7-day point-in-time            90-day lifecycle, encrypted)
          trusted sources: app server only
```

- Region: Bangalore (DO) or Mumbai (AWS). DNS: `pos.<domain>`.
- Database: no public access; trusted-source / security-group rule for the app
  server only; TLS with certificate verification (`sslmode=verify-full`,
  `DB_CA_BUNDLE`); app connects as `pos_app`; migrations 001–004 and 006–010
  as the admin user with `psql -f` (008 and 009 cannot run in a transaction;
  009 needs `pg_trgm`); `pg_stat_statements` on.
- App server: Ubuntu 24.04 LTS, Node 22 LTS, unattended security updates,
  firewall 22 (admin IPs only) / 80 / 443; `NODE_ENV=production`,
  `HOST=127.0.0.1` behind Caddy, `DB_POOL_MAX=20`, rate-limit settings for the
  restaurant's IPs (R-6), website ordering off.
- Observability: uptime check on `/api/health`; alerts on 5xx rate, p95 latency,
  DB CPU > 70 %, storage > 75 %, replication lag, backup job failure; logs
  shipped off the server (30 days).
- Releases: tagged builds; migrations applied before the new code; rollback =
  previous tag + documented migration rollbacks.

### 8.1 Security checklist

- [ ] Database not reachable from the internet; only the app server is a trusted source
- [ ] TLS everywhere: HTTPS for clients, verified TLS to the database
- [ ] Secrets (`JWT_SECRET`, DB password) in a root-only env file or the provider's secret store; never in the repo; rotated on staff turnover of admins
- [ ] `pos_app` is not a superuser (the server refuses otherwise); bills immutable (002)
- [ ] Admin access by SSH key only, from named IPs; provider accounts with 2FA
- [ ] No development accounts (`admin/admin123` etc.); 8+ character passwords
- [ ] Rate limits configured for the restaurant's public IPs (R-6); sign-in protection (F-8) on
- [ ] QR guest sessions (F-9) on; website ordering off until Razorpay is tested live
- [ ] Repository private; dependency audit clean before each release
- [ ] Backups encrypted; restore tested monthly; access to backups limited to owners

### 8.2 Disaster recovery

| Event | Target | Procedure |
|---|---|---|
| App server lost | **RTO 30 min, RPO 0** (data is in the DB) | Rebuild from image / script, restore photos from object storage, point DNS |
| DB primary fails | **RTO minutes, RPO ≈ 0** | Provider fails over to the HA standby automatically; app pool reconnects (observed) |
| Data corruption / bad release | **RPO ≤ 5 min (PITR)** | Point-in-time restore to a new cluster just before the event; switch the app |
| Region / provider outage | **RTO hours, RPO ≤ 24 h** | Restore last nightly dump in another region / provider; keep the runbook and IaC current |
| Restaurant internet down | Billing **stops** in a cloud-only design | 4G backup router mandatory; paper bill pad as last resort |

Quarterly: a full restore drill into a scratch cluster with integrity checks
(gap-free numbering, totals add up), timed against the RTO.

---

## 9. Production acceptance checklist

| # | Check | Pass criterion |
|---|---|---|
| A-1 | Fixes R-1 to R-8 merged with tests | All suites green; no history-dependent query without a bound |
| A-2 | Load test on the real cloud stack with ≥ 2 years of synthetic history | 100 sessions: **0 errors**, till operations **p95 < 300 ms, p99 < 1 s**; history search p95 < 1 s |
| A-3 | Stress at 5× the modelled peak (≈ 250 orders/min) for 30 min | Error rate < 0.1 % (excluding correct 409s); no data errors |
| A-4 | Integrity after A-2/A-3 | Gap-free numbering, 0 duplicates, totals reconcile with the dashboard and export |
| A-5 | DB failover drill during load | Service back within 2 min; no lost or duplicated bills |
| A-6 | Restore drill | Nightly dump and PITR both restored and verified within the RTO |
| A-7 | Restaurant network | Tills behind the restaurant router: no rate-limit refusals during a shift-start sign-in and a busy QR hour |
| A-8 | Printers, kitchen screen, 4G fail-over | DEPLOYMENT_PLAN §8 items that apply to cloud |
| A-9 | Payments | Card/UPI reconciliation for a day; Razorpay live test before website ordering |
| A-10 | Security checklist §8.1 complete | Signed off |
| A-11 | Monitoring and alerts firing in a test | Each alert in §8 triggered once |

---

## 10. Reproducing

Scripts in [`load-test/`](load-test/): `setup-loaddb.cjs` (isolated database),
`loadgen.sql` + `gen-history.cjs` (synthetic history),
`loadtest.mjs` + `run-scenario.sh` + `sampler.ps1` (load runs),
`bench-reads.mjs` (single-request latency). Raw results in
[`load-test/results/`](load-test/results/). The scripts sign in with the
README's local development accounts and must never be pointed at a production
system.
