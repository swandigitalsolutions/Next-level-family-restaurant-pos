# Bug fix report — 21 Nov 2026 audit

Branch: `audit/pos-stability-and-deployment` (from `origin/main` `5e33036`).
**Not committed, pushed or merged**: every change below is in the working tree,
waiting for approval.

Every fix has a regression test that **fails on the original code and passes
on the fixed code**, checked by running the new tests against an untouched
copy of `5e33036`:
- F-1 to F-4: 10 of 11 backend tests failed there (the 11th guards that a
  never-accepted order can still be cancelled); 2 of 3 frontend tests failed
  (the 3rd guards that a queued order can still be cancelled).
- F-8: 9 of 13 sign-in tests failed there; the other 4 guard properties the
  old code already had (no oracle, identical answers for unknown users, the
  deactivated message, one person not tripping the ceiling).
- F-9: the 3 behavioural privacy tests that can run on the old code all
  failed there.

## Summary

| ID | Severity | Problem | Status |
|---|---|---|---|
| F-1 | **High** | Cancelling an accepted QR/website order left its ticket on the kitchen screen | Fixed |
| F-2 | **High** | A handed-over order could be cancelled, could then never be billed, and the cancel left no audit record | Fixed |
| F-3 | Medium | Reception board never showed the kitchen's progress | Fixed |
| F-4 | Medium | Staff bills silently truncated fractional quantities | Fixed |
| F-5 | Medium (tooling) | Front-end tests cannot run on the Node version the project declared | Fixed (declaration + docs) |
| F-6 | Low (tests) | Browser test suite depended on bar items documented nowhere | Fixed (documented) |
| F-7 | Low (tests) | One browser test failed whenever the database already held a cancelled cafe bill | Fixed |
| F-8 | **Medium** (security; management decision 1) | Sign-in lockout was per IP: one person's 6 wrong passwords locked out every account at that address; parallel guesses could exceed the limit | Fixed |
| F-9 | **Medium** (privacy; management decision 2) | A table's printed QR code listed every order at that table today, with names and notes | Fixed |

No Critical issue was found.

---

## F-1 — A cancelled order stayed on the kitchen screen (High)

**Found by:** live API test. Reception accepted a QR order to the kitchen, then
cancelled it. The guest's phone said "Cancelled"; the kitchen screen still
showed the ticket as QUEUED. Cooks would make food nobody pays for.

**Root cause:** `qrOrdersAdmin.setQrOrderStatus` (and
`websiteOrdersAdmin.setWebsiteOrderStatus`) changed only the order row. The
kitchen ticket is a separate row, and nothing closed it. Kitchen tickets also
had no state meaning "cancelled".

**Change:**
- New migration `006_kitchen_ticket_cancelled.sql` adds `CANCELLED` to the
  allowed ticket states (a CHECK constraint only; no data change; safe to run
  twice). Rollback: `migrations/rollback/006_kitchen_ticket_cancelled.down.sql`,
  which refuses while any ticket is CANCELLED rather than rewrite history.
  Kept outside the migrations folder so "apply every NNN_*.sql" cannot run it.
- New `lib/kitchenCancel.ts`: inside the cancel's transaction, closes the
  order's live ticket (QUEUED/PREPARING/READY) as CANCELLED and mirrors it on
  the order; the handler then tells every kitchen screen, which reloads and
  drops it. The kitchen cannot move a cancelled ticket on (existing transition
  rules refuse it).
- Front-end: `TicketStatus` type and the kitchen screen's maps know `CANCELLED`.

**Tests:** `test/audit-2026-11-21.test.ts`: ticket leaves the kitchen's open
list and is kept as CANCELLED; kitchen cannot advance it; cancelling a
never-accepted order still works; a cooking or ready order can still be
cancelled (the guest left); website orders behave the same. Migration: applied
twice, rolled back, rollback refused while CANCELLED rows exist.

## F-2 — Served food could be cancelled and never billed (High)

**Found by:** live API test. Kitchen marked an order handed over (DONE);
reception could still press Cancel; "Add to table bill" was then refused with
"This order is cancelled". The board kept offering Cancel after hand-over, and
`qrOrdersAdmin` wrote nothing to the audit log.

**Root cause:** the cancel rule looked only at the order's own status
(ACCEPTED), which never changes while the kitchen works; it did not consider
the kitchen's state.

**Change:** `assertCancellable` refuses a cancel once the kitchen status is
DONE, with "The kitchen has already handed this order over, so it cannot be
cancelled. Add it to the table bill instead." A QR cancel now writes a
`qr_order.cancel` audit entry (who, order number, table, kitchen state,
amount). The board hides Cancel after hand-over.

**Tests:** handed-over order: cancel 409, add to table bill 200; audit entry
contents; website order refused the same way; board shows no Cancel after
hand-over (`QrOrders.test.tsx`).

## F-3 — Reception board stuck on "Accepted" (Medium)

**Found by:** reviewing the automated screenshots: Cooking / Ready / Served
tabs all read 0 while the kitchen had finished every order.

**Root cause:** the kitchen writes its progress to `kitchen_status` and leaves
the order's `status` at ACCEPTED. The guest's phone already combines the two
(`guestStatus` in `qrApi.ts`); the staff board did not.

**Change:** `queries.qrAdminOrders` also returns `effective_status`, computed
by the same `guestStatus` rule. The board uses it for the status pill, the tab
counts and the tab filter. Actions (Cancel, Mark served) still act on the
stored status, so no state transition changed. An older server without the
field still renders (falls back to `status`).

**Tests:** backend: effective status follows the kitchen through to SERVED
while the stored status stays ACCEPTED. Frontend: a cooking order is filed
under Cooking, not Accepted.

## F-4 — Fractional quantities silently truncated (Medium)

**Found by:** API validation test. A food bill with `qty: 2.5` was saved as
qty 2; `qty: 1.9` as qty 1, with stock decremented to match. The guest QR
route already refused fractions.

**Root cause:** `lib/money.ts` `toPositiveInt` copied Python's `int()`, which
truncates floats.

**Change:** `toPositiveInt` refuses any non-integer number with "qty must be a
whole number". Whole numbers, including `2.0` and the string `"4"`, still
work. It also guards table seat counts.

**Tests:** unit test of `toPositiveInt`; counter bill with 2.5 → 422 and no
bill written; table line with 1.5 → 422.

## F-5 — Front-end tests crash on the declared Node version (Medium, tooling)

**Found by:** `npm run check` on this machine's Node 22.14.0. Every test file
crashed before running (`Cannot read properties of undefined (reading 'bind')`
in `undici/lib/interceptor/decompress.js`), and Vitest reported "no tests".

**Root cause:** `jsdom@30` requires Node `^22.22.2 || ^24.15.0`, and its
`undici@8` needs zlib's zstd support. `pos/web/package.json` declared
`>=22.12`, and `.nvmrc` just `22`.

**Change:** `pos/web/package.json` (and its lockfile's root entry) now declare
`^22.22.2 || >=24.15.0`; `.nvmrc` is `22.22`; the README's Tests section says
so. The server and `vite build` are unaffected and keep `>=22.12`. Production
does not change.

**Verification:** same tests on Node 22.23.5: 194/194 before the other fixes,
197/197 after (200/200 after round 2).

## F-6 — Browser test fixtures undocumented (Low, tests)

The Playwright suite prices its assertions against three bar items (e.g.
"₹590.00" = 2 × ₹250 Kingfisher + 18%) that exist in no seed script or
document. Six scenarios failed until they were reverse-engineered. The header
of `pos/web/e2e/audit.e2e.mjs` now lists them, the two preconditions (no other
cheap bar item sorting first; no open T5 ticket), and how to run on Edge.

## F-7 — One browser test depended on the database's history (Low, tests)

"bill history: search, type and date filters" compared pill text to
`"Cancelled"`, but `.ui-pill` is `text-transform: uppercase` and Playwright's
`innerText` returns `"CANCELLED"`. It passed on a fresh database and failed on
any later run (another scenario cancels a cafe bill). Both comparisons are now
case-insensitive. The product was correct.

## F-8 — Sign-in lockout locked out the whole till (Medium, security)

**Found by:** live demonstration. After six wrong `cashier` passwords from one
address, the **owner with the correct password** got 429 for five minutes. In
a cloud deployment the whole restaurant shares one address.

**Root cause:** `lib/repo.ts` kept one counter per IP address
(`callerIpHash`, `isLocked`, `registerFailure`, `clearFailures`). The counter
was read before and incremented after the password check, so simultaneous
guesses all passed the check (the new parallel test fails on the old code).
The undeployed AWS Lambda sign-in also answered "deactivated" before checking
the password.

**Change:** new `lib/loginGuard.ts` with three counters in the existing
`auth_throttle` table: person (username + address, 6 failures, 5 min lock),
account (username, 20, 15 min), address (30, 15 min), over 15-minute windows.
Each attempt is reserved under row locks before the password is checked; a
success gives the reservation back and resets only the person's counter.
Counters key on the typed username (no enumeration) and store only prefixed
SHA-256 hashes. `server/auth.ts` and `handlers/callable/loginWithPassword.ts`
use it; the old IP-only helpers and their two constants in `config.ts` are
removed. No schema change. Design and trade-offs: SECURITY_AUDIT.md S-1.

**Tests:** `test/login-guard.test.ts` (13): the reported bug; colleagues
independent; no oracle during a lock; one guess per lock period and reset on
success; expiry; account protected across 20 addresses; the owner's success
does not reset an attack; spraying stopped at 30; one person cannot trip the
ceiling; unknown usernames identical to real ones; deactivated behaviour; 20
parallel guesses give exactly 6 checks; nothing stored in the clear. The
existing lockout tests in `security-server.test.ts` pass unchanged.

## F-9 — A table's QR code exposed other parties' orders (Medium, privacy)

**Found by:** API test. `GET /api/qr/tables/<token>/orders` with only the
printed code returned every party's order that day, names and notes included.

**Root cause:** the printed table code was the only credential for reading
orders.

**Change:**
- New `lib/guestSession.ts`: a server-issued guest session per phone
  (192-bit random value + HMAC-SHA256 bound to the table, keyed from
  `JWT_SECRET`), verified with a constant-time comparison.
- New migration `007_qr_guest_session.sql` (nullable column
  `qr_orders.guest_session_hash`; rollback in `migrations/rollback/`).
- `handlers/http/qrApi.ts`: placing an order stores the session hash and
  returns the session; reading one order or the table list requires the
  session (`X-Guest-Session`); someone else's order is a 404 identical to a
  missing one; the internal table-session id is no longer sent to guests.
- `web/src/screens/GuestMenu.tsx`: keeps the session per table and sends it.
- Tests that read guest orders now send the session (`qr-and-export`,
  `qr-guest-status`), as the real guest page does.

**Tests:** `test/qr-privacy.test.ts` (9), `Screens.test.tsx` (3 new).

**Deploy note:** orders placed before 007 can no longer be followed on the
guest's phone; apply it outside service hours.

---

## Files changed

| File | Change |
|---|---|
| `pos/aws/db/migrations/006_kitchen_ticket_cancelled.sql` | New (F-1) |
| `pos/aws/db/migrations/rollback/006_kitchen_ticket_cancelled.down.sql` | New (F-1) |
| `pos/aws/backend/src/lib/kitchenCancel.ts` | New (F-1, F-2) |
| `pos/aws/backend/src/handlers/callable/qrOrdersAdmin.ts` | Cancel closes ticket, refused after hand-over, audited (F-1, F-2) |
| `pos/aws/backend/src/handlers/callable/websiteOrdersAdmin.ts` | Same rule for website orders (F-1, F-2) |
| `pos/aws/backend/src/handlers/callable/queries.ts` | `effective_status` on the QR board (F-3) |
| `pos/aws/backend/src/lib/money.ts` | `toPositiveInt` refuses fractions (F-4) |
| `pos/aws/backend/test/audit-2026-11-21.test.ts` | New, 11 tests |
| `pos/aws/backend/src/lib/loginGuard.ts` | New (F-8) |
| `pos/aws/backend/src/server/auth.ts`, `src/handlers/callable/loginWithPassword.ts` | Use the guard (F-8) |
| `pos/aws/backend/src/lib/repo.ts`, `src/lib/config.ts` | Old IP-only throttle removed (F-8) |
| `pos/aws/backend/test/login-guard.test.ts` | New, 13 tests (F-8) |
| `pos/aws/backend/src/lib/guestSession.ts` | New (F-9) |
| `pos/aws/backend/src/handlers/http/qrApi.ts` | Session issued and required (F-9) |
| `pos/aws/db/migrations/007_qr_guest_session.sql`, `rollback/007_qr_guest_session.down.sql` | New (F-9) |
| `pos/aws/backend/test/qr-privacy.test.ts` | New, 9 tests (F-9) |
| `pos/aws/backend/test/qr-and-export.test.ts`, `qr-guest-status.test.ts`, `_env.ts` | Read guest orders with the session; test signing key (F-9) |
| `pos/web/src/screens/GuestMenu.tsx`, `Screens.test.tsx` | Keep and send the session; 3 tests (F-9) |
| `pos/web/src/lib/types.ts` | `CANCELLED` ticket status; `effective_status` |
| `pos/web/src/screens/Kitchen.tsx` | Maps include `CANCELLED` |
| `pos/web/src/screens/QrOrders.tsx` | Pill/tabs use effective status; no Cancel after hand-over |
| `pos/web/src/screens/QrOrders.test.tsx` | 3 new tests |
| `pos/web/package.json`, `pos/web/package-lock.json`, `.nvmrc` | Node version (F-5) |
| `README.md` | Test counts; Node note (F-5); migration 006 in the dev setup |
| `DEPLOYMENT_GUIDE.md`, `DEPLOYMENT_PLAN.md` | Migrations 006 and 007 in the install steps and checklists; guide §10 safe owner access |
| `pos/web/e2e/audit.e2e.mjs` | Fixture documentation (F-6); case-insensitive check (F-7) |
| `docs/audit/*` | This report set |

## Deploying these fixes

1. Apply `006_kitchen_ticket_cancelled.sql` and `007_qr_guest_session.sql` (as
   `postgres`, after 001–004; 005 only on Supabase). 006 is safe while the
   restaurant is open; apply 007 outside service hours.
2. Deploy the server and the front-end together: the new front-end reads
   `effective_status` but works without it; the new server's ticket state
   `CANCELLED` is never sent to the kitchen's open list.
3. The install documents list 006 and 007: `DEPLOYMENT_GUIDE.md` §3.2 and the
   checklist (Pi: 001–004, 006, 007), the root `DEPLOYMENT_PLAN.md` §2.2 and
   checklist (Supabase: 001–007), and the root `README.md`. Guide §10 now
   also says how the owner reaches the dashboard safely (Cloudflare Access).

## Not fixed — see SECURITY_AUDIT.md

S-3 fake QR orders when the QR endpoints are internet-facing (avoided by the
recommended network design); S-4 last-admin race; S-6 free-text payment
method; S-5, S-7, S-8, S-10 accepted. S-1 and S-2 are fixed above (F-8, F-9).

---

## Performance fixes (23 Nov 2026, uncommitted)

| Finding | Change | Files |
|---|---|---|
| P-4 | Foreign-key indexes, built online | `008_fk_indexes.sql` + rollback |
| P-2 | Phone trigram index | `009_phone_search_index.sql` + rollback |
| P-1, P-3 | Windowed search, cursor paging, whole-day SQL summary | `lib/billSearch.ts`, `queries.ts`, `Orders.tsx`, `Audit.tsx` |
| P-5 | Closed-day cache with invalidation | `010_stats_day_cache.sql` + rollback, `lib/statsService.ts`, `billing.ts`, `dashboard.ts` |
| P-6 | Two-stage rate limits | `server/security.ts` |
| P-7 | Streamed CSV, 2 concurrent exports | `lib/csvExport.ts`, `server/index.ts`, `exportReport.ts` |
| P-8 | Cafe day totals in SQL | `queries.ts` (`dayTotals`), `Cafe.tsx` |

Contract change: `listOrders` and `auditLog` return `total: null` outside a day
view and use `has_more`. Tests: `test/scalability.test.ts` (16) and 4 new screen tests.
