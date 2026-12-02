# QA test report: Next Level Family Restaurant POS

_Tester (session next-level-family-restaurant-pos-main-11), tasks QA-01, QA-04
and QA-05. Run on 2 Dec 2026 against `main` @ `e91e46a`, then re-run against
`main` @ `cff05a7` after the `qa/regression` merge (section 8). No application
code was changed. All testing was local: no external system was touched._

> **Latest result: M-05 on integrated `main` @ `0edc6e9`** (`qa/regression`
> and `sec/audit` merged; section 9):
>
> - **Backend 375/375 pass**, with 0 skipped (the `app-role` tests included).
> - **e2e 62/62 pass, unmodified**, on the hardened production image.
> - **Smoke 21/21 pass.**
> - Realtime alarms ring end to end across replicas, with the 4 KiB
>   WebSocket frame cap in place.
> - `/api/qr/%6frders` is rate-limited from the same budget as the plain path.
> - **0 console errors. No open product defects.**
>
> **Previous result (`main` @ `cff05a7`):**
>
> - **e2e 62/62 pass, unmodified**, on the production image.
> - **Smoke 21/21 pass.**
> - **T-05, T-06, T-09, T-10 and T-12 are verified fixed** in a real browser at
>   360 and 1440 px.
> - **QA-D3:** a burst of 80 QR orders (4 rounds × 20 tables at once, across both
>   replicas) was all accepted, with gap-free numbering.
> - **D-02, D-03, D-04 and D-05 are confirmed fixed.**
> - **0 console errors. No open product defects.**
>
> The backend suite was deliberately not re-run on `cff05a7`, at the manager's
> request (the machine was overloaded). It is scheduled as the tester's single
> full run on integrated main (M-05). See section 8.

## 1. Summary

| Area | Result | Product defects |
|---|---|---|
| Backend tests (334) | 333 pass, 1 fail | 0. The failure is a stale test fixture (D-01) |
| Web unit tests (251), type checks, lint | all pass; lint has 0 errors and 9 warnings | 0 |
| Browser end-to-end suite (61 specs), on the production image | 49 pass unmodified; 60 of 61 pass once the harness passwords are corrected | 0. All 12 failures come from the test harness (D-02, D-03) or test order |
| Smoke test on the production image, two replicas | 21 of 21 pass | 0. One display problem in the script (D-04) |
| Manual browser pass at 360 and 1440 px | every flow passes | 0 |

**No product defect was found on `main` @ `e91e46a`.** Four test-tooling defects
(D-01 to D-04) are logged in section 6 and assigned to the developer. The fix
for the stale reception board (T-11) holds on the production image, including
across two replicas.

## 2. Environment

- **Source:** a `git archive e91e46a` export in the tester's scratchpad. Nothing
  was installed or built inside the main checkout.
- **Backend test database:** container `tester-pg` (postgres:16-alpine) on
  `127.0.0.1:55437`, database `posdb_test`, with migrations 001 to 012 applied
  (005 skipped, as in `deploy/scripts/migrate.sh`). The app role is `pos_app`.
  The 4 `app-role` tests ran against it through `TEST_APP_DATABASE_URL`.
- **Production image:** `nlpos:tester`, built from the export's `Dockerfile`
  with `docker buildx --load`. It ran from `compose.aws-local.yml` as compose
  project `tester`:
  - two app replicas: A on `127.0.0.1:18091`, B on `127.0.0.1:18092`;
  - `REALTIME_FANOUT=pg`;
  - fresh random secrets, written by `deploy/aws/local/up.sh` and never printed.
  The only change to the compose file was the ports, moved from 18081/18082
  because another agent's stack already held them.
- **Test data, seeded through the API:**
  - the README development accounts, with `cook1234` and `cafe1234`;
  - a deactivated account, `gone`;
  - tables T1 to T10, G1 and G2;
  - the three bar items named in the end-to-end suite's header;
  - the admin password, set to `admin123` for the suite.
- **Browser:** Microsoft Edge, headless, driven through Playwright with the
  `msedge` channel. The bundled Chromium will not start on this machine. The
  end-to-end suite runs unmodified through a launcher that only sets the
  channel.
- **Node and paths:** Node 24.13.1. Web tests run from an uppercase `C:\` path.

## 3. QA-01: baseline suites on `main` @ `e91e46a`

### Backend (`node --test`, 45 files)

| Run | Tests | Pass | Fail |
|---|---|---|---|
| Full suite | 334 | 322 | 12 |
| After the 3 affected files were re-run with the environment corrected | 334 | **333** | **1** |

The 12 failures in the full run:

| Test | Cause | Re-run result |
|---|---|---|
| `menu-card.test.ts`, 10 tests (126 to 131, 133, 134, 136, 137) | Environment: `pos/aws/db` had no `npm ci`, so `seed-menu.mjs` could not load `pg` | 14 of 14 pass |
| `sec-lows-2026-12-01.test.ts:109`, "(c) private keys and certificate bundles are git-ignored" | Environment: `git check-ignore` exits 128 in a folder that is not a git repository | 6 of 6 pass after `git init`; it also passes in the real checkout |
| `reception-board-updates.test.ts:133`, "a website order's acceptance and kitchen progress update the website board on website_orders, without ringing" | **Real failure, reproducible. See D-01** | still fails |

The backend type check (`tsc --noEmit`) and lint (`eslint`) are both clean.

### Web

- `vitest run`: **251 of 251 pass**, in 20 files. The 266 tests expected by the
  developer are on `qa/regression`, which has 21 test files.
- `tsc -b`: clean.
- `oxlint`: 0 errors and 9 warnings. Example warnings:
  `react(only-export-components)` in `DishPhoto.tsx:17`,
  `react(set-state-in-effect)` in `useQuery.ts:40`, and
  `react(preserve-manual-memoization)` in `Billing.tsx:466`.

## 4. QA-04: regression on the production image

### Smoke test (`deploy/aws/local/smoke.mjs`): 21 of 21 pass

The smoke test checked:

- health on both replicas;
- that the Content Security Policy header is set;
- that an unknown photo returns 404;
- bootstrap admin sign-in;
- that real-time fan-out is listening on both replicas;
- staff creation, and that new staff can sign in on the other replica;
- that a bill retried across replicas is created only once;
- QR order to reception, ringing once on the other replica;
- that the kitchen stays silent until the order is accepted;
- that the kitchen then rings exactly once, with no money in its message.

One problem: the "fan-out counters" information lines print `undefined`
(see D-04).

### Browser end-to-end suite (`pos/web/e2e/audit.e2e.mjs`), against replica A

| Run | Specs | Pass | Fail |
|---|---|---|---|
| Unmodified | 61 | 49 | 12 |
| Failed specs re-run from a scratch copy with only the password map on line 36 corrected | 12 re-run | 11 | 0 (1 could not run cleanly here; see below) |

The 12 unmodified failures:

- **9 failed at sign-in** with `login cook -> 401` or `login cafe -> 401`, which
  is defect D-02:
  - login cook, login cafe;
  - authz deep-link, authz API;
  - cafe Save;
  - QR guest flow;
  - responsive;
  - a11y names;
  - kitchen-no-money.
- **2 failed as a knock-on**, because no cafe bill existed: the bill-history
  cafe filter, and "Today at this counter".
- **1 failed on a selector**, "failure: catalog toggle / staff deactivate…",
  which is defect D-03. Its `.stf-card hasText '@cashier'` also matches
  the smoke test's `cashier_968695` account. Accounts cannot be deleted, so this
  spec cannot run cleanly on this stack. Staff deactivation was verified by
  hand instead (section 5).

Re-run detail:

- The QR spec failed again the first time. The suite advances the **first** open
  `TABLE T5` ticket, and run 1 had left an accepted T5 order open when its cook
  sign-in failed. After that leftover ticket was closed, the spec passed.
- The suite depends on test order, as its header warns. Recommendation: give
  the QR spec its own table, or have it advance the ticket that matches its
  own order number.

Screenshots and `results.json`: `e2e-out\` and `e2e-out-rerun\`.

## 5. QA-04: browser pass at 360 and 1440 px (production image)

Every flow below passed at both widths, with **no console errors and no
horizontal scroll**. Amounts were checked by hand against the menu prices and
against the `bills` and `qr_orders` tables.

| Flow | 360 px | 1440 px | What was verified |
|---|---|---|---|
| Sign-in, all 6 roles | pass | pass | admin, manager, cashier and owner land on `/dashboard`; cook on `/kitchen`; cafe on `/cafe` |
| Food till, cash | pass (FOOD-000015) | pass (FOOD-000017) | 2 × Chicken Tikka ₹200 + Veg Roll ₹80 = **₹480.00**, no tax; ₹500 received gives change due **₹20.00**; `print()` called; database `FOOD, 480.00, 0.00, Cash` |
| Food till, card | pass (FOOD-000016) | pass (FOOD-000018) | Dal Fry = **₹100.00**; database `Card` |
| Cafe till, cash | pass (CAFE-000004) | pass (CAFE-000006) | Cold Coffee ₹80 + Fresh Lime Soda ₹50 = **₹130.00**, no tax; database `CAFE, 130.00, 0.00, Cash` |
| Cafe till, card | pass (CAFE-000005) | pass (CAFE-000007) | Cold Coffee = **₹80.00**; database `Card`. The tester's script missed the on-screen confirmation, so this was checked in the database |
| QR guest → reception rings → accept → kitchen rings → status back to the guest | pass (QR-000007) | pass (QR-000008) | See below |
| Manager void | pass (FOOD-000016) | pass (FOOD-000018) | a reason is required; the bill shows "Cancelled by manager … — QA-04 test void. It does not count towards takings." |
| Dashboard totals (owner at 1440, admin at 360) | pass | pass | See below |
| Staff deactivate (covers the end-to-end spec blocked by D-03) | – | pass | the card shows DEACTIVATED, and the user's sign-in returns HTTP 403 |

**QR flow, run across both replicas.** The guest and reception used replica B;
the kitchen used replica A.

- The guest's Place order button showed **₹280.00**. The order stored
  `grand_total 280.00`.
- Reception on B rang, with 6 oscillator calls. The kitchen on A stayed silent
  and did not show the order before it was accepted.
- After Accept on B, the kitchen on A rang, with 7 calls. The kitchen page
  contained no ₹, and reception did not ring again.
- Each kitchen step reached both the guest and reception's board live:
  - the guest: Received > Accepted > Cooking > Ready > Served;
  - reception's board: PREPARING → READY → SERVED.

**This confirms the T-11 fix across replicas** (`REALTIME_FANOUT=pg`).

**Dashboard.** It equals the database, which holds 26 bills that are not voided:

| | Dashboard | Database |
|---|---|---|
| Total | ₹7,220.00 | 7,220.00 |
| Bills | 26 | 26 |
| Average bill | ₹277.69 | 7,220 / 26 = 277.69 |
| Food | ₹4,611.23 | 4,611.23 |
| Bar | ₹2,028.77 | 2,028.77 |
| Cafe | ₹580.00 | 580.00 |
| Cash + Card | ₹7,060.00 + ₹160.00 | 7,220.00 |

The voided ₹100 card bills are correctly left out.

**Screenshots** (`shots\`):

- `qa-login-admin-360-landing.png`, `qa-login-admin-1440-landing.png`
- `qa-food-360-food-settle.png`
- `qa-cafe-360-after.png`
- `qa-qr-guest-360-placed.png`, `qa-qr-guest-360-served.png`
- `qa-qr-reception-*-new.png`, `qa-qr-reception-*-final.png`
- `qa-qr-kitchen-*-ticket.png`
- `qa-void-1440-voided.png`
- `qa-dash-360-dashboard.png`, `qa-dash-1440-dashboard.png`

## 6. Defects

| ID | Severity | Type | Where | Status |
|---|---|---|---|---|
| D-01 | Medium (the CI test run on `main` fails) | Stale test fixture | `pos/aws/backend/test/reception-board-updates.test.ts:133` (payload near line 158) | Assigned to the developer |
| D-02 | Medium (12 end-to-end specs cannot run) | Test harness | `pos/web/e2e/audit.e2e.mjs:36` | Assigned to the developer |
| D-03 | Low | Test harness | `pos/web/e2e/audit.e2e.mjs`, spec "failure: catalog toggle / staff deactivate / table regenerate…" | Assigned to the developer |
| D-04 | Low | Smoke script | `deploy/aws/local/smoke.mjs`, information lines for the fan-out counters | Assigned to the developer |

**D-01. A website-order test fails on `main`.**

- *Steps:* in `pos/aws/backend`, run
  `node --require ts-node/register --test test/reception-board-updates.test.ts`
  against a migrated `posdb_test`.
- *Expected:* `acceptOrderToKitchen` for a paid website order returns 200, and
  the board updates.
- *Actual:* the server returns **409**: "A website order must be paid/confirmed
  before kitchen (is PAYMENT_FAILED)". It fails every time.
- *Cause:* the test's fake Razorpay webhook has no `currency`. Commit
  `a53f0bd` (SEC-L13, 1 Dec) made the webhook accept INR only and updated 13
  other payloads, but missed this test, which was added in `59a1d17` (T-11,
  30 Nov). The product behaves correctly.
- *Fix:* add `currency: "INR"` to the payment entity in the test.

**D-02. The end-to-end suite uses passwords the server rejects.**

- *Steps:* create the README development accounts, then run the suite.
- *Expected:* the cook and cafe accounts sign in.
- *Actual:* line 36 still uses `cook123` and `cafe123`. The README now says
  `cook1234` and `cafe1234`, and the server requires at least 8 characters.
  Every cook and cafe spec fails with 401.

**D-03. A selector in the staff-deactivate spec matches two accounts.**

- *Expected:* the spec deactivates the account `@cashier`.
- *Actual:* a strict-mode violation, because `hasText: '@cashier'` also matches
  any username that starts with "cashier", such as the smoke test's
  `cashier_968695`.
- *Fix:* match the exact handle.

**D-04. The smoke script prints `undefined` for the fan-out counters.**

- *Expected:* the published, received, ignoredOwn and dropped counts.
- *Actual:* every value prints `undefined`, so `/api/realtime/stats` does not
  return the fields the script reads. It is display only; the smoke result is
  unaffected.

**Observations (not defects):**

- The end-to-end suite depends on test order (the first open T5 ticket).
- Web lint shows 9 warnings.
- Re-verification of the earlier findings T-05, T-06, T-09, T-10 and T-12 waits
  for the `qa/regression` merge. Those fixes are not on `main` @ `e91e46a`, so
  they were not tested here.

## 7. Evidence files

All are under
`C:\Users\dell\AppData\Local\Temp\claude\d27a46d9ab5e8d43\5c5ab89a-c444-4b6a-b9b5-e237d09a89ec\scratchpad\qa\`.

| What | Files |
|---|---|
| Backend results | `backend-tests.tap` (full run); `rerun-menu-card.tap`, `rerun-sec-lows-2026-12-01.tap`, `rerun-reception-board-updates.tap` |
| Web results | `web-tests.txt`, `web-tsc.txt`, `web-lint.txt` |
| Backend type check and lint | `backend-tsc.txt`, `backend-lint.txt` |
| Image and smoke test | `image-build.txt`, `smoke.txt` |
| End-to-end suite | `e2e-run.txt`, `e2e-rerun.txt`; `e2e-out\`, `e2e-out-rerun\` |
| Browser pass | `browser-run.txt`, `browser-qr.txt`; `shots\` |

## 8. Re-run on `main` @ `cff05a7` (after the `qa/regression` merge)

**Environment.** This is the same as section 2, with these differences:

- a fresh `git archive cff05a7` export, at `…\scratchpad\qa2\src`;
- the old `tester` stack torn down with its volumes, and `nlpos:tester` rebuilt
  from the new export;
- `compose -p tester` with replica A on 18091 and replica B on 18092;
- the same seeding through the API.

**Backend.** Not run, at the manager's request (the machine was overloaded,
and Security's full run was in progress). For reference, the developer reports
368 tests on this code: 367 pass, plus 1 load test that is flaky and passes
when run alone. That is not the tester's evidence. The tester's own full run
is scheduled for integrated main (M-05).

### 8.1 Suites on the production image

| Suite | Result | Notes |
|---|---|---|
| Smoke test (`deploy/aws/local/smoke.mjs`) | **21 of 21 pass** | **D-04 fixed.** The counters now print real values: replica A published=3, ignoredOwn=3; replica B received=3; dropped=0 and reconnects=0 on both |
| e2e (`pos/web/e2e/audit.e2e.mjs`), **unmodified** | **62 of 62 pass**, 0 failed | **D-02 fixed** (cook and cafe sign in with 8+ character passwords). **D-03 fixed** (the staff spec passes alongside the smoke test's `cashier_*` account). **D-05 fixed** (the QR spec advances its own ticket). It matches the developer's count of 62 |

### 8.2 Earlier findings re-verified in the browser (Edge, 360 and 1440 px)

| Finding | Result | Evidence |
|---|---|---|
| **T-05**: a short cash payment must not save | **Fixed** at both widths | Settle ₹480 in Cash: **received 400 shows "Short by ₹80.00", with Save and Save & print both disabled**. 479.99 also disables both. A blank amount (meaning exact) or 480 enables them. Switching to Card enables them even with a short cash entry still typed in |
| **T-06**: alcohol GST on the post-discount value | **Fixed** at both widths. Bills FOOD-000015 and ALC-000006 (360 px), FOOD-000016 and ALC-000007 (1440 px) | Mixed table: Chicken Tikka ₹200 + Veg Roll ₹80 on the food till, Kingfisher ₹250 × 2 on the bar till, ₹100 discount. The panel reads subtotal ₹780.00, **Tax ₹78.46**, discount −₹100.00, total ₹758.46. The preview and the database agree: **FOOD 280.00 − 35.90 = 244.10, tax 0. ALC 500.00 − 64.10 + 78.46 = 514.36**. The ALC line stores `discount 64.1`, `taxableValue 435.9` and `taxAmount 78.46` (18% × 435.90 = 78.462, rounded to 78.46). This is exactly the ₹78.46 expected in T-06 |
| **T-09**: admin navigation at 360 px | **Fixed** | The phone bar holds 5 tabs (Home, Food, Bar, Cafe, **More**), and `scrollWidth` 360 equals `clientWidth` 360, so nothing is cut off. Every tab is ≥ 68 × 62 px. More opens a sheet with QR orders, Kitchen, Bill history, Menu, Tables & QR, Staff and Audit log. Staff and Audit open from it, and More is marked current while on them. Screenshot `rv-nav-360-staff.png` |
| **T-10**: the password field's name | **Fixed** at both widths | The field is found by the exact label "Password" (1 match). The show/hide control is a separate button named "Show password", outside the label, with `aria-pressed` and `aria-controls`. Toggling it changes the field to `type=text` |
| **T-12**: the guest cart shows alcohol tax | **Fixed** at both widths | The T7 and T8 carts (Chicken Tikka ₹200 + Kingfisher ₹250) show **subtotal ₹450.00, "Tax on alcohol ₹45.00", total ₹495.00**, and the button reads "Place order · ₹495.00". The stored orders QR-000003 and QR-000004 hold `450.00, 45.00, 495.00`, so cart = button = database. Screenshots `rv-t12-*-cart.png` |
| **QA-D3**: a burst of QR orders must not be refused | **Fixed** | 20 new tables (B1–B20) each placed an order at the same moment, half to replica A and half to B (827 ms): **201 × 20**. Repeated 3 more rounds: **201 × 20** each time, so 80 of 80 accepted. QR numbers 1–84 are gap-free with no duplicates |

There were **0 console errors**, page errors or failed requests across all
re-verification sessions.

**Also observed.** The audit log now records `table.create` and
`category.create`, so T-08 holds. One test-data leftover, not a defect: a
first, interrupted T-06 attempt left table T1 open with two food lines in the
test stack.

### 8.3 Status of defects

| ID | Status on `cff05a7` |
|---|---|
| D-01 (stale webhook fixture) | Fixed in `5d35ddf`. Not re-run by the tester (the backend was skipped); the developer reports it green |
| D-02 (e2e passwords) | **Fixed, verified** (e2e 62/62) |
| D-03 (`@cashier` selector) | **Fixed, verified** |
| D-04 (smoke counters printed `undefined`) | **Fixed, verified** |
| D-05 (QR spec took the first T5 ticket) | **Fixed, verified** |

### 8.4 Evidence

Everything is under
`C:\Users\dell\AppData\Local\Temp\claude\d27a46d9ab5e8d43\5c5ab89a-c444-4b6a-b9b5-e237d09a89ec\scratchpad\qa2\`:

| What | Files |
|---|---|
| Image build and smoke test | `image-build.txt`, `smoke.txt` |
| e2e suite | `e2e-run.txt`, `e2e-out\` |
| Browser re-verification | `reverify-run.txt` (T-10, T-09, T-05 at 360), `reverify-run2.txt` (T-06, T-12, T-05 at 1440, QA-D3) |
| Screenshots | `shots\` |

## 9. M-05: full regression on integrated `main` @ `0edc6e9`

`0edc6e9` is the merge of `sec/audit` (SEC-04 and SEC-05) on top of the
`qa/regression` merge. This is the single full backend run allowed on the
integrated build. The backend suite ran alone on the machine, before the image
was rebuilt, so that load would not cause false failures.

**Environment.** This is the same as section 2, with these differences:

- a fresh `git archive 0edc6e9` export, at `…\scratchpad\qa3\src`;
- `posdb_test` on `tester-pg` (55437) dropped and re-created, then migrations
  001 to 012 applied, with 005 skipped;
- `TEST_APP_DATABASE_URL` set, so the `app-role` tests run against `pos_app`;
- the `tester` stack torn down with its volumes, `nlpos:tester` rebuilt from the
  export, and the stack re-seeded through the API.

### 9.1 Results

| Suite | Result | Notes |
|---|---|---|
| **Backend** (`node --test`, 51 files) | **375 tests: 375 pass, 0 fail, 0 skipped, 0 todo**, in 40.5 min | `app-role` ran as `pos_app` and passed. The known flaky test (counters-concurrency `nextNumber`) **did not fail**, so nothing needed a re-run. Exit code 0. Log: `backend-tests.tap` |
| **Image build** | pass | The migrate job's checks all pass: no `pos_app` privilege on `schema_migrations`, no invalid indexes, `pg_trgm`, 21 tables, `pos_app` cannot UPDATE or DELETE bills and is not a superuser |
| **Image hardening** (SEC-05-M1) | **npm, npx, corepack, yarn and pnpm are all absent.** Runs as `uid=1000(node)` | Observation (low): `apt`, `apt-get` and `dpkg` are still present. The commit is titled "no package managers at runtime", but its body and the Security report scope the change to the Node package managers, which were the source of every Node finding in the scan. As uid 1000 on a read-only root filesystem, apt cannot install anything. A wording note, not a defect. Evidence: `image-check.txt` |
| **Smoke test** (`deploy/aws/local/smoke.mjs`) | **21 of 21 pass** | The cross-replica alarms ring exactly once each, with no money in the kitchen message. The counters: A published 3 and ignoredOwn 3; B received 3; dropped 0 |
| **e2e** (`pos/web/e2e/audit.e2e.mjs`), **unmodified** | **62 of 62 pass** | This includes the QR guest → reception → kitchen → guest spec, the WebSocket offline-banner spec and the kitchen-never-shows-money spec |

### 9.2 Realtime with the 4 KiB WebSocket frame cap (SEC-05-H1)

| Check | Result |
|---|---|
| A signed-in cashier sends a **1 KiB** frame | The connection stays open |
| Sends a **5 KiB** frame (replica A) | Closed, **code 1009** (message too big) |
| Sends a **64 KiB** frame (replica B) | Closed, **code 1009** |
| A fresh socket on B after the cap test, with a QR order placed through A | Received `live_orders:qr_order.created`, so the cross-replica alarm works |
| **Browser, 360 and 1440 px**: guest and reception on B, kitchen on A (QR-000029 and QR-000030) | Reception rings (6 oscillator calls) while the kitchen stays silent and shows nothing. After Accept on B, the kitchen on A rings (7 calls), shows no ₹, and reception does not ring again. Kitchen steps reach the guest (Received > Accepted > Cooking > Ready > Served) and the reception board (PREPARING → READY → SERVED) live. The database holds ACCEPTED / DONE / ₹280.00. **0 console errors, 0 horizontal overflow** |

### 9.3 Spot check: rate limits see the decoded path (SEC-04-H2)

Each run sent 13 QR orders to one table on replica A. The per-table limit,
`RATE_QR_ORDER_TABLE_PER_MIN`, defaults to 10.

| Path | Status codes for the 13 requests |
|---|---|
| `/api/qr/orders` (plain, table G2) | 201 × 10, then **429 × 3** |
| `/api/qr/%6frders` (table T9) | 404 × 10, then **429 × 3** |
| `/api/%71r/orders` (table T10) | 404 × 10, then **429 × 3** |
| `/api/qr/orders/` (trailing slash, table T6) | 201 × 10, then **429 × 3** |
| **Plain and encoded alternating on one table** (T5) | plain 201 / encoded 404, alternating, for 10 requests, then **429** from the 11th, for both forms |

**Result: pass.** An encoded path counts against the **same** per-table
budget as the plain path and gets 429 after the limit, so encoding cannot be
used to double the allowance.

Note for Security: the encoded forms are now answered with **404**. They don't
reach the handler; before SEC-04-H2 they did. That is the safer outcome, but
`SECURITY_AUDIT_REPORT.md` should say so explicitly. The 404s still use up
rate-limit budget, as intended.

### 9.4 Defects

There are **no new defects.** One low wording note: the SEC-05-M1 commit title
says "no package managers", while apt and dpkg remain (9.1).

### 9.5 Evidence

Everything is under
`C:\Users\dell\AppData\Local\Temp\claude\d27a46d9ab5e8d43\5c5ab89a-c444-4b6a-b9b5-e237d09a89ec\scratchpad\qa3\`:

| What | Files |
|---|---|
| Backend | `backend-tests.tap` |
| Image | `image-build.txt`, `image-check.txt` |
| Smoke test | `smoke.txt` |
| e2e suite | `e2e-run.txt`, `e2e-out\` |
| WebSocket and rate-limit spot checks | `spot-run.txt` |
| Browser alarm flow | `browser-qr.txt`, `shots\` |
