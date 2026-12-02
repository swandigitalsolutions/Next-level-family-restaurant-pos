# API inventory

_From `pos/aws/backend/src/server/index.ts` and the handlers it mounts (after the `sec/audit` merge, 1 Dec 2026). Staff authentication = `Authorization: Bearer <session JWT>` from `/api/auth/login`, re-checked against Postgres on every request (role, active, sign-out cutoff). Role checks for callables live inside the handlers (`lib/authz.ts`). Every `/api/*` response is `Cache-Control: no-store` unless stated; CloudFront never caches `/api/*` or `/ws`._

Role groups: **OPERATIONAL** = billing, manager, admin · **MANAGE** = admin, manager · **BILLING_ROLES** = admin, manager, billing · **CAFE_ROLES** = admin, manager, cafe_billing · **KITCHEN_ROLES** = admin, manager, kitchen · **OPS_ROLES** = admin, manager, billing, cafe_billing, kitchen · **DASHBOARD_ROLES** = admin, manager, owner, billing · **AUDIT_ROLES** = admin, owner.

## HTTP routes

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | public | `{ok, db, realtime:{total, byChannel, fanout?}, time}`; 503 when the DB is down. ALB/ECS health check |
| GET | `/api/credits/photos` | public | Photo attribution (CC BY/BY-SA); `public, max-age=3600` |
| POST | `/api/auth/login` | public (rate-limited per IP and per username; account lockout in Postgres; WAF rate rule) | Username + password → session token (12 h) and user |
| GET | `/api/auth/me` | session | Current user (same shape as login) |
| POST | `/api/auth/logout` | session (always 200) | Server-side sign-out: tokens issued before now are refused, live sockets closed by the sweep |
| POST | `/api/callable/:module/:action` | session (checked before the body is read; unknown module 404) | All staff actions, see below; body ≤ 2 MB |
| POST | `/api/callable/catalogAdmin/uploadItemImage` | session, MANAGE | Dish photo upload (base64), body ≤ 20 MB; WAF body-size rule exempt |
| GET | `/api/reports/export?type=&from=&to=` | session, admin/manager | Streamed CSV of bills; max `EXPORT_MAX_CONCURRENT` (2) per task, else 429; audited |
| GET | `/api/qr/menu/:token` | public (rate-limited per IP and per table/session) | Guest menu for a table QR |
| POST | `/api/qr/orders` | public (per-IP and per-table limits; WAF rate rule) | Guest places an order → rings reception (`live_orders`) |
| GET | `/api/qr/orders/:ref` | public (guest session header) | Guest order status |
| GET | `/api/qr/tables/:token/orders` | public (guest session header) | Guest's orders at the table |
| GET | `/api/website/menu` | `X-Api-Key` | Public website menu |
| POST | `/api/website/orders` | `X-Api-Key`; **503 unless `WEBSITE_ORDERS_ENABLED=true`** | Website pre-order (phase 2) |
| GET | `/api/website/orders/:id` | `X-Api-Key`; 503 when off | Website order status |
| POST | `/api/razorpay/webhook` | Razorpay signature over the raw body; 503 when off | Payment captured → order CONFIRMED → rings reception (`website_orders`) |
| GET (upgrade) | `/ws?token=<session>` | session token in the query (browsers cannot set headers); closed 4401/4403 otherwise | Realtime feed; channels by role: admin/manager → live_orders, website_orders, kitchen; billing → live_orders, website_orders; kitchen → kitchen; cafe_billing, owner → none. Heartbeat every 30 s; revalidated every 15 s |
| GET | `/assets/*` | public | Dish photos and brand files from `ASSETS_DIR` (EFS), 7 d cache |
| GET | `/assets/menu/thumb/:file.webp` | public | 480 px thumbnail, generated on first request and stored on EFS |
| GET | `/`, any extension-less path | public | SPA shell (`index.html`, no-cache) incl. `/menu/<token>`; hashed bundles 1 year immutable, pre-compressed br/gz |

## Callable actions (`POST /api/callable/<module>/<action>`)

| Module | Action | Roles | Purpose |
|---|---|---|---|
| billing | `createBill` | OPERATIONAL (CAFE bills: cafe_billing, billing, manager, admin) | Counter/cafe bill; idempotent by `client_ref`; gap-free numbering |
| billing | `findBillByClientRef` | cafe_billing, billing, manager, admin | Recover a bill after a lost response |
| billing | `openTable` / `settleTable` / `releaseTable` | OPERATIONAL | Table tab lifecycle; settle issues the bill(s) |
| billing | `voidBill` | manager, admin | Cancel a bill with a reason (append-only void) |
| catalogAdmin | `upsertCategory`, `deleteCategory`, `upsertCatalogItem`, `deleteCatalogItem`, `uploadItemImage` | MANAGE | Menu editing (delete = deactivate) |
| dashboard | `getRollingStats` | DASHBOARD_ROLES | Dashboard figures |
| dashboard | `rebuildStats` | admin | Rebuild stats caches |
| kitchen | `acceptOrderToKitchen` | BILLING_ROLES | QR/website order → kitchen ticket (rings `kitchen` once; quiet status update to `live_orders`/`website_orders`) |
| kitchen | `setKitchenTicketStatus` | KITCHEN_ROLES | QUEUED → PREPARING → READY → DONE (quiet updates to kitchen and the reception board) |
| qrOrdersAdmin | `setQrOrderStatus`, `pushQrOrderToBill` | OPERATIONAL | Reception QR board actions |
| websiteOrdersAdmin | `setWebsiteOrderStatus`, `addItemsToWebsiteOrder`, `settleWebsiteOrder` | OPERATIONAL; module 404 when website ordering is off | Website order board |
| staffAdmin | `listStaff`, `createStaff`, `updateStaff`, `deactivateStaff` | admin | Staff accounts (password changes end sessions) |
| tablesAdmin | `createTable`, `updateTable`, `regenerateQrToken` | MANAGE | Tables and QR codes |
| queries | `listCategories`, `listCatalogItems` | OPS_ROLES | Menu reads |
| queries | `listTables`, `getTableSession`, `saveTableSession`, `listWebsiteOrders`, `getWebsiteOrder`, `qrAdminTables`, `qrAdminOrders`, `qrPulse` | BILLING_ROLES | Till and board reads |
| queries | `listBills`, `dayTotals` | BILLING_ROLES + CAFE_ROLES | Bills and day totals |
| queries | `getBill` | BILLING_ROLES + CAFE_ROLES + owner | One bill |
| queries | `listOrders` | BILLING_ROLES + owner | Orders list |
| queries | `auditLog` | AUDIT_ROLES | Audit log |
| queries | `dashboard` | DASHBOARD_ROLES | Dashboard |
| queries | `listKitchenTickets` | KITCHEN_ROLES | Kitchen screen |

`loginWithPassword.ts` exists in `handlers/callable` for the old Lambda design and is not mounted (login is `/api/auth/login`).

## Realtime events (server → browser)

| Channel | Type | Rings? | Raised by |
|---|---|---|---|
| live_orders | `qr_order.created` | reception | guest QR order |
| live_orders | `qr_order.status` | no (board refresh) | reception status change; accept to kitchen; kitchen progress (T-11) |
| website_orders | `order.confirmed` | reception | Razorpay webhook |
| website_orders | `order.status`, `order.items`, `order.settled` | no | website board actions; accept; kitchen progress (T-11) |
| kitchen | `ticket.created` | kitchen | accept to kitchen (once per order) |
| kitchen | `ticket.updated` | no | ticket status changes, cancellations |

With `REALTIME_FANOUT=pg` every event also reaches sockets on the other ECS tasks exactly once.
