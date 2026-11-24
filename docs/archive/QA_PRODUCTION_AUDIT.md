> **ARCHIVED, 24 Nov 2026. Historical record only.** Its "ready with conditions" verdict is superseded: the system is not production-ready until the cloud, hardware and payment checks in docs/audit/ pass. It does not
> describe the current system or how to install it; see [the archive index](README.md)
> and the repository [README](../../README.md).

# QA & Production Audit — Next Level POS

**Audit date:** 27–28 Sep 2026; handover pass 14–16 Oct 2026 (§6); re-test and
security pass 12 Nov 2026 (§7)
**Branch:** `main`
**Scope:** the whole repository, covering the self-hosted POS server
(`pos/aws/backend`), the database schema and migrations (`pos/aws/db`), the
React staff and guest app (`pos/web`), and the deployment documentation.
`pos/aws/infra` (AWS CDK) and `design/` were reviewed for risk only; neither is
deployed.

## Verdict: **READY WITH CONDITIONS** (phase 1: in-restaurant POS)

After the fixes below (and the handover pass in §6: backend 220/220 as
superuser and as `pos_app`, web 187/187, Playwright 61/61, 0 errors under a
30-till load test), no Critical or High issue is open. The two Medium items
still open are not code: M-26 (put the tills on a staff-only network) and M-27
(only matters once website ordering is switched on). Every reproduced
defect is either fixed with a regression test or listed under
[Open issues](#4-open-issues-and-risks) with the decision it needs.

**Conditions before the first real service:**
1. **Install exactly as in `DEPLOYMENT_GUIDE.md`.** That means all four
   migrations, connecting as `pos_app`, a fresh `JWT_SECRET`, and a first admin
   created with the documented procedure. No development account may exist on
   the Pi.
2. **First install on the Pi 5 itself:** confirm `sharp` loads (upload one dish
   photo) and walk the floor checklist in guide §8. Nothing has run on arm64
   yet.
3. **Print one food, one bar and one cafe receipt on the real 80 mm printer**
   (see `pos/PRINTING.md`).
4. **Keep website ordering switched off** (`WEBSITE_ORDERS_ENABLED` unset). It
   has never been used with live Razorpay keys.
5. **Put the tills on a staff-only network.** Staff traffic to the Pi is plain
   HTTP.
6. **Confirm the nightly backup works**, and restore it once into a spare
   database.

**Summary of findings:**

| Severity | Found | Fixed | Open |
|---|---|---|---|
| Critical | 1 | 1 | 0 |
| High | 13 (+2 in §6) | 13 (4 of them by corrected documentation) (+2 in §6) | 0 |
| Medium | 29 (+8 in §6) | 27 (+8 in §6) | 2: M-26 (network) and M-27 (website ordering only). O-2 remains an optional owner preference. |
| Low | 37 (+2 in §6) | 12 (+2 in §6) | 25 (hygiene, UX and a11y polish, history cleanup; several only matter once website ordering is on) |

**Four lines of work.** Work was split across parallel audits: backend/API/DB,
security, frontend/Playwright, and deployment. The lead folded the results
together and fixed what fell between them. A separate Claude session (b1)
working on the same tree independently fixed five UI and printing issues; they
are included here, credited, and not double-counted. A WIP commit
(`42f4779`) was made by that session partway through and pushed, at the
owner's request, to the `pos-phase1-ui-and-fixes` branch on GitHub; the
finished audit is committed on top of it. Nothing has been merged to `main`
or deployed.

---

## 1. How it was tested

| What | How | Result |
|---|---|---|
| Backend unit + integration suite | `npm test` against a real PostgreSQL 17 (no DB mocks; real HTTP listener and WebSockets), as the **superuser** | **199/199** (§1.1) |
| Same suite **as `pos_app`** | `TEST_DATABASE_URL=pos_app… TEST_ADMIN_DATABASE_URL=postgres…` (new mode). This is the only way the suite can see privilege bugs such as C-1. | **199/199** (§1.1) |
| Backend typecheck / lint | `tsc --noEmit`, `eslint` | clean / clean |
| Frontend | `npm run check` (tsc + vitest + vite build), `oxlint` | 185/185 tests, build OK; 0 lint errors, 2 warnings |
| End-to-end browser | Playwright (Chromium, headless), `pos/web/e2e/audit.e2e.mjs`. 55 scenarios against a freshly seeded DB and a production-like server (as `pos_app`, website ordering off, production rate limits). Console, page errors and failed requests captured on every page. | **54/55 pass.** The one failure is O-1, a business decision, not a regression. |
| Security, live | Reproduced against a running server: JWT forgery (alg=none, wrong secret, expired, no exp), the 41-action × 6-role matrix, IDOR on tables, QR orders and bills, SQL injection probes on every parameter, stored XSS, CSV injection, upload abuse (SVG, fake PNG, oversize), path traversal, WebSocket channel isolation, webhook signature and replay, rate limits, header audit | findings in §3 |
| Dependencies | `npm audit --omit=dev` in all four packages | backend 0, web 0, infra 0, db 8 moderate (see L-20) |
| Secrets | current tree + full git history | no live secrets; see L-18, L-19 |
| Deployment | fresh DB → migrations → seed → `tsc` build → `node dist/server/index.js` as `pos_app`; health, SPA routing, static caching, DB down at boot and mid-run, missing or short `JWT_SECRET`, superuser refusal, `pg_dump -Fc` / `pg_restore` round trip | findings in §3 |
| Performance | payload sizes and latency measured on the live server before and after | §2 |

### 1.1 Final regression run

| Suite | Result |
|---|---|
| Backend, superuser | **199/199** passing (baseline before the audit: 152 pass / 2 fail) |
| Backend, as `pos_app` | **199/199** passing (before the fixes: 11 failures, all from C-1) |
| Backend `tsc` / `eslint` | clean / clean (baseline had 2 lint errors: the 0x08 regexes in H-2) |
| Frontend `npm run check` | 14 files, **185/185** passing; build OK |
| Playwright | **54/55** (O-1 only) |

**Test environment:** Windows 11, Node 24.13, PostgreSQL 17 in a disposable
local cluster. **Production** is a Pi 5 with Node 22 and PostgreSQL 16, so the
difference between the two is itself a remaining risk (R-1).

---

## 2. Performance (loading and responsiveness)

Measured on the running server before and after the changes:

| What a device downloads | Before | After |
|---|---|---|
| App bundle (JS), every load | 397 KB, uncompressed, **`max-age=0`**, so it was revalidated on every load | **103 KB** (Brotli, pre-compressed at build time), **cached for a year, immutable** |
| Stylesheet | 74 KB | 12 KB |
| All 195 dish photos (till grid / guest menu) | 11.6 MB (800–960 px originals) | **3.8 MB** (480 px copies) |
| Till menu data (`listCatalogItems`) | 69 KB | **4.6 KB** |
| Guest QR menu data | 42 KB | **4.4 KB** |
| Logo (drawn at 40–104 px) | 396 KB | 32 KB |
| Server time per request | 3–20 ms | unchanged (it was already fast) |

What changed:
- **Thumbnails** (`server/thumbnails.ts`, `components/DishPhoto.tsx`). Made on
  first request and cached on disk, so seeded photos, uploads and restored
  backups all get one with no build step. Filenames are validated strictly (no
  path traversal, tested), and the screen falls back to the original if a
  thumbnail ever fails.
- **Photo size hints.** Photos now reserve their space (`width`/`height`), so
  the grid does not jump while they load. They are lazy-loaded and decoded
  asynchronously.
- **Pre-compressed static files** (`vite.config.ts` plugin, `preCompressed` in
  the server) and correct cache headers: hashed files are immutable,
  `index.html` is `no-cache`.
- **JSON compression** (`server/compress.ts`) for responses over 1 KB, using
  Node's own zlib with no new dependency.
- **Stale bundles.** A request for a bundle from an older build now gets a
  clean **404** instead of the HTML page. Before, it produced a blank screen and
  a MIME error after a rebuild.

---

## 3. Findings

**Status key:** **Fixed** means fixed and covered by a regression test unless
the entry says otherwise. **Doc** means fixed by the deployment guide. **Open**
is listed in §4. IDs in brackets are the source audit's own
(BE = backend, SEC = security, DEP = deployment, b1 = the other session).

### Critical

| ID | Finding | Evidence | Status |
|---|---|---|---|
| C-1 [BE-1, DEP-1, SEC-3] | **The Razorpay webhook failed on every call in production**, so no website order could ever be confirmed as paid. `paymentWebhook.ts` did `SELECT … FOR UPDATE` on `website_payments`, which needs the UPDATE privilege that `002_privileges.sql` deliberately revokes from `pos_app`. The tests connected as the superuser and could not see it. | A correctly signed `payment.captured` returned `500 permission denied for table website_payments` (42501) and the order stayed `PENDING_PAYMENT`. The whole suite run as `pos_app` failed 11 tests, all from this. | **Fixed.** Plain SELECT; concurrent deliveries are serialised by the existing row lock on the order. Tests run as `pos_app`: single, redelivered, and 3 concurrent deliveries confirm exactly once. **Also moot for phase 1:** website ordering is now closed (§5 of the guide). |

### High

| ID | Finding | Evidence | Status |
|---|---|---|---|
| H-1 | **The front-end did not build.** `Cafe.tsx:220` passed `settle` to `onRetry` without its argument (introduced in `7ed3810`). | `npm run check` gave TS2322. | **Fixed.** A retry also now repeats the operator's "Save & print" choice. |
| H-2 | **CSV export and bill-history type/date filters failed** with a SQL error. The source contained literal backspace bytes (0x08) where the regex `\b` was intended, so the column prefixing never matched and Postgres saw an ambiguous `date_key`. | Backend test `CSV export …` failed with `column reference "date_key" is ambiguous`; eslint `no-control-regex` at `queries.ts:188` and `exportReport.ts:96`. | **Fixed.** Repo scanned for any other 0x08 bytes: none. |
| H-3 [SEC-2] | **The kitchen login could read money and customer data.** Today's sales totals via `dashboard/getRollingStats`; open tables' customer names, phones and totals via `listTables` and `getTableSession`. This breaks the rule that the kitchen never sees money. | A kitchen token got `200 {foodSales:500,totalSales:520}` and customer name, phone and `grand_total` from `listTables`. | **Fixed.** `DASHBOARD_ROLES` and `BILLING_ROLES` enforced; role-matrix tests. |
| H-4 [SEC-1, DEP-7] | **The login lockout could be bypassed** by setting `X-Forwarded-For` (`trustProxy: true`). | 30 wrong passwords with a rotating XFF header all got 401 and never 429. | **Fixed.** Loopback-only trust (`TRUST_PROXY`); login keyed on `req.ip`. |
| H-5 [BE-3, SEC-6] | **QR orders trusted the guest's `kind`.** A beer sent as "food" paid no 18% tax and landed on the FOOD bill series; cafe items could be ordered at a table. | Alcohol item with `kind:"food"` returned 201 with tax 0. | **Fixed.** The kind comes from the catalog; cafe items are refused. |
| H-6 [BE-4, SEC-13] | **`saveTableSession` could rewrite an already-settled table**, tax food, accept negative prices, and 500 on a missing id. | Settle, then save, returned 200 with items replaced; price −500 was accepted. | **Fixed.** Validation, a row lock, 409 if not open, food tax forced to 0. |
| H-7 [BE-2, DEP-4] | **Re-running `002_privileges.sql` (as `003`'s error text advises) made cancelled-bill records editable again.** | After a re-run, `has_table_privilege(pos_app, bill_voids, UPDATE)` was `t`. | **Fixed.** 002 re-revokes; tested by re-running it. |
| H-8 [b1] | **Every dialog opened far below the screen after scrolling**: settle, new item, staff, tables, cafe bill. A filled `transform` animation on `<main>` trapped `position: fixed`. | Playwright at 1917×1017, 1366×768 and 390×844, scrolled to Y=2500. | **Fixed** (by b1); 34/34 checks. |
| H-9 [DEP-3] | **The setup documents listed only migrations 001–002 or 001–003.** Without 003, sign-out and revocation break; without 004, bill history and the dashboard break. | Confirmed in `RUN-ON-PI.md`, `README-POS.md`, `README.md` and `test/_env.ts`. | **Doc.** The guide lists all four; banners were added to the old documents and 004 to the README. |
| H-10 [DEP-2] | **No way to create the first user.** The documents promise seeded dev accounts, but nothing seeds them. | A fresh DB has 0 users. | **Doc.** Guide §7.1 gives a verified first-admin procedure. |
| H-11 [DEP-5] | **The documented Linux backup silently writes empty files.** Root cron plus `pg_dump -U pos_app` fails peer auth, and the `\| gzip` hides the failure. | Reproduced: 20-byte "backups". | **Doc.** Guide §9 script fails loudly, verifies the dump, and backs up photos; the dump/restore round trip was verified. |
| H-12 [DEP-6] | **The documented Cloudflare Tunnel forwards the whole POS to the internet**: staff login, the staff API, the live order feed and CSV export. | `RUN-ON-PI.md` §2.3 ingress has no path rules. | **Doc.** Phase 1 needs no tunnel; guide §10 gives a path allowlist. |
| H-13 [DEP-13] | **Nothing stopped the app running as a Postgres superuser**, which silently voids bill immutability. | Code review, then verified by the new check. | **Fixed.** The server refuses to start as a superuser (verified: exits 1 with a clear message; normal as `pos_app`). |

### Medium

| ID | Finding | Status |
|---|---|---|
| M-1 [SEC-4] | WebSocket skipped the sign-out cutoff, and open sockets were never re-checked after logout, deactivation or a role change. | Fixed: handshake uses the same checks; a 15 s sweep closes stale sockets. |
| M-2 [SEC-5] | The cafe-billing role could list and read food and bar bills, including customer data. | Fixed: CAFE only (403 / 404). |
| M-3 [SEC-7] | No rate limits on public routes; 60 QR orders a second all rang reception. | Fixed: per-IP limits, tunable. |
| M-4 [SEC-8, DEP-18] | The default error handler sent Postgres messages and SQLSTATE codes to anonymous callers. | Fixed: generic 5xx, details go to the log. |
| M-5 [SEC-9] | Every staff API route read up to 20 MB before checking auth. | Fixed: auth runs before the body; 2 MB cap (20 MB for photo upload only). |
| M-6 [SEC-10, DEP-8] | Session JWTs were written to the request log (`/ws?token=…`). | Fixed: redacted. |
| M-7 [SEC-11] | No CSP, X-Frame-Options, nosniff or Referrer-Policy; the QR token sits in the URL. | Fixed: headers added, HSTS on HTTPS requests. |
| M-8 [SEC-12, DEP-12] | Server started without `JWT_SECRET` (health 200, every login 500) and with mock payments in production. | Fixed: refuses to start; payment checks apply only when website ordering is on. |
| M-9 [BE-5] | A counter FOOD bill honoured a client-sent `tax_percent`, breaking the "only alcohol is taxed" rule. | Fixed. |
| M-10 [BE-6] | A guest retrying after a declined card had the money captured but the order stuck at PAYMENT_FAILED. | Fixed. |
| M-11 [BE-7] | Junk `limit`/`offset` gave a 500; history pages loaded every earlier row into memory. | Fixed: clamped and paged in SQL. |
| M-12 [BE-8] | After midnight the dashboard showed yesterday's takings as "today" until the first bill. | Fixed. |
| M-13 [b1] | Receipts printed on Letter/A4 (`@page { size: 80mm auto }` is invalid CSS), which feeds ~20 cm of blank thermal paper per bill. | Fixed by b1: each receipt gets its own 80 mm page; verified via PDF page sizes. |
| M-14 [b1] | Reprinting a **cancelled** bill printed a normal, valid-looking receipt. | Fixed by b1: prints DUPLICATE, or CANCELLED — NOT A VALID BILL. |
| M-15 (Playwright) | **The guest's order status stuck at "Accepted"** while the kitchen cooked, readied and served it. The kitchen writes `kitchen_status`; the guest view read only `status`. | Fixed (`qrApi.ts guestStatus`); DB showed `ACCEPTED \| DONE`; test fails without the fix. |
| M-16 (Playwright) | **Bill-history search found nothing for a two-word name** ("Ravi Kumar"), and **phone search never worked**, although the box says "bill no, name or phone". | Fixed: every word must match, plus phone digits; `bill-search.test.ts`. |
| M-17 (Playwright) | **The cafe counter's "today" total included cancelled bills** (showed ₹200 when ₹160 was taken) and put sales between 00:00 and 05:30 IST on the previous day (UTC slicing). | Fixed; vitest. |
| M-18 (Playwright) | **A dish switched off in the menu editor vanished from the editor**, so it could not be switched back on without SQL. The editor shared the tills' active-only list. | Fixed: `include_inactive` for admin/manager only; tills unchanged; `catalog-editor.test.ts`. |
| M-19 (perf) | Heavy dish photos, uncompressed and uncached bundle, uncompressed JSON (§2). | Fixed. |
| M-20 [DEP-11] | After a front-end rebuild a stale tab got HTML for its JS: a blank screen. | Fixed (404 for missing assets); the guide requires a restart on deploy. |
| M-21 [DEP-10] | Photo uploads were written into the git checkout, so they were not backed up and could clash with `git pull`. The Playwright uploads landed there too. | Doc: `ASSETS_DIR=/var/lib/pos/assets` plus backup in the guide. The test photos were removed. |
| M-22 [DEP-14] | Node version not pinned (`engines` / `.nvmrc`); the toolchain needs ≥ 22.12. | **Fixed (handover):** `engines: node >=22.12` in both packages and `.nvmrc` = 22. |
| M-23 [BE-4] | Table-session prices and bar `tax_rate` come from the till, not the catalog (inherited Flask behaviour; staff-only). | **Fixed (handover, HO-2):** every line is priced from the catalog on the server. |
| M-24 | **Bar stock is floored at 0 rather than refusing an over-sale**, so the server accepts selling 3 of 2 (the till UI already caps quantity at stock). | **Decided and fixed (handover, HO-8):** an over-sale is accepted and audited as `stock.oversold`. |
| M-25 [BE] | A percentage discount on bar and mixed bills is computed on subtotal + tax, while the server caps discount at subtotal, so any discount above about 84.7% at 18% tax is refused with 422. | **Mitigated (handover, HO-9):** the till says so before Settle. Applying a percentage before tax remains an owner preference (O-2). |
| M-26 [DEP-9] | Staff traffic to the Pi is plain HTTP on the shared restaurant network. | **Open** (O-3): network separation or LAN TLS. |
| M-27 | `idempotency.ts` points to a reaper script that does not exist; `website_order_idempotency` grows without limit. | **Open** (O-4); harmless while website ordering is off. |
| M-28 | Website ordering and Razorpay were live-reachable although unused. | **Fixed** by the user's decision: server-side switch, off by default; staff board API closed; tests keep the feature covered. |
| M-29 | `/api/auth/me` returned a different user shape than login (no `id`, no `full_name`). After any page reload the Staff screen lost its "You" marker and enabled Deactivate on the admin's own account (the server still refused). | Fixed; e2e test. |

### Low

| ID | Finding | Status |
|---|---|---|
| L-1 [SEC-14] | CSV: a bare `\r` was not quoted, so a row could split into a new formula cell. | Fixed. |
| L-2 [SEC-15] | Deactivated accounts were revealed without a password; timing leaked which usernames exist. | Fixed. |
| L-3 [SEC-16] | A token without `exp` never expired (still needs the secret to forge). | Fixed. |
| L-4 [SEC-17] | SVG accepted as a dish photo when sent without a `data:` prefix (output was always webp). | Fixed: format checked from the bytes. |
| L-5 [BE-9] | Huge amounts caused a 500 numeric overflow. | Fixed: amount ceiling. |
| L-6 [BE-10] | Malformed JSON or a `null` line on the public QR endpoint gave a 500. | Fixed: 400. |
| L-7 [BE-11] | An unknown catalog status hit the CHECK constraint (500). | Fixed: 422. |
| L-8 [BE-12] | `updateStaff` could deactivate yourself, bypassing the guard (found by reading the code). | Fixed. |
| L-9 [BE-13] | Website `date_key` ignored `RESTAURANT_TZ`. | Fixed. |
| L-10 [b1] | Cafe screen layout and naming ("Cafe billing"). | Fixed by b1. |
| L-11 | Old deployment documents contradict the current system (Flask/Firebase-era `HARDENING.md`, AWS `DEPLOY.md`, `MIGRATION-STATUS.md`). | Partly: banners point to the guide; archiving is open. |
| L-12 | Catalog accepts a zero price and duplicate dish names in the same list. | Open (zero may be intentional for complimentary items). |
| L-13 | Settle shows "₹0.00" for a discount above the total instead of flagging it before submit (the server refuses correctly). | Open, UX. |
| L-14 | Opening a table just to look at it marks it occupied, and there is no "close empty table" control. | Open, UX. |
| L-15 | A staff-save refusal is shown behind the open dialog, not inside it. | Open, UX. |
| L-16 | A11y: no `<h1>` on Dashboard or Kitchen; the photo-drop control's accessible name is its entire label text. | Open. |
| L-17 | SEO/privacy: the tokenised guest menu uses the staff-facing title and has no `noindex`. | Open. |
| L-18 [DEP-20] | Git history contains an old SQLite DB with 2 staff password hashes (Flask era; removed in `d06bedb`). | Open: treat those passwords as leaked and never reuse them; optionally rewrite history. |
| L-19 [SEC-19] | A Firebase web API key in history (public by design). | Open: restrict or delete it in GCP if the project still exists. |
| L-20 | `npm audit`: 8 moderate (`uuid` via `firebase-admin`) in `pos/aws/db`, used only by the old Firestore migration script. | Open: remove `firebase-admin` from that package. |
| L-21 | No CSV export button in the UI (API only); a cafe-only export is refused (400). | Open, feature gap. |
| L-22 [DEP-15] | `sharp` is loaded at start-up, so a missing arm64 binary stops the whole server. | Open (R-1): lazy-load it, or smoke-test on the Pi. |
| L-23 [DEP-16] | Receipts use the terminal's clock; correctness depends on NTP and the Pi's RTC. | Doc (guide §1). |
| L-24 [DEP-17] | Every request is logged at info, with no `LOG_LEVEL`. | Doc (journald cap); option open. |
| L-25 [DEP-19] | No `.gitattributes`; CRLF working copies on Windows. | Open. |
| L-26 [DEP-21] | Unused AWS CDK track; `cdk deploy` would create billable resources. | Banner added; removal open. |
| L-27 [SEC-18] | Website order refs are sequential (enumerable with the API key). | Open; moot while website ordering is off. |
| L-28 | Weak password policy (6 characters minimum, per-IP lockout only). | Open (R-5). |
| L-29 | Two admins demoting each other at the same instant could leave zero admins (no transaction; theoretical). | Open. |
| L-30 | `createBill` with a bogus table id returns 500 instead of 422. | Open. |
| L-31 | Renaming a table does not update its open session's label. | Open. |
| L-32 | `queries.dashboard.recent_orders` is always empty (the screen does not use it). | Open. |
| L-33 | Website pricing would accept cafe and bar ids (the website menu lists food only). | Open; moot while website ordering is off. |
| L-34 | Tests run as the superuser by default, which cannot see privilege bugs (the cause of C-1). | Partly: a `pos_app` mode now exists; it should be the default in CI. |
| L-35 | Two React-compiler lint warnings (`ThemeToggle`, `Billing` memo). | Open, cosmetic. |
| L-36 | The DB connection string ignores `sslmode` and socket-host parameters. | Open (not needed on localhost). |
| L-37 [DEP-22] | The audit machine's user environment has `DATABASE_URL` pointing at a remote Supabase database; a seed run without an explicit URL would target it. | Open (local machine hygiene); the guide says always set it explicitly. |

**What held up well.** These passed under active attack and need no change:
- **Auth and roles:** JWT verification (alg=none, wrong secret, HS512,
  expired, unknown uid all refused); the full role matrix, with owner strictly
  read-only.
- **SQL and XSS:** all SQL parameterised with whitelisted fragments; no raw
  HTML sinks in React.
- **Isolation and integrity:** QR table isolation (tokens and refs 96/128-bit);
  WebSocket channel isolation (the kitchen gets only `kitchen`); webhook
  signature and replay dedup; static path traversal; bill immutability at the
  database level; idempotent billing under double-tap and lost responses
  (verified in the browser with forced 500s, timeouts and offline).
- **No CSRF surface:** auth is a header, not a cookie.

---

## 4. Open issues and risks

**Needs a decision from the owner:**
- ~~**O-1: selling beyond recorded bar stock.**~~ **Decided and done in §6
  (HO-8):** the till stops the cashier at the count; a sale that still exceeds
  it (the count was wrong) is accepted, stock floors at 0, and a
  `stock.oversold` audit entry records what was short. Reversible: refusing
  would be a one-line change in `lib/stock.ts`.
- **O-2: percentage discount on taxed bills.** A percentage applies to the
  taxed total, and the server allows at most the pre-tax amount, so above about
  84.7% on a bar bill it is refused. Since HO-9 the till says so before Settle
  instead of failing on Save. The owner may still want a percentage to apply
  before tax, which would be a small change to the till.

**Environment and process:**
- **O-3:** plain HTTP on the LAN. Separate the staff network, or add LAN TLS
  (guide §11).
- **O-4:** add a sweep for `website_order_idempotency` before website ordering
  is switched on.

**Remaining risks (not verified):**
- **R-1: never run on the target.** Nothing has run on a Pi 5, arm64, Node 22,
  PostgreSQL 16, systemd or cloudflared. `sharp`'s arm64 binary is the most
  likely first failure.
- **R-2: the receipt layout has never met the real thermal printer.**
- **R-3: load tested on a PC, not on the Pi** (see §6). 30 simultaneous tills
  on 109,500 bills ran with 0 errors after the fixes in §6, but the Pi 5 is
  slower than the test machine. In-memory rate limits reset on restart, and
  guests behind one NAT share a bucket.
- ~~**R-4: prices come from the till.**~~ **Fixed in §6 (HO-2):** every line
  is re-priced from the menu on the server.
- **R-5: password brute force.** A distributed brute force remains possible
  (6-character minimum, per-IP lockout).
- **R-6: website ordering and Razorpay are untested live.** Never used with
  live keys; must be re-audited before switching on (C-1 shows why).
- **R-7: an XSS would expose the session.** Tokens live in `localStorage`, so
  any future XSS exposes the session; CSP reduces this.

---

## 5. Files changed by this audit

Committed in two steps on the `pos-phase1-ui-and-fixes` branch: the WIP
commit `42f4779` holds the earlier part of this work, and the commit on top of
it holds the rest and these reports. Nothing has been merged to `main` or
deployed.

**Backend: server**
- New: `src/server/security.ts`, `src/server/thumbnails.ts`, `src/server/compress.ts`
- Changed: `src/server/index.ts`, `auth.ts`, `jwt.ts`, `wsHub.ts`, `event.ts`

**Backend: handlers and libraries**
- `callable/billing.ts`, `callable/queries.ts`, `callable/dashboard.ts`,
  `callable/catalogAdmin.ts`, `callable/staffAdmin.ts`
- `http/paymentWebhook.ts`, `http/qrApi.ts`, `http/websiteApi.ts`, `http/exportReport.ts`
- `lib/money.ts`

**Database**
- `pos/aws/db/migrations/002_privileges.sql`

**Backend tests**
- New: `app-role`, `audit-findings`, `security-server`, `static-and-flags`,
  `qr-guest-status`, `bill-search`, `catalog-editor` (`.test.ts`)
- Changed: `customer-journey`, `staff-lifecycle`, `server-e2e`,
  `full-service`, `_env`, `_helpers`

**Web: screens**
- `Cafe.tsx`, `Billing.tsx`, `Billing.css`, `GuestMenu.tsx`, `Catalog.tsx`,
  `Orders.tsx`, `Staff.tsx`, `Tables.tsx`, `Tables.css`, `Login.*`

**Web: components**
- New: `DishPhoto.tsx`
- Changed: `ui.tsx`, `Receipt.*`

**Web: libraries, styles and assets**
- `lib/api.ts`, `lib/nav.ts`, `lib/session.tsx`, `styles/motion.css`
- `public/brand/logo-badge.png` (resized)

**Web: tests and build**
- `Screens.test.tsx`, `Receipt.test.tsx`, `PreprodFixes.test.tsx`, `api.test.ts`
- `e2e/audit.e2e.mjs` (Playwright; not part of `npm run check`)
- `vite.config.ts`

**Documentation and config**
- `DEPLOYMENT_GUIDE.md`, `QA_PRODUCTION_AUDIT.md`
- Banners or fixes in `README.md`, `pos/RUN-ON-PI.md`, `pos/aws/docs/DEPLOY.md`
- `pos/PRINTING.md` (b1)
- `pos/aws/.gitignore` (thumbnails)

---

## 6. Handover QA pass — 15 Oct 2026

A second, full pass before handing the POS to the restaurant: a fresh
database, the **production build** (`tsc` → `node dist/server/index.js`,
`NODE_ENV=production`, connected as `pos_app`), the whole Playwright suite, a
load test, and a role-by-role review of billing, printing, item changes and
prices.

The WhatsApp/SMS thank-you feature (`436083f`) was taken out of the handover
branch first. It needs live Meta and Twilio accounts and DLT approval before it
can be tested end to end, and it is kept intact on `feature/thank-you-messages`.

### 6.1 Results

| Suite | Result |
|---|---|
| Backend, superuser | **220/220** (tsc and eslint clean) |
| Backend, as `pos_app` | **220/220**, 0 skipped |
| Frontend `npm run check` | **187/187**, build OK, oxlint 0 errors. Stable over 5 consecutive runs. |
| Playwright, production build | **61/61 in one complete run** on a fresh database. Six scenarios were added in this pass, and five were corrected (see 6.4). |
| Load test (§6.3) | **0 errors** at 30 simultaneous tills |

### 6.2 Findings fixed in this pass

| ID | Severity | Finding | Evidence | Fix |
|---|---|---|---|---|
| HO-1 | **High** | **About 1 bill in 3 failed with a server error during a rush.** Bills of one type share a counter row; under SERIALIZABLE, a till waiting on that row's lock aborted with *could not serialize access* and retried, and a burst of tills ran out of retries. The dashboard refresh fired after every bill added 7 aggregate queries each, which exhausted the 20-connection pool. | Load test, 30 tills, 30 s: 154 of 502 bills returned 500; bills took 1–3 s (p50). The server log showed `could not serialize access due to concurrent update` in `peekCounter`. | `createBill` and `settleTable` run at READ COMMITTED. Everything they change is row-locked first (stock rows in id order, then the counter, then the session), so numbering stays gap-free and stock stays exact. The dashboard refresh is coalesced (`refreshRollingSoon`): one runs at a time, plus one more if bills landed meanwhile. After: **0 errors**, bills p50 210 ms at 30 tills and 37 ms at 6. |
| HO-2 | **High** | **The till decided the price.** The server billed whatever price, name and tax rate the request carried (risk R-4), so a staff login plus the browser's developer tools could print a normal-looking bill for ₹1, or bill a beer with no tax. | Code review: `createBill` passed the request's `price`, `name` and `tax_rate` straight to `computeFoodBill`/`computeAlcoholBill`, and `saveTableSession` stored them as sent. The new tests pin the fixed behaviour. | New `lib/catalogPrices.ts`: every line on a counter bill or a table is re-priced from the catalog by `item_id`. Unknown ids are refused, and items of the wrong kind are refused (a beer on a food bill, a cafe item at a table). A dish switched off still prices normally, so a table that ordered it can settle. Tests: `catalog-prices.test.ts` (12) and Playwright "tampered API request". |
| HO-3 | Medium | **A receipt could show a different amount from the bill.** Receipts were built from the till's own copy of the menu, so after HO-2, a price changed while a till was open would be billed at the new price and printed at the old one. | Playwright: change a price with the item already on an open till, then Save & print. | Receipts (and the cafe's "Bill saved" amount) are printed from the stored bill (`lib/receipts.ts`, fetched by id). The on-screen version is used only if the stored bill cannot be read. Tests: vitest and Playwright. |
| HO-4 | Medium | **A table opened by mistake could not be freed.** Tapping a table opens it; an empty table cannot be settled, and nothing else closed it, so it showed *occupied* on every till for the rest of the night. | The existing Playwright scenario logged it as a finding. | New `billing.releaseTable`, shown on the till as **Release table** only while the table is empty. It is refused (409) once anything is on the table, it is audited, and the kitchen role cannot use it. Tests: `table-release.test.ts` (4) and Playwright. |
| HO-5 | Medium | **The cafe's "Today at this counter" total undercounted on a busy day.** It fetched only the latest 200 cafe bills. | Code review; 200 cafe sales is an ordinary afternoon. | `listBills` accepts `date` (the restaurant's day) and returns up to 2,000 bills for it; the cafe asks for today only. Test in `catalog-prices.test.ts`. |
| HO-6 | Low | The QR and website order boards recounted their lists every second (their ticker re-rendered with a fresh array). | oxlint `exhaustive-deps`. | Memoised the order list. |
| HO-7 | Low | Dashboard and Kitchen had no page heading for screen readers. | Playwright a11y scenario. | A visually hidden `<h1>` (`.sr-only`). |
| HO-8 | Medium | **O-1 closed.** An oversell beyond a wrong bar count was accepted silently, so nobody learned the count was wrong. The Playwright "bar stock limit" scenario had also been failing for the wrong reason: the till correctly capped the sale at the 2 in stock, and the test then expected that legitimate sale to be refused. | Playwright run; reading the scenario's own soft check. | `applyStockWrites` reports any line that exceeds the count; bills, table settles and website settles write a `stock.oversold` audit entry for it. The scenario now checks the three real rules: the till caps at the count, selling the last ones marks the item sold out, and an oversell is accepted and audited. Tests in `billing.test.ts`. |
| HO-9 | Medium | **A discount larger than the bill showed "Settle ₹0.00"** and failed only after Save. This also covered O-2: a percentage above about 85% on a bar bill crossed the server's limit. | Playwright soft finding. | The food, bar and cafe tills show *"The discount can be at most ₹…"* under the field and disable Settle until it is fixed. The server still refuses it (422) as the backstop. |
| HO-10 | Medium | **The menu accepted two live dishes with the same name**, giving two identical till buttons. | Playwright soft finding: a second "E2E Dup" was stored. | `upsertCatalogItem` refuses (409) a name already live in that till's menu, on create, rename, or switching an item back on. On the bar the bottle size is part of the name, so one drink can still be sold at several sizes. Tests in `catalog-editor.test.ts` (3). |
| HO-12 | Medium | **Adding a dish could fail on a form that looked complete.** "+ Item" captured the first category at the moment of the tap. Tapped before the category list had loaded (likely on the Pi or slow wifi), the dish had no category, while the dropdown still displayed the first one, so Save failed with *category_id is required*. | Playwright: `upsertCatalogItem` returned 422 and the *New item* dialog stayed open. | A new dish is saved under the category its dropdown shows. A menu with no categories says so, and Save is disabled. An existing dish keeps its own category even if that category has been switched off. vitest regression (verified to fail on the old code). |
| HO-11 | Medium | **The CSV sales export had no button** (API only), and cafe bills could not be exported on their own (400). | Playwright soft findings. | **Export CSV** on Bill history (admin and manager) downloads exactly what the filters show (till and day); `type=cafe` is accepted. Tests in `qr-and-export.test.ts` and Playwright (real download, file checked, no button for a cashier). |

### 6.3 Load test

109,500 bills of history (two years at 150 a day) were inserted, then 30
simultaneous users with no pause between requests ran a mix of the till's real
calls for 30 s. That is far more than a restaurant's peak; 6 users is closer to
a busy night.

| Call | 30 users, before | 30 users, after | 6 users, after |
|---|---|---|---|
| Save a bill (food / cafe) | p50 1.1–1.3 s, **~1 in 3 failed** | p50 210 ms, p95 ≤ 0.9 s, **0 failed** | p50 37 ms, p95 84 ms |
| Load the menu | p50 172 ms | p50 56 ms | p50 18 ms |
| Tables / dashboard | p50 164–178 ms | p50 49–50 ms | p50 12 ms |
| Bill history (today / search) | p50 237–289 ms | p50 73–89 ms | p50 20–36 ms |
| Throughput | 57 req/s | 224 req/s | 220 req/s |

Measured on the development PC. The Pi 5 is slower, so the Pi's own first
night (R-1) is still the real check.

### 6.4 Notes

- **Test fixes, not product fixes:** five Playwright scenarios were wrong
  rather than the app. Three read the page too early (the tables, cafe-nav and
  print-count races), one depended on an earlier scenario's leftover stock (the
  QR sold-out item), and one expected the over-discount Save to be clickable
  after HO-9 made it disabled. Each was fixed to wait for the real signal or
  to set up its own data. Vitest's per-test limit was raised from 5 s to 20 s:
  slow jsdom typing tests were timing out at random (a different 0–7 of them
  per run, never an assertion failure).
- **Environment, not product:** a temp-folder cleanup removed the scratch
  database's files mid-run (the database was rebuilt); and an admin sign-out
  in the browser during the Playwright run revoked every admin session,
  including the harness's (correct behaviour). The affected scenarios were
  re-run with fresh logins and pass.
- **Kept on purpose:** a dish may cost ₹0. Since HO-2 the till can only bill
  menu items, so a complimentary item (water, a birthday dessert) needs a ₹0
  menu entry. Every price change is audited.
- **Still open:** O-2 (optional owner preference), R-1 (first run on the Pi),
  R-2 (the real printer). See §4.

### 6.5 Files changed in this pass

- Backend: `src/lib/catalogPrices.ts` (new), `src/lib/statsService.ts`,
  `src/handlers/callable/billing.ts`, `src/handlers/callable/queries.ts`,
  `src/handlers/callable/websiteOrdersAdmin.ts`; tests
  `test/catalog-prices.test.ts`, `test/table-release.test.ts` (new) and
  `test/audit-findings.test.ts` (updated to the menu-price rule).
- Frontend: `src/lib/receipts.ts` (new), `screens/Billing.tsx`, `Cafe.tsx`,
  `Orders.tsx`, `QrOrders.tsx`, `WebsiteOrders.tsx`, `Dashboard.tsx`,
  `Kitchen.tsx`, `components/ui.css`, `screens/Billing.test.tsx`;
  `e2e/audit.e2e.mjs` (six new scenarios).

---

## 7. Re-test and security pass — 12 Nov 2026

The client is ready to take the software, so everything was run again from a
fresh clone of `main` (6d47d73) before any change: on a new database, against
the **production build** (`NODE_ENV=production`, connected as `pos_app`).
Then came a security review of the code and its dependencies as they stand
today, and a look at the cloud deployment the team has started preparing
(a Supabase project and Vercel). The deployment write-up is
[DEPLOYMENT_PLAN.md](SUPABASE_VPS_DEPLOYMENT_PLAN.md).

### 7.1 Results

| Suite | Before any change (`main`) | After this pass |
|---|---|---|
| Backend (`npm test`) | **220/220** (superuser, `posdb_test`) | **232/232**, run **as `pos_app`** on a database set up like Supabase's, with 005 applied |
| Frontend `npm run check` | **187/187**, typecheck and build OK | **194/194**, typecheck and build OK, oxlint 0 errors |
| Browser (Playwright, 61 scenarios, production build) | **61/61** | **61/61**, on a fresh database with 001–005 applied |
| `npm audit --omit=dev` | backend **6** (1 high: `sharp`), web 0 | backend **0**, web **0** |

**The business flows behave as before:** food, bar and cafe tills; tables and
split FOOD/ALC settlement; QR order → reception alarm → kitchen; the kitchen
never sees money; bills are cancelled, never edited; prices come from the
menu, not the till; staff roles and sign-out; CSV export; printing. No
business-logic defect was found.

The browser suite ran in the installed Microsoft Edge. Playwright's own
Chromium download timed out from this machine, and Edge is the same
engine.

### 7.2 Findings and fixes

| ID | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| N-1 | **High** (on a cloud database) | **The connection to a hosted database was never encrypted.** `lib/db.ts` set `ssl: false` for every `DATABASE_URL` and ignored its `sslmode`. That is harmless on the Pi (loopback), but on Supabase the database password, every bill and every staff password hash would cross the internet in plain text, or the server could not connect at all once the host enforces SSL. | New `lib/dbTls.ts`. `sslmode=require/verify-ca/verify-full` (or `DB_SSL=true`) turns TLS on, always verifying the certificate (`DB_CA_BUNDLE`). In production the server **refuses to start** when pointed at a non-local database without TLS. The Pi's loopback URL is unchanged. | `db-tls.test.ts` (4). Checked live against a TLS-enabled Postgres: plain on loopback; TLS 1.3 with the CA; **refused** without it; the production start-up refusal. |
| N-2 | **High** (on Supabase) | **Supabase's public Data API would have served the whole database.** Supabase grants `anon` and `authenticated` everything on tables in `public`, and the `anon` key is public by design. Reproduced on a Supabase-style database: after 001–004, `SET ROLE anon; SELECT password_hash FROM user_credentials` returned the hashes, and `anon` could delete users. | New migration **`005_supabase_lockdown.sql`**: revokes every privilege from `anon` and `authenticated`, now and for future tables; enables RLS on every table with a single `pos_app`-only policy. It does nothing where those roles do not exist (the Pi). The plan also says to switch the Data API off. | After 005: `anon` and `authenticated` are refused every table, RLS is on for 20/20 tables, and `pos_app` still cannot update `bills`. The full backend suite passes as `pos_app` on that database; the browser suite passes with 005 applied. |
| N-3 | **High** (dependency) | **`sharp` < 0.35.5: librsvg advisory (CVE-2026-96889).** The photo upload asked sharp for `metadata()` before refusing a non-photo, so an SVG was **parsed by librsvg** just to be rejected. Reachable by an admin or manager login. | `sharp` 0.35.5. Uploads are now refused by **file signature** (JPEG/PNG/WEBP magic bytes) before sharp sees a byte. | `nov-2026-audit.test.ts`: signatures; an SVG with and without a `data:` prefix is refused; a real PNG still uploads. |
| N-4 | Medium | **A till on a dead Wi-Fi link showed "connected" and silently stopped ringing.** Only a socket `close` turned the banner on, and a Wi-Fi drop never delivers one. The server noticed the dead till (ping), but the till could not notice the server (browsers hide pings). The October Playwright run recorded this as a soft finding ("offline banner within 20 s"). | The hub now sends a small `heartbeat` frame each 30 s. The till treats 75 s of silence as offline (banner, reconnect), goes offline at once when the device reports losing its network, and reconnects as soon as the network is back. Heartbeats never ring and never refresh a screen. | `realtime.test.ts` (5) and `nov-2026-audit.test.ts` (the hub sends heartbeats). The Playwright soft check now passes. |
| N-5 | Medium | **Staff: a refusal was drawn behind the open sheet**, so "username taken" or a short password looked like Save doing nothing. Also a soft finding in October. | The error is shown inside whichever sheet is open, scrolled into view (on a phone the admin is down by Save), and cleared when a sheet opens or closes. | `Staff.test.tsx` (2). The Playwright soft check now passes; checked by hand at phone width. |
| N-6 | Medium | **Moderate/low advisories in shipped dependencies:** `fastify` (header validation), `@fastify/static` → `glob`/`minimatch`, `fast-uri`. | `npm audit fix` (no breaking changes): fastify 5.12.8, @fastify/static 10.1.10. | Production `npm audit` is 0 for backend and web. |
| N-7 | Low | **Any signed-in role could call `Object.prototype` members as API actions.** `/api/callable/constructor/x` returned the caller's whole request (headers, token); `/api/callable/billing/constructor` echoed the body; `toString` answered 200. The lookups used plain objects. | `Object.hasOwn` in `lib/callable.ts` and `server/index.ts`: such names are 404. | `nov-2026-audit.test.ts` (2). |
| N-8 | Low | **A dish's photo link accepted any string** (`javascript:`, `data:`, `http:`, `/assets/../`). The till only renders it as an `<img>`, so there was no script execution, but it is shown on every till and guest phone and sent to the public website. | Must be an uploaded `/assets/...` path or an `https://` link. It is checked only when it changes, so editing a dish with an older link still saves. | `nov-2026-audit.test.ts` (2). |
| N-9 | Low | **6-character minimum password.** Fine on a closed LAN; weak once the sign-in page is on the internet (plan B). | Minimum 8 for new passwords and resets (existing passwords keep working); the Staff screen says so. | `nov-2026-audit.test.ts`; `staff-lifecycle.test.ts` updated. |
| N-10 | Low (dev tools) | **Advisories in tools that never ship:** web `vite`, `vitest`, `undici`, `source-map-js`; backend lint tools (`@typescript-eslint`, `esbuild`); the old one-off Firestore import script (`firebase-admin` → `uuid`). | Web fixed by `npm audit fix`. The backend lint tools and the Firestore script need major upgrades; they are left as they are, because neither is deployed or run in production. | Web `npm audit` (including dev) is 0. |

### 7.3 Noted, not changed

- **The repository is public** on GitHub, with its full history. Its history
  contains the old Flask version's default passwords (`nextlevel@123`,
  `owner@123`). No live secret was found in any commit (searched for keys,
  tokens, URLs with passwords, private keys and `.env` files). **Make the
  repository private**, and make sure no account migrated from the Flask
  version still uses those passwords.
- **The Supabase project the team created is in Tokyo** and is empty.
  Recreate it in Mumbai (DEPLOYMENT_PLAN §2.1).
- **Unchanged from §4:** R-1 (never run on a Pi), R-2 (never printed on the
  real printer), R-6 (Razorpay never used live; website ordering stays off),
  R-7 (tokens in `localStorage`). A ₹0 dish is still allowed on purpose (§6.4).
- Two remaining soft notes from the browser suite are cosmetic: L-16 (the
  photo button's long accessible name), and "opening a table to look at it
  occupies it" (handled since HO-4 by **Release table**).

### 7.4 Files changed in this pass

- Backend: `src/lib/dbTls.ts` (new), `src/lib/db.ts`, `src/server/security.ts`,
  `src/lib/callable.ts`, `src/server/index.ts`, `src/server/wsHub.ts`,
  `src/handlers/callable/catalogAdmin.ts`, `src/handlers/callable/staffAdmin.ts`;
  tests `test/db-tls.test.ts`, `test/nov-2026-audit.test.ts` (new),
  `test/staff-lifecycle.test.ts`; `package-lock.json`.
- Database: `migrations/005_supabase_lockdown.sql` (new); `package-lock.json`.
- Frontend: `src/lib/realtime.ts`, `src/lib/realtime.test.ts`,
  `src/screens/Staff.tsx`, `src/screens/Staff.test.tsx`; `package-lock.json`.
- Docs: `DEPLOYMENT_PLAN.md` (new), `DEPLOYMENT_GUIDE.md` (005, pointer to the
  plan), `README.md` (test counts, migration list), this section.
