# Test results — 21 Nov 2026

Every result below was **executed** in this audit. Nothing is copied from
earlier reports. Where a run failed, the failure and its resolution are
shown, not just the final number. Two rounds: **round 1** (audit fixes F-1 to
F-7) and **round 2** (after the management decisions: F-8 sign-in protection,
F-9 QR privacy, migration 007). The final column is round 2.

## Environment

| | |
|---|---|
| Machine | Windows 11, local only (no production or third-party systems touched) |
| Code | `origin/main` `5e33036` in a separate git worktree, branch `audit/pos-stability-and-deployment` |
| Node | 22.14.0 (system) for the server; **22.23.5** (official portable build, checksum verified) for front-end tests — see F-5 |
| Database | PostgreSQL **16.15**, a disposable cluster on `127.0.0.1:55432`; `posdb` (app) and `posdb_test` (suites); migrations 001–007 |
| App connection | Role `pos_app` (random local password), never superuser |
| Server | Compiled (`npm run build`), `NODE_ENV=production`, serving the built front-end; bound to 127.0.0.1; photos from a scratch copy (`ASSETS_DIR`) |
| Browser | Microsoft Edge (Chromium) via Playwright 1.63 |
| Data | The real menu (202 dishes, 55 cafe items), README dev accounts, 12 tables, 3 test bar items |

## Summary

| Check | Command | Baseline (`5e33036`) | Round 1 | **Final (round 2)** |
|---|---|---|---|---|
| Install | `npm ci` (backend, web, db) | OK | OK | OK |
| Backend typecheck | `npx tsc -p . --noEmit` | 0 errors | 0 | **0** |
| Backend lint | `npx eslint src --ext .ts` | 0 problems | 0 | **0** |
| Backend tests | `npm test` (pos/aws/backend) | 232/232 | 243/243 | **265/265** (1,280 s) |
| Front-end lint | `npx oxlint` | 0 errors, 9 warnings | same | **0 errors, 9 warnings** |
| Front-end check | `npm run check` (tsc + vitest + vite build) | Node 22.14: crashed, 0 tests ran (F-5); Node 22.23.5: 194/194 | 197/197 | **200/200**, typecheck and build OK |
| Browser suite | `node e2e/audit.e2e.mjs` on Edge | 55/61 (6 fixture failures, F-6) → 61/61 with fixtures | 61/61 | **61/61** (clean full run) |
| API workflow harness | `node workflow.mjs` (audit script) | 57/64 (1 real defect, 6 harness mistakes) | 64/64 | **64/64** |
| Live security checks | `node live-security.mjs` (audit script) | lockout bug reproduced | — | **5/5** |
| Cancel behaviour | `node cancel.mjs` | defects F-1, F-2 | fixed | **fixed** |
| Database integrity | `node dbcheck.cjs` as `pos_app` | all PASS (8 bills) | all PASS (81) | **all PASS (114 bills)** |
| Migrations 001–007 | fresh database: forward, roll back 007 and 006, re-apply | n/a | 006 OK | **all OK**; 006 rollback refuses while CANCELLED rows exist |
| New tests fail on old code | run against untouched `5e33036` | n/a | 10/11 backend, 2/3 web | **+ 9/13 sign-in, 3/3 privacy** |
| Dependency audit | `npm audit --omit=dev` | 0 / 0 | 0 / 0 | **0 / 0** (no dependency added) |
| Secret scan of the change set | pattern scan of every changed/new file | n/a | n/a | **clean** (only pre-existing dummy test passwords in the e2e suite) |

## Details — round 2

### Backend (`pos/aws/backend`)

```
npx tsc -p . --noEmit     -> 0 errors
npx eslint src --ext .ts  -> 0 problems
npm test                  -> tests 265, pass 265, fail 0 (1,280 s, run alone)
```

New in round 2: `test/login-guard.test.ts` (13), `test/qr-privacy.test.ts`
(9). Updated: `qr-and-export.test.ts`, `qr-guest-status.test.ts` now read
guest orders with the guest session, as the real page does (without it they
correctly get 404/401).

**Sign-in tests (13):** the reported bug (cashier's 6 failures do not lock
the owner out) · colleagues independent · no oracle during a lock · one guess
per lock period, reset on success · counters expire · account protected
across 20 addresses · the owner's success does not reset an attack · spraying
stopped at 30 · one person cannot trip the ceiling · unknown usernames
identical to real ones · deactivated behaviour · 20 parallel guesses → exactly
6 checked · nothing stored in the clear.

**Privacy tests (9):** session is unpredictable, signed and table-bound ·
only its hash is stored · table code alone lists nothing · a later party sees
only its own orders · same phone joins its session · another party's order is
indistinguishable from a missing one · forged or other-table sessions refused
and never adopted · guest payload has no staff ids and never echoes the
session · pre-007 orders unreadable by guests.

**An investigated failure.** One combined run reported database timeouts in
the test harness's `resetDb` step. With a lock watcher running, the same
combination (54 tests) and the sign-in file alone (13) showed **no blocked
session** and no timeout; the timeouts came from two test runs overlapping on
the shared `posdb_test` database, not from the product. The final full suite
ran alone.

### Front-end (`pos/web`, Node 22.23.5)

```
Test Files  14 passed (14)
Tests       200 passed (200)
✓ built
```

New: 3 guest-session tests in `Screens.test.tsx` (session kept per table;
sent with the next order; sent when following the order), mounted on the
app's real `/menu/:token` route.

### Browser suite — 61/61

Clean full run on the round-2 build (Edge, production server): login and
session (7), role routing and API refusals, menu editor, image uploads,
staff lifecycle, food/bar/cafe tills, mixed-table split, stock limit, **QR
order → reception → kitchen → guest progress (now via the guest session)**,
bill history and cancel, dashboard reconciliation, failure handling (×7),
responsive layouts (1366 / 768 / 375 px, 13 screens), accessibility (×4),
printing amounts, price changes mid-shift, price tampering, kitchen never
shows money. Three known soft notes, unchanged.

### Live security checks (production-mode server)

```
PASS 6 wrong cashier passwords lock the cashier only; owner on the same address signs in — cashier 401 ×6 then 429; owner 200
PASS unknown user and wrong password are indistinguishable — 401 "Invalid username or password"
PASS table QR code alone lists nothing; a later party sees only its own order — no session 401
PASS another party's order ref answers 404; the owner's session reads it — 404 / 200
PASS guest session format: 192-bit nonce + HMAC — 76 chars
```

### API workflow harness — 64/64

Auth 10, RBAC 19, billing 5, validation 11, tables 4, QR 8, void 1, reports
2, integrity 1, session 2, headers 1. The two QR checks that read guest
orders now use the guest session; the former "privacy" check, which recorded
the leak, now asserts the fix (token alone → 401; each party sees only its
own orders). Dashboard total equals the sum of non-cancelled bills.

### Database integrity (as `pos_app`, final)

```
PASS pos_app UPDATE/DELETE bills, DELETE audit_log, UPDATE bill_voids, TRUNCATE bills: permission denied
PASS pos_app is not superuser/bypassrls
PASS CAFE 16/16, ALC 30/30, FOOD 68/68 (gap-free)
PASS 114 bills: lines sum to subtotal, line = price×qty, tax = Σ line tax, grand = sub + tax − discount
PASS no FOOD/CAFE bill carries tax
PASS no table marked occupied without an open session
PASS settled sessions link exactly their bills (30 sessions)
PASS no negative stock
```

### Migrations (fresh scratch database, then dropped)

```
forward: 001 002 003 004 005 006 007
after 001-007: CANCELLED allowed = true | guest_session_hash = true
rollback 007: column gone = true
rollback 006: CANCELLED allowed = false
re-apply 006+007: true true
006 rollback with CANCELLED rows refused: "kitchen_tickets has CANCELLED rows; resolve them before rolling back 006"
constraint still allows CANCELLED after the refused rollback: true
```

Also applied twice to `posdb` and `posdb_test` (idempotent); `pos_app` can
read and write the new column.

## Not tested (and why)

| Item | Reason |
|---|---|
| Raspberry Pi 5 / arm64, UPS, RTC, network designs, printers, kitchen screen | No hardware. Required before launch: DEPLOYMENT_PLAN §8 (H-1 to H-13) |
| Card / UPI reconciliation; Razorpay with live keys | Not integrated / switched off. Required: DEPLOYMENT_PLAN P-1 |
| Cloudflare Tunnel and Access | Nothing deployed (instructed) |
| Load on the Pi | Needs the Pi (H-2); the 15 Oct report ran 30 tills on a PC |

## Reproducing this run

1. `git worktree add ../nlfr-pos-audit -b audit/pos-stability-and-deployment origin/main`
2. PostgreSQL 16 on port 55432; create `posdb` + `posdb_test`; role `pos_app`;
   apply migrations 001–007 to both.
3. `npm ci` in `pos/aws/backend`, `pos/web`, `pos/aws/db`; seed with
   `seed-menu.mjs`, `seed-cafe.mjs`, the README dev accounts and tables
   T1–T10, G1, G2.
4. `npm test` (backend; run it alone — the suite truncates `posdb_test`);
   `npm run check` (web, Node ≥ 22.22.2).
5. `npm run build` (backend) and start `node dist/server/index.js` with
   `NODE_ENV=production`, `STATIC_DIR=../../web/dist`, `DATABASE_URL` as
   `pos_app`, and `ASSETS_DIR` pointing at a scratch copy of
   `pos/aws/hosting/assets` (otherwise the photo-upload scenario writes
   `e2e-photo-*.webp` into the repository).
6. Create the bar fixtures listed in `pos/web/e2e/audit.e2e.mjs`, then run
   the suite (on Edge via a `channel: "msedge"` wrapper). Clear
   `auth_throttle` between repeated runs from one address.

---

## Round 3: performance fixes (23 Nov 2026, final build)

| Check | Result |
|---|---|
| Backend suite, as `pos_app` | **281/281** |
| Frontend tests, typecheck, build (Node 22.23.5) | **204/204**, build OK |
| Browser scenarios (Edge) | **61/61** |
| API workflow | **64/64** |
| Live security | **5/5** |
| Kitchen cancel checks | Pass |
| `posdb` integrity | All pass |
| Dependency audit (production) | 0 vulnerabilities, backend and web |
| Migrations 001–010 | Apply, re-run, roll back 010..006, re-apply OK; invalid index refused (run before the last search-only change) |
| Search accuracy vs reference query | All MATCH |
| Dashboard accuracy, including a cancellation that skipped invalidation | All MATCH |
| Full export, 3,660,669 bills | Paise and 18,399 voids match SQL |
| Load database integrity, 3,666,943 bills | 0 bad totals, 0 duplicates, all three series gap-free |
| 50 sessions | 1,722 requests, 0 errors |
| 100 sessions, run 1 | **FAILED: 39 errors (38 HTTP 500)** during a measured 21 s pause of the test machine |
| 100 sessions, run 2 (heartbeat: no pause) | 3,041 requests, 0 errors |
| Stress, 10× pace, 2 min | 11,240 requests, 1,141 orders/min, 0 server errors, 13 correct 409s |

Not tested: real cloud, PgBouncer, failover, 30-minute stress, more than 3.66 M
bills, hardware, payments. Detail: [cloud capacity §0](CLOUD_CAPACITY_AND_DEPLOYMENT.md).
