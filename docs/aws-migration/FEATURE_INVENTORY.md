# Feature inventory: Next Level Family Restaurant POS

_Owner: QA agent. Built 30 Nov 2026 from the **source**, not from earlier documents:
the routes in `pos/aws/backend/src/server/index.ts`, the callable handlers in
`src/handlers/callable/*.ts` and `src/handlers/http/*.ts`, the role lists in
`src/lib/config.ts`, the web routes in `pos/web/src/App.tsx`, the screens in
`pos/web/src/screens/`, the role matrix in `pos/web/src/lib/nav.ts` and
`pos/PRINTING.md`._

## How to read this

- **Roles** are the server-side rule (the `assertRole` list in the handler), which
  is what actually protects the action. The web nav mirrors it, but only for
  wayfinding. `OPS` = admin, manager, billing. `MANAGE` = admin, manager.
- **Endpoint**: `C module.action` is `POST /api/callable/<module>/<action>` with a
  staff session (`Authorization: Bearer`). Other paths are written out in full.
- **Coverage** cites the existing tests: `B:` backend `pos/aws/backend/test/<file>`,
  `W:` web vitest `pos/web/src/**/<file>`, `E:` browser suite
  `pos/web/e2e/audit.e2e.mjs` (spec name), `Q:` new QA tests added on branch
  `qa/regression` (`qa-*.test.ts`, test IDs QA-xx / T-xx).
- **AWS impact** is against the target in `AWS_MIGRATION_PLAN.md`
  (CloudFront → ALB → ECS Fargate arm64, RDS PostgreSQL 16, EFS for photos,
  Secrets Manager). `None` means the feature only needs the container and the
  database to behave as they do locally.
- **Test status** is from the runs on 30 Nov 2026 (see `QA_TEST_REPORT.md`):
  `Pass` = every listed test passed on the final code. `Fixed` = a defect was found
  and fixed on this branch, with its tests now passing. `Open` = a defect is recorded
  and not fixed. `Not testable here` = needs hardware or AWS.

## 1. Sign-in, sessions and staff

| ID | Feature | Roles | Endpoint(s) | Screen | Existing coverage | AWS migration impact | Test status |
|---|---|---|---|---|---|---|---|
| F-01 | Staff sign-in (Werkzeug scrypt/pbkdf2 hashes in Postgres, 12-hour JWT) | any staff | `POST /api/auth/login` | `/login` (Login.tsx) | B:server-e2e, staff-lifecycle; W:Screens "login"; E:login ×4 | `JWT_SECRET` from Secrets Manager. It must be **the same value on every task**, or a session signed by one task fails on the other | Pass |
| F-02 | Account lockout and sign-in rate limits (per person, per address, spraying ceiling) | public | `POST /api/auth/login` | `/login` | B:login-guard (13), security-server, scalability | Lockout state is in Postgres (`auth_throttle`), so it is shared across tasks. The **address** comes from `X-Forwarded-For`: behind CloudFront + ALB this needs `TRUST_PROXY` hops set correctly (Security agent owns this). The per-minute route limits live **in memory per task**, so 2 tasks double the ceiling | Pass (locally, 1 hop) |
| F-03 | Session check / who am I | any staff | `GET /api/auth/me` | app shell | B:server-e2e; E:session ×2 | None | Pass |
| F-04 | Server-side sign-out (revokes every older token) | any staff | `POST /api/auth/logout` | shell menu | B:security-server; E:logout | None (cut-off stored in Postgres) | Pass |
| F-05 | Role read fresh from Postgres on every request (promotion/deactivation takes effect on the next tap) | any staff | all callables | — | B:staff-lifecycle, server-e2e, customer-journey; Q:QA-R5 | None | Pass |
| F-06 | Staff management: list, create, edit role/name, reset password (≥ 8 chars), deactivate/reactivate; last admin protected | admin | C staffAdmin.listStaff / createStaff / updateStaff / deactivateStaff | `/staff` (Staff.tsx) | B:staff-lifecycle (15), nov-2026-audit; W:Staff.test; E:staff | None | Pass |
| F-07 | Role-based screens (6 roles) and server-side role matrix | all | every callable, `/api/reports/export` | nav, `App.tsx` route guard | B:role-matrix (unit), full-service (8 reads, live); W:nav.test; E:authz ×2; **Q:QA-R1–R5 (every action × every role, live)** | None | Pass |

## 2. Tills and money

| ID | Feature | Roles | Endpoint(s) | Screen | Existing coverage | AWS migration impact | Test status |
|---|---|---|---|---|---|---|---|
| F-10 | Food counter sale (untaxed) | OPS | C billing.createBill `type:FOOD` | `/billing` Direct sale | B:billing, catalog-prices, full-service; W:Billing.test; E:billing food | None | Pass |
| F-11 | Bar counter sale (per-line GST at the menu rate) | OPS | C billing.createBill `type:ALCOHOL` | `/alcohol` | B:catalog-prices, money; E:billing bar; Q:QA-M5, T-06b/d/e | None | **Fixed** (T-06: tax now on the post-discount value) |
| F-12 | Outside-cafe till (untaxed, own CAFE series) and its day total | cafe_billing + OPS | C billing.createBill `type:CAFE`; C queries.dayTotals / listBills `kind:CAFE` | `/cafe` (Cafe.tsx) | B:billing, catalog-prices, scalability; W:Screens "cafe till"; E:cafe ×2 | None | Pass |
| F-13 | Prices, names and tax rates taken from the menu, never from the till | OPS, cafe | all bill/table/QR/website writes | — | B:catalog-prices (12), audit-findings; E:prices ×2 | None | Pass |
| F-14 | Table service: open, add/save lines, release an empty table | OPS | C billing.openTable / releaseTable; C queries.listTables / getTableSession / saveTableSession | `/billing` Tables tab | B:billing, table-release, audit-findings; E:table ×2 | None | Pass |
| F-15 | **Alcohol/food bill split**: a mixed table settles into a FOOD- and an ALC- bill; discount split pro-rata, remainder on the last bill; only ALC is taxed | OPS | C billing.settleTable | `/billing` Settle sheet | B:money, billing, full-service, customer-journey; W:Billing.test; E:billing mixed table, print; **Q:QA-M1–M4, T-06a/c/d** | None | **Fixed** (QA-D1 rounding, T-06 tax after the discount) |
| F-16 | Discount entry in ₹ or %, refused above the pre-tax bill | OPS | (client) + server check in createBill/settleTable | Billing.tsx | B:customer-journey; W:Billing.test; E:billing discount; Q:QA-M4 | None | Pass |
| F-17 | Payment method per bill (Cash / Card / UPI, one per bill) | OPS, cafe | `payment_method` on createBill/settleTable | Settle sheet | W:Billing.test | None | **Open** (QA-D2: server stores any string, assigned to Security) |
| F-18 | Cash tendered and change, with shortfall | OPS | client only | Settle sheet | **W:Billing.test T-05** | None | **Fixed** (T-05: save blocked while short) |
| F-19 | Gap-free bill numbering per series (FOOD-, ALC-, CAFE-, QR-, WEB-) under concurrency | — | counters row lock | — | B:counters-concurrency, customer-journey; **Q:QA-C1, C2, C6** | Holds across tasks: numbering is a Postgres row lock, not memory. RDS Multi-AZ failover mid-transaction rolls the bill back (no gap) | Pass |
| F-20 | Idempotent bill submit (`client_ref`), lost-reply recovery on reload | OPS, cafe | createBill `client_ref`; C billing.findBillByClientRef | Billing.tsx, `lib/pendingSale` | B:bill-retry, transaction-retry, full-service; W:RetrySafety; E:failure ×4 | None (unique index in Postgres) | Pass |
| F-21 | Concurrent settle of one table bills once | OPS | settleTable | — | B:transaction-retry, customer-journey; **Q:QA-C3** | None (row lock) | Pass |
| F-22 | Bills are immutable (`REVOKE UPDATE, DELETE` for `pos_app`) | — | DB grants | — | B:app-role (needs `TEST_APP_DATABASE_URL`), customer-journey; tools/verify/db-integrity | RDS: the app must use the `pos_app` secret, never the master user (D8). The server refuses to start as a superuser. **RDS's master is not a true superuser**, so that check does not catch an app wired to the master secret; verify with `db-integrity.cjs` after deploy | Pass |
| F-23 | Void (cancel) a bill: reason required, recorded in `bill_voids`, excluded from takings, stock not returned | manager, admin | C billing.voidBill | `/orders` | B:app-role, scalability; E:bill history cancel ×3; **Q:QA-C7** | None | Pass |
| F-24 | Receipt printing via the browser (80 mm, `window.print()`), two receipts for a split table | tills | client only | Receipt.tsx | W:Receipt.test; E:print, billing food | None for the server. **Real printer never tested** (PRINTING.md) | Not testable here (hardware) |
| F-25 | Stock tracking: decrement on every sale, floor at 0, oversell allowed and audited (owner decision O-1); untracked = NULL | — | createBill, settleTable, settleWebsiteOrder | Menu editor stock field | B:billing, customer-journey; E:bar stock limit; **Q:QA-C4, C5** | None (row locks) | Pass |

## 3. QR guest ordering, reception and kitchen (the two-stage alarm)

| ID | Feature | Roles | Endpoint(s) | Screen | Existing coverage | AWS migration impact | Test status |
|---|---|---|---|---|---|---|---|
| F-30 | Guest QR menu by table token | public | `GET /api/qr/menu/:token` | `/menu/:token` (GuestMenu.tsx) | B:qr-and-export, menu-card; W:Screens "guest QR menu"; E:qr ×3, seo, guest menu | The QR code embeds the **origin** it was printed from. Codes printed before the move must be reprinted for the AWS hostname (or that name kept) | Pass |
| F-31 | Guest places an order (server re-prices, alcohol taxed), retry key, per-table and per-address limits | public | `POST /api/qr/orders` | GuestMenu | B:qr-and-export, transaction-retry, scalability, security-server; **Q:QA-C6, T-12** | Per-table/per-address limits are **in memory per task**. Guest address via `X-Forwarded-For` (proxy hops) | **Fixed** (T-12: the cart now shows the tax and the stored total) |
| F-32 | Guest session (signed, table-bound) and order status tracking | public | `GET /api/qr/orders/:ref`, `GET /api/qr/tables/:token/orders` (`x-guest-session`) | GuestMenu status | B:qr-privacy (9), qr-guest-status; W:Screens "guest session" | Signed with a key derived from `JWT_SECRET`; same value on all tasks | Pass |
| F-33 | Reception board: QR orders, status (cancel rules), push to a table bill | OPS | C queries.qrAdminOrders / qrAdminTables / qrPulse; C qrOrdersAdmin.setQrOrderStatus / pushQrOrderToBill | `/qr-orders` (QrOrders.tsx) | B:audit-2026-11-21, reconnect-duplicates; W:QrOrders.test; E:qr | None | Pass |
| F-34 | **Alarm stage 1**: a new QR order rings reception (`live_orders`) | billing, manager, admin | WebSocket `/ws` broadcast | Shell AlarmBar, `src/alarm` | B:alarm-chain, server-e2e, full-service; W:SoundManager, soundEngine, realtime | **In-memory hub** (`wsHub.ts`): with 2 tasks a till connected to task A never hears an order taken on task B. Plan D4 keeps 1 task until `LISTEN/NOTIFY` fan-out exists. ALB idle timeout must exceed the heartbeat interval; CloudFront must pass WebSocket upgrades on `/ws` | Pass (1 process) |
| F-35 | **Alarm stage 2**: accepting to the kitchen rings the kitchen (`kitchen`), once per order | OPS accept; kitchen hears | C kitchen.acceptOrderToKitchen | QrOrders → Kitchen | B:alarm-chain, kitchen, reconnect-duplicates; E:qr | Same as F-34 | Pass |
| F-36 | Kitchen display and ticket lifecycle QUEUED → PREPARING → READY → DONE (jumps forward allowed; CANCELLED terminal); the kitchen never sees money | kitchen, manager, admin | C queries.listKitchenTickets; C kitchen.setKitchenTicketStatus | `/kitchen` (Kitchen.tsx) | B:kitchen, audit-2026-11-21, alarm-chain; W:Kitchen.test; E:kitchen; **Q:QA-K1 (all transitions), K2, K3** | None beyond F-34 | Pass |
| F-37 | Per-device alarm sound settings (8 synthesised tones, mute) | any staff | client only (localStorage) | SoundManager | W:SoundManager.test, soundEngine.test | None | Pass |
| F-38 | Live-feed health: heartbeat, offline banner, reconnect and catch-up, socket re-validation every 15 s | any staff | `/ws` | Shell | B:nov-2026-audit, security-server; W:realtime*, Reconnect.test; E:offline banner | ALB/CloudFront idle timeouts, plus a task replacement during deploys drops every socket (clients reconnect and catch up) | Pass |

## 4. Website pre-orders and Razorpay (phase 2, switched off)

| ID | Feature | Roles | Endpoint(s) | Screen | Existing coverage | AWS migration impact | Test status |
|---|---|---|---|---|---|---|---|
| F-40 | Public website menu (paise prices, image URLs, API key) | website (API key) | `GET /api/website/menu` | — (external site) | B:menu-card, menu-images | `PUBLIC_ASSET_BASE_URL` = the CloudFront origin; `WEBSITE_API_KEYS` from Secrets Manager | Pass |
| F-41 | Website order with 50% advance, integer paise, Idempotency-Key | website | `POST/GET /api/website/*` (only when `WEBSITE_ORDERS_ENABLED=true`) | — | B:website-order-e2e, website-idempotency, customer-journey; **Q:QA-W1** | Needs outbound internet to Razorpay (NAT, D10). Off by default | Pass |
| F-42 | **Razorpay webhook**: signature over exact bytes, amount check, idempotent by payment id, never reverts, failed→retry→paid | Razorpay | `POST /api/razorpay/webhook` | — | B:payment-webhook (8), app-role, customer-journey; **Q:QA-W2–W5** | **CloudFront/WAF/ALB must forward the body byte-for-byte** (QA-W2 proves a re-serialised body is refused). WAF body-inspection rules must not block it. Webhook secret from Secrets Manager | Pass (mock provider, no live keys) |
| F-43 | Website orders board: accept, add items, settle with balance, status | OPS | C websiteOrdersAdmin.* ; C queries.listWebsiteOrders / getWebsiteOrder | `/website-orders` (hidden: `FEATURES.websiteOrders=false`) | B:website-order-e2e, customer-journey; W:WebsiteOrders.test; E:website board switched off | Same as F-41 | Pass |
| F-44 | Feature switch: website ordering closed on the server unless enabled | — | 503 on `/api/website/*` (except menu) and the webhook | — | B:static-and-flags; Q:QA-W5 | Set in the ECS task definition | Pass |

## 5. Menu, tables, photos

| ID | Feature | Roles | Endpoint(s) | Screen | Existing coverage | AWS migration impact | Test status |
|---|---|---|---|---|---|---|---|
| F-50 | Menu editor: categories and items for food / bar / cafe, unique names, on/off, price change audited | MANAGE | C catalogAdmin.upsertCategory / deleteCategory / upsertCatalogItem / deleteCatalogItem; C queries.listCategories / listCatalogItems | `/menu` (Catalog.tsx) | B:catalog-editor, catalog-prices, audit-findings; W:Screens "catalog"; E:catalog ×4 | None | Pass |
| F-51 | Menu photos: upload (JPEG/PNG/WEBP only, re-encoded to WebP, cropped), served from `/assets`, thumbnails via `sharp` | MANAGE | `POST /api/callable/catalogAdmin/uploadItemImage` (20 MB body); `GET /assets/**` | Catalog ImageDrop | B:menu-images, nov-2026-audit, static-and-flags, audit-findings; E:image upload | Uploads go to `ASSETS_DIR` → **EFS** (D5), shared between tasks. `sharp` needs its **linux-arm64** binary in the image. CloudFront caches `/assets` for 7 days (names are content-hashed) | Pass (local disk) |
| F-52 | Photo credits page (CC BY / BY-SA) | public | `GET /api/credits/photos` | `/credits` | B:photo-credits; W:PhotoCredits.test | None | Pass |
| F-53 | Real menu seeds (202 dishes, 55 cafe items) | ops | `pos/aws/db/scripts/seed-menu.mjs`, `seed-cafe.mjs` | — | B:menu-card | Run once by the migration task after migrations | Pass (run in this QA setup) |
| F-54 | Tables and QR codes: create, rename, regenerate the token (old code dies at once), print QR | MANAGE | C tablesAdmin.createTable / updateTable / regenerateQrToken | `/tables` (Tables.tsx) | B:customer-journey; W:Screens "tables and QR codes"; E:tables | QR codes carry the origin (see F-30) | Pass |

## 6. Reporting, audit, operations

| ID | Feature | Roles | Endpoint(s) | Screen | Existing coverage | AWS migration impact | Test status |
|---|---|---|---|---|---|---|---|
| F-60 | Dashboard: rolling takings by till, payment and hour, top items, recent bills | admin, manager, owner, billing | C dashboard.getRollingStats; C queries.dashboard | `/dashboard` | B:queries, scalability, customer-journey, audit-findings; W:Screens "dashboard"; E:dashboard numbers | None | Pass |
| F-61 | **Dashboard caching**: closed days cached in `stats_day_cache`, invalidated by a void, self-healing, admin rebuild | admin (rebuild) | C dashboard.rebuildStats | — | B:scalability (3), customer-journey | The cache is in Postgres, so it is shared. The "refresh soon" timer is per task (harmless) | Pass |
| F-62 | Bill history: day view with totals, cursor paging, search by bill no / name / phone, voided bills visible | OPS, owner (cafe: CAFE only) | C queries.listOrders / listBills / getBill | `/orders` (Orders.tsx) | B:bill-search, scalability, audit-findings; W:Screens "bill history"; E:bill history ×3 | Needs `pg_trgm` in the RDS parameter group (D6) | Pass |
| F-63 | **CSV export** (streamed, formula-safe, at most 2 at once) | admin, manager | `GET /api/reports/export?type&from&to` | Bill history download | B:qr-and-export, scalability; E:csv export; Q:QA-R3 | Long streamed response through CloudFront/ALB (timeouts); the concurrency cap is per task | Pass |
| F-64 | **Audit log** (append-only): every money, menu, staff, void and export action | admin, owner | C queries.auditLog | `/audit` (Audit.tsx) | B:staff-lifecycle, scalability, queries; W:Screens "audit log"; E:audit log | None (DB grants) | Pass |
| F-65 | Health check (database + live terminal count) | public | `GET /api/health` | — | B:server-e2e | ALB target-group health check and the deploy smoke test use it | Pass |
| F-66 | Security headers / CSP, no-store on the API, compressed JSON, SPA fallback, hashed assets cached | — | all | — | B:security-server, static-and-flags | CloudFront must not strip or override the app's headers, and must not cache `/api/*` | Pass |
| F-67 | Startup safety: refuses without `JWT_SECRET`, with mock payments in production, as a DB superuser, or to a remote DB without TLS | — | process start | — | B:security-server, db-tls | RDS requires TLS (`rds.force_ssl=1`): `DATABASE_URL` needs `sslmode`/CA (`DB_CA_PEM`). See F-22 for the master-user caveat | Pass |
| F-68 | Light/dark theme, responsive layouts, phone tab bar | any | client | Shell, ThemeToggle | W:nav.test; E:responsive ×3, a11y ×4 | None | **Fixed** (T-09 phone nav at 360 px; T-10 login label) |

## 7. Asked about, and not in the product

These were checked in the source. They are **not** features of this POS, so
there is nothing to test and nothing to migrate:

| Category | What exists instead |
|---|---|
| Separate inventory / purchasing module | None. The only stock is `catalog.stock_qty` per item (F-25), edited in the menu editor. No suppliers, purchase orders or goods-received notes |
| Expenses / expense reports | None |
| Refunds | None. The only correction is **voiding** a whole bill (F-23), which removes it from takings but returns no stock and records no money going back |
| Split tender (several payment methods on one bill) | None. One `payment_method` per bill (F-17). A mixed table's two bills share it |
| Customer accounts / loyalty / CRM | None. Name and phone are free text on the bill and the QR order |
| Reservations | None |
| GST e-invoicing / IRN | None. The receipt shows the GSTIN when set (PRINTING.md) |
| Printer drivers, cash drawer kick, reprint queue | None (browser printing only, PRINTING.md "Known gaps"). Reprinting is done from Bill history |
| Multi-branch | None (one restaurant) |
| Cognito / Lambda / API Gateway paths in `src` | Present but **dormant**: the server replaces them (`server/localIdentity.ts`, `wsHub.ts`). Not used on ECS |
