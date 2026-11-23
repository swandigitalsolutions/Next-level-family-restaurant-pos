# Security audit — Next Level Family Restaurant POS

_21 Nov 2026, revised the same day after the management decisions. Code
review of `pos/aws/backend/src` and `pos/web/src`, plus live tests against a
local server in production mode. No test was run against production,
Supabase, Razorpay or any third-party service._

## Summary

The application is well hardened for a single-restaurant POS. Three earlier
audits (Sep, Oct, 12 Nov) fixed the serious problems, and this audit confirmed
those fixes hold. Management approved fixes for the two most important open
items, and both are now implemented and tested:

- **S-1 Sign-in lockout** — now account-based with a per-address ceiling; one
  person's mistakes no longer lock out the rest of the staff.
- **S-2 QR order privacy** — a guest can read only the orders placed with the
  session the server issued to their own phone.

**No Critical or High security issue is open.** One Medium item (S-3, fake
QR orders from outside) only arises if the QR endpoints are put on the
internet; the recommended local-first deployment avoids it.

## Management decisions (21 Nov 2026)

| # | Decision | Status |
|---|---|---|
| 1 | Account-based sign-in protection with per-IP limits; no single user able to lock out all staff; protect against enumeration and brute force; automated tests | **Done** (S-1) |
| 2 | QR guests may access only their own orders, via secure unpredictable session identifiers enforced on the server | **Done** (S-2) |
| 3 | Keep unrelated, uncommitted local work out of this audit | **Kept**: none of it is on the audit branch |
| 4 | Prepare a local commit after diff review, secret scan, migration reversibility check and full test run | **Done; commit awaiting final approval** |
| 5 | No push, merge, PR, infrastructure change or deployment | Respected |

## S-1 — Sign-in protection (fixed)

**Before:** one counter per IP address. Six wrong passwords locked out every
account at that address for five minutes. Demonstrated: after six wrong
`cashier` passwords, the owner with the correct password got 429. Counters
were checked before and bumped after the password check, so parallel requests
could exceed the limit (confirmed: the new parallel test fails on the old
code).

**Now** (`pos/aws/backend/src/lib/loginGuard.ts`, used by `server/auth.ts` and
the AWS Lambda handler):

| Counter | Key | Limit (15-minute window) | Lock |
|---|---|---|---|
| Person | username + address | 6 failures | 5 min, then one guess per 5 min |
| Account | username, any address | 20 failures | 15 min (distributed brute force) |
| Address | address, any username | 30 failures | 15 min (password spraying) |

- **Isolation:** one person's lock does not affect colleagues on the same
  till; one person cannot reach the address ceiling alone.
- **No enumeration:** counters key on the username as typed, so unknown and
  real usernames fail and lock identically, word for word; every lock gives
  the same 429 and sentence; a correct password during a lock is refused
  before the password is checked (no oracle).
- **Race-free:** each attempt is reserved inside one transaction with the
  three counter rows locked, before the password is checked; a success gives
  its reservation back. Twenty parallel guesses get exactly six checks.
- **Attack progress is not erased:** a successful sign-in resets only that
  person's counter; it does not reset the account or address counters, so the
  owner signing in does not wipe out someone guessing the owner's password
  from elsewhere.
- **Privacy:** only prefixed SHA-256 hashes are stored; never usernames or
  addresses.
- **Also fixed:** the (undeployed) AWS Lambda sign-in answered "deactivated"
  before checking the password, which revealed that an account existed. It now
  checks the password first and answers like any wrong password.
- Unchanged: the route rate limit (60 sign-in requests a minute per address)
  and the trusted-proxy rules (a client cannot forge its address).

**Trade-off, accepted:** someone who knows a username can deliberately lock
that account for 15 minutes with 20 wrong passwords from different addresses.
That is the price of stopping distributed guessing; on the LAN (local-first)
outsiders cannot reach the sign-in page at all.

**Tests:** `test/login-guard.test.ts`, 13 tests through the real HTTP server
(listed in TEST_RESULTS.md); 9 fail on the original code. Live check on the
running server: six wrong cashier passwords → cashier locked; owner on the
same address signs in (200).

## S-2 — QR order privacy (fixed)

**Before:** `GET /api/qr/tables/<token>/orders` returned every QR order at a
table that day, with customer names and notes, to anyone holding the printed
code; `GET /api/qr/orders/<ref>` needed only the order reference.

**Now** (`lib/guestSession.ts`, `handlers/http/qrApi.ts`, migration 007):

- With a guest's first order, the server issues a **guest session**: 24 random
  bytes plus an HMAC-SHA256 signature over the table id, keyed by a key
  derived from `JWT_SECRET` for this purpose only. Unguessable, unforgeable
  without the server key, valid only at the table it was issued for.
- Only `sha256(session)` is stored, on each order
  (`qr_orders.guest_session_hash`, migration 007).
- Reading an order or the table's order list **requires the session**
  (`X-Guest-Session` header), checked on the server. Without it the table list
  is refused (401); someone else's order answers exactly like a non-existent
  one (404), so references cannot be probed.
- A session offered when ordering is reused only if it is valid for that table;
  anything else is ignored and a new one issued.
- The guest payload no longer carries the internal table-session id, and never
  echoes the session.
- The guest page keeps the session per table in `localStorage` and sends it
  when ordering and when following the order.
- Orders placed before migration 007 have no session and can no longer be read
  by any guest (staff screens unaffected). Apply 007 outside service hours.

**Tests:** `test/qr-privacy.test.ts` (9) and 3 front-end tests. The three
behavioural tests that can run against the original code (table code alone;
later party; reading another party's order) all fail there; the other six
need the new module to exist. Live check: the table code alone
→ 401; a later party sees only its own order; another party's reference → 404.

## Verified controls (unchanged)

| Area | Control | How verified |
|---|---|---|
| Authentication | HS256 pinned; 32+ char secret or the server refuses to start; role re-read from the database on every request | Forged, garbage and `alg=none` tokens → 401 |
| Password storage | Werkzeug scrypt/pbkdf2 hashes; unknown usernames cost the same hash work | Same message for wrong password and unknown user |
| Sessions | Server-side sign-out cut-off; reset and deactivation end sessions; WebSockets re-checked every 15 s | API tests |
| Authorization | Role checks inside every handler; prototype-name routing blocked | 16 forbidden calls → 403; `constructor`/`__proto__` → 404 |
| SQL injection | All queries parameterised | Review of all 15 handlers and the new modules |
| XSS / CSP | React escaping; strict CSP; photo URLs restricted | Code; header observed |
| CSRF / CORS | Bearer header (no cookies); same-origin only, no CORS headers | Code |
| Money tampering | Prices, names, kind, tax from the menu on the server | ₹1 prices ignored; beer sent as "food" still taxed |
| Bill immutability | `REVOKE UPDATE, DELETE` for `pos_app`; refuses to run as superuser | UPDATE/DELETE/TRUNCATE refused (114 bills) |
| Errors and logs | No DB messages in 5xx bodies; tokens redacted; lock refusals logged by counter name only | Code |
| CSV export | Formula injection neutralised | Code |
| Uploads | File-signature check before `sharp` | Backend tests |
| Hosted DB | Verified TLS; migration 005 Supabase lockdown | Backend tests |

## Dependencies

| Package set | `npm audit` |
|---|---|
| Backend, production | **0** vulnerabilities |
| Web, production and dev | **0** |
| Backend, dev tools only | 7 moderate (`esbuild`, `minimatch` via old lint tooling) — never shipped |

No dependency was added by this audit.

## Open findings

| ID | Severity | Finding | Recommendation |
|---|---|---|---|
| S-3 | Medium (only if QR is internet-facing) | With QR endpoints on the internet (network design N1, or a cloud host), anyone with a photographed table code can place orders and ring reception from anywhere (30/min/address). Reception must still accept before the kitchen sees them. | Prefer network design N2 (guests reach the Pi on the LAN only). Otherwise rotate table codes (Tables & QR) when misuse is seen. |
| S-4 | Low | The "keep one active admin" check is not transactional; two admins demoting each other at the same instant could leave none. | Recovery is a documented SQL step; optional transaction. |
| S-5 | Low | A token minted in the same second as sign-out stays valid (documented 1-second slack). | Accept. |
| S-6 | Low | `payment_method`, `customer_name`, `customer_phone` are free text without a length cap (staff only; 2 MB body cap). | Allow only Cash/Card/UPI; cap text at ~100 chars. |
| S-7 | Low | Staff tokens in `localStorage` (exposed by any future XSS); mitigated by CSP. | Accept. |
| S-8 | Low | Staff traffic on the LAN is plain HTTP. | Staff network separated from guests (DEPLOYMENT_PLAN §4); LAN TLS later if wanted. |
| S-9 | Low (process) | Earlier guidance said the owner could use the dashboard "via Cloudflare Tunnel", but staff routes must never be on an open tunnel (guide §10). | Corrected: a separate hostname behind Cloudflare Access (DEPLOYMENT_PLAN §4.4; guide §10 updated). |
| S-10 | Low | Account lock can be triggered on purpose (20 wrong passwords) — see S-1 trade-off. | Accept; watch the server log for `login refused: account lock`. |

## Repository and process

- The 12 Nov report found the repository public on GitHub and recommended
  making it private; not re-checked here.
- The legacy static page `pos/aws/hosting/js/qr-menu.js` still calls the old QR
  list without a session. The server does not serve that folder (only
  `aws/hosting/assets`), so no guest reaches it.

---

## Update, 23 Nov 2026: rate limits for a shared public IP

Limits are now two-stage: a high per-address ceiling, then finer limits per
user, QR table and guest session. Sign-in defaults are 300/min per address and
20/min per user and address. The sign-in guard is unchanged (person 6 failures
in 5 min, account 20 in 15 min, address 30 in 15 min). Export stays admin and
manager only, is audited before the first byte and allows 2 at once. Live
security checks passed 5/5.

**Remaining risk:** 30 failed sign-ins in 15 minutes from one public IP can still
block all staff at that IP. Counters are in memory or per database, designed for
one app instance.
