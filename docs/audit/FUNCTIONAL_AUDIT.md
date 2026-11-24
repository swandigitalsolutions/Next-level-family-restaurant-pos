# Functional audit — Next Level Family Restaurant POS

_21 Nov 2026, revised the same day after the management decisions (sign-in
protection and QR privacy implemented; all suites re-run). Everything marked
PASS or FAIL was **executed** on a local copy
(PostgreSQL 16.15, server in `NODE_ENV=production` as `pos_app`, built
front-end), with test data only. No real transaction, payment, printer or live
record was touched._

**Status key:** PASS · FAIL · PARTIAL (works, with a gap stated) · NOT
IMPLEMENTED (no such feature in the code) · BLOCKED (needs hardware or an
account that was not available).

**Evidence sources:** API workflow harness (64 checks), live security checks
(5), the repository's Playwright suite (61 scenarios, Microsoft Edge), backend
tests (265), frontend tests (200), database integrity checks. Details in
[TEST_RESULTS.md](TEST_RESULTS.md).

## 1. Sign-in, roles and sessions

| Feature | Status | Evidence |
|---|---|---|
| Sign-in for all six roles; each lands on its own home screen | PASS | API: 6/6 `/me` roles; e2e "login" + "nav per role" |
| Wrong password / unknown user give the same message | PASS | API; e2e |
| Deactivated account refused with a clear message | PASS | API 403; e2e |
| Forged, garbage and `alg=none` tokens refused | PASS | API 401 ×3 |
| Sign-out revokes the token on the server | PASS | API: token issued 2.5 s earlier → 401 after sign-out. A token minted in the same second as sign-out stays valid (documented 1-second slack; Low) |
| Password reset ends existing sessions; old password stops working | PASS | API |
| Role-based access: 16 forbidden API calls refused (403) | PASS | API; e2e "deep-link to forbidden routes" |
| Login lockout | **FAIL → fixed** | Was keyed by IP only: after 6 wrong cashier passwords the owner with the right password was refused for 5 minutes. Now per person + per account + per address (F-8). Live: cashier locked after 6, owner on the same address signs in (200); 13 automated tests |
| Account enumeration at sign-in | PASS | Unknown and real usernames fail and lock identically (tested word for word) |

## 2. Restaurant operations

| Feature | Status | Evidence / note |
|---|---|---|
| Table management (open, add/edit lines, save, release empty table) | PASS | API; e2e "table: add, increase, decrease…", "release" |
| Dine-in order → settle into FOOD + ALC bills with discount split | PASS | API: ₹100 discount split 47.62 + 52.38, parts sum exactly; e2e |
| Settle twice / concurrent open of one table | PASS | Second settle 404; one session for two simultaneous opens |
| Counter ("Direct sale") food, bar, cafe bills | PASS | API; e2e |
| Takeaway orders | PARTIAL | No takeaway/parcel order type; a counter "Direct sale" is used. Website pre-orders (pickup) exist but are switched off |
| Order editing | PASS | Lines editable until settle. A settled bill is never edited — by design it is **cancelled** and re-rung |
| Order cancellation (bill) | PASS | Manager/admin only, reason required, cannot cancel twice, stays visible and flagged, excluded from sales |
| QR order cancellation | **FAIL → fixed** | Kitchen kept cooking a cancelled order; a handed-over order could be cancelled and then never billed. Fixed (BUG_FIX_REPORT F-1, F-2) |
| QR guest ordering → reception alarm → kitchen | PASS | API + e2e; double-tap places one order; price tampering ignored |
| QR guest privacy | **FAIL → fixed** | The printed table code listed every party's orders with names. Now each phone gets a signed guest session and sees only its own orders (F-9); live: code alone → 401, other party's order → 404 |
| Kitchen order tickets (display) | PASS | One ticket per order; legal steps only; **no money in the kitchen payload** (verified) |
| Kitchen ticket printing | NOT IMPLEMENTED | The kitchen uses a screen (KDS), not a printer |
| Order status tracking (guest phone) | PASS | Guest sees Accepted → Preparing → Ready → Served, using its own guest session (e2e) |
| Order status tracking (reception board) | **FAIL → fixed** | Board tabs never moved past "Accepted". Fixed (F-3) |
| Bill generation | PASS | 81 bills: every line = price × qty, subtotal, tax and total consistent |
| Split payments (part cash, part card) | NOT IMPLEMENTED | One payment method per bill |
| Discounts | PASS | Flat ₹ or %, capped at subtotal; NaN/negative/oversize refused |
| Taxes | PASS | Alcohol only, at the menu's rate (18% tested); food/cafe never taxed |
| Service charge | NOT IMPLEMENTED | |
| Payment methods | PASS | Cash (with change calculation), Card, UPI — recorded, not integrated with a terminal |
| Receipt printing | PARTIAL / BLOCKED | 80 mm layout renders and amounts match stored bills (e2e "print"); **never printed on the real thermal printer** (no hardware; DEPLOYMENT_PLAN H-3, H-4) |
| Quantity validation | **FAIL → fixed** | Staff bills truncated 2.5 → 2 and 1.9 → 1 silently. Now refused (F-4) |

## 3. Management

| Feature | Status | Evidence / note |
|---|---|---|
| Sales dashboard (today, by till, by payment, 7-day trend, busiest hours, top items) | PASS | Dashboard total ₹22,256.80 = sum of non-cancelled bills; ₹1,700 cancelled excluded |
| Daily reports | PASS | Bill history by day/type/search; CSV export |
| Monthly reports | PARTIAL | No monthly report screen; CSV export takes any date range |
| CSV export | PASS | Admin/manager only; cancelled bills flagged; spreadsheet formula injection neutralised |
| Menu management, categories, prices | PASS | e2e: create, price-change confirmation + audit, disable/enable, invalid input refused |
| Dish photos | PASS | PNG/WEBP accepted; fake PNG, GIF, oversize refused |
| Inventory (stock count per item) | PARTIAL | Stock on bar/food items, decremented on sale, oversell recorded in audit log. No purchases, suppliers or stock-in records |
| Stock deductions | PASS | Kingfisher 500 → 476 after 24 sold; Budweiser "2 left" limit (e2e) |
| Purchase records | NOT IMPLEMENTED | |
| Staff management | PASS | Create, role change, reset password, deactivate/reactivate, cannot deactivate self, last admin protected |
| Customer management | NOT IMPLEMENTED | Name/phone stored on bills and searchable; no customer records |
| Expenses | NOT IMPLEMENTED | |
| Refunds | NOT IMPLEMENTED | Cancellation (void) only; no money-back record |
| Restaurant settings | NOT IMPLEMENTED (as a screen) | Name, GSTIN and timezone are server settings (environment variables) |
| Audit log | PASS | Admin/owner only; bill create/cancel, prices, staff, stock oversell, and now QR cancels |
| Tables & QR codes | PASS | Create, rename, regenerate token, print QR |
| Website orders | BLOCKED | Switched off in production; Razorpay never used with live keys (DEPLOYMENT_PLAN P-1) |

## 4. Data integrity

| Check | Status | Evidence |
|---|---|---|
| Order totals, tax and discount arithmetic | PASS | All 114 stored bills recomputed in SQL (final run) |
| Duplicate-order prevention | PASS | Retried and concurrent bill with one `client_ref` → one bill; QR double-tap → one order; kitchen accept twice → one ticket |
| Transaction handling | PASS | Backend suite (bill + stock + audit atomic; settle race); 30-till load test in Oct report |
| Bills cannot be altered by the app | PASS | `pos_app` refused UPDATE/DELETE/TRUNCATE on bills, voids, audit log |
| Gap-free numbering | PASS | FOOD 68/68, ALC 30/30, CAFE 16/16 (final run) |
| Report reconciliation | PASS | Dashboard = bill list = CSV |
| Inventory consistency | PASS | No negative stock; oversell floors at 0 and is audited |
| Persistence after refresh / restart | PASS | Server restarted three times; bills, sessions and counters intact; e2e "saved lines survive a reload" |

## 5. Screens, layouts and accessibility

| Check | Status | Evidence |
|---|---|---|
| Desktop (1366), tablet (768), phone (375) — 13 screens, no horizontal overflow | PASS | e2e "responsive"; [screenshots](screenshots/) |
| Loading, empty and error states (menu 500, bill 500, lost response, WebSocket drop) | PASS | e2e "failure:" ×7 |
| Keyboard-only sign-in and billing; focus moves into dialogs; Escape closes | PASS | e2e "a11y" |
| Accessible names, landmarks, contrast spot checks | PASS | e2e; one soft note: the photo button's accessible name is long |
| Browser console errors | PASS | Only the deliberately injected 500s in failure specs log errors |

### Screenshots (from the automated run)

| | |
|---|---|
| ![Dashboard](screenshots/dashboard-1366.png) | ![QR orders](screenshots/qr-orders-1366.png) |
| ![Food billing on a phone](screenshots/food-billing-375.png) | ![Guest QR menu on a phone](screenshots/guest-qr-menu-375.png) |

---

## Update, 23 Nov 2026: behaviour changes from the performance fixes

- Bill history shows **Load more** instead of an all-history total. A selected
  day still shows exact whole-day bills, cancelled count and takings.
- The cafe till lists the latest 200 bills, but its day totals cover the whole
  day. If totals cannot load it shows "—" rather than a partial figure.
- CSV export has no 20,000-row limit. A third simultaneous export is refused.
