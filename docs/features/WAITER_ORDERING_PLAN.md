# Waiter tablet ordering: implementation plan (FEAT-W)

Owner: Developer (`-ca`). Reviewers: Security (`-61`), Tester (`-d9`). Manager: `-f5`.
Branch: `feat/waiter-ordering` in a new worktree `wt/waiter`, cut from `main` **after** qa/regression and sec/audit are merged. Until then, read the code and write failing tests only.

## Core decision: reuse the QR order pipeline, don't build a second one

The QR table order flow already does what the spec describes:

| Spec step | Existing code it reuses |
|---|---|
| Order waits for reception approval | `qr_orders.status = 'NEW'`, shown on the billing **Live Orders** board via the `live_orders` WS channel, which rings |
| Billing accepts → KOT exactly once | `kitchen.ts acceptOrderToKitchen`: `SELECT … FOR UPDATE` plus a unique index on `kitchen_tickets (source, source_id)`, with `created:false` on a repeat accept |
| Kitchen PREPARING / READY / DONE | `setKitchenTicketStatus`, mirrored back to `qr_orders.kitchen_status`, with the T-11 broadcast on `live_orders` |
| Goes onto the table bill | `qrOrdersAdmin.ts` push-to-bill: the lines are added to the open `table_sessions` row, `pushed_to_bill=true`, status `SERVED`. The bill is then settled with the existing billing flow |
| Server-side pricing and tax | the QR line pricing, moved out of `qrApi.ts` into a shared `lib/qrLines.ts` (see correction 1), never client prices |
| Duplicate submit | `client_ref` + `request_hash` (migration 011), the QR retry key, namespaced for waiters (correction 3) |

So a waiter order **is a `qr_orders` row with `origin='waiter'`**, created by an authenticated waiter instead of a guest session. There's no new order table, KOT table, menu or billing path.

### Status names (spec → DB, labels only in the UI)
PENDING_APPROVAL = `NEW` · ACCEPTED = `ACCEPTED` · PREPARING / READY = kitchen status · COMPLETED = `SERVED` (pushed to the bill) · REJECTED = **new** `REJECTED`.

## Migration 013_waiter_orders.sql (additive, with a rollback in `rollback/`)
- `users.role` CHECK: add `'waiter'`. Update `VALID_ROLES` / `normalizeRole` in `lib/config.ts`, the "6-role" comments, and the Cognito/local claim mapping.
- `qr_orders`: `origin text NOT NULL DEFAULT 'guest' CHECK (origin IN ('guest','waiter'))`, `waiter_uid text REFERENCES users(uid)`, `waiter_username text`, `reject_reason text`, `rejected_by_uid text REFERENCES users(uid)`, `rejected_at timestamptz`, `resubmitted_from text REFERENCES qr_orders(public_ref)`. Add `'REJECTED'` to the status CHECK. Add an index on `(waiter_uid, created_at DESC)`.
- `kitchen_tickets`: add `ordered_by_username text`, so the KOT shows the waiter's name.
- A `counters` row `('waiterOrder', 0, 'WTR')`, so waiter order numbers read `WTR-…`.
- Re-check that the `pos_app` grants (002 / 012) still hold and the 005 lockdown covers the new columns. Update the VPS + AWS verify scripts to expect 13 migrations.

## Backend
1. **Role matrix** (`lib/config.ts`): add `WAITER_ROLES = ['waiter']`. A waiter is in **no** existing role list (BILLING / MANAGE / KITCHEN / AUDIT / CAFE), so every existing callable already returns 403. Prove it with a test that calls every dispatched callable as a waiter.
2. **New callable `handlers/callable/waiter.ts`** (waiter only; manager/admin may read for support):
   - `listTables`: table no, status, whether there's an open waiter order and its status. No bill money.
   - `getMenu`: reuse the catalog query the QR menu uses: active items, categories, price, veg flag, availability, photo.
   - `createOrder { tableId, items:[{itemId, qty, note}], note, clientRef }`: validates the table, that the items are active and in the RESTAURANT channel, and that qty is an integer 1..50. Prices and tax come from the server. The `clientRef` idempotency key returns the same order on a retry. Inserts `qr_orders` with `origin='waiter'`, `status='NEW'`, `waiter_uid`. Audits `waiter_order.create`. Broadcasts `qr_order.created` on `live_orders`, so billing rings exactly as for a QR order.
   - `listMyOrders`: only the caller's own orders for today (ownership check: `waiter_uid = caller.uid`).
   - `resubmitOrder { ref, items, note, clientRef }`: only the owner, only from `REJECTED`. Creates a new order with `resubmitted_from=ref`, so the history is kept.
3. **Reject** (in `qrOrdersAdmin.ts`, BILLING_ROLES): `NEW → REJECTED` only. It requires a reason (1..300 characters), takes a row lock, and returns 409 if the order is not NEW. Audits it and broadcasts.
4. **Accept**: the existing `acceptOrderToKitchen`. Copy `waiter_username` into `kitchen_tickets.ordered_by_username`. Only NEW waiter orders can be accepted (409 on REJECTED). Add no new KOT code.
5. **Realtime**: add a `waiter` channel to `BroadcastChannel`, `pgFanout.KNOWN_CHANNELS` and the `wsHub` role map (`waiter: ['waiter']`). Payloads carry **only `{type, ref}`**, never items or money. The waiter screen refetches through `listMyOrders`, which checks ownership. Emit on accept, reject, every kitchen status change and push-to-bill. A waiter never subscribes to `live_orders` or `kitchen`.
6. **Staff admin**: `staffAdmin.ts` already creates, edits and activates/deactivates users once `'waiter'` is a valid role. "Waiter activity" is a manager/admin view filtered from the existing audit log by actor (waiter_order.create / resubmit) plus counts from qr_orders.

## Web (`pos/web`)
- **Login routing**: role `waiter` → `/waiter`. Every other route is guarded, and the server is the real guard.
- **`screens/waiter/`** (tablet-first: 768/1024 landscape and portrait, and it still works at 360):
  - **Tables**: a grid of large cards (≥ 64 px), each with its status and the order's status chip.
  - **Order**: category tabs, search, and item cards with photo, price, veg mark and availability (unavailable items disabled); the cart drawer with qty ±, remove, notes per item and for the order; the total from the server's quote; Submit (disabled while it's sending, and keeps the same clientRef on a retry).
  - **My orders**: Pending / Accepted / Preparing / Ready / Rejected (with the reason and an "Edit & resubmit" button). It's live over WS, with an offline banner and a refetch on reconnect.
  - Loading, empty and error states. Reuse `components/ui.tsx`, the tokens and the theme. Don't restyle existing screens.
- **Billing Live Orders board**: a **"Waiter Orders"** section or filter (by origin) showing the waiter's name. Add **Reject** (a modal with a required reason) beside the existing Accept.
- **Kitchen screen**: show "Waiter: <name>" on the ticket when it's set. No other change.
- **Staff admin**: `waiter` in the role picker. An activity view for manager/admin.

## Tests (TDD: each one fails before the code exists)
- Backend integration: the spec's 13-step flow end to end (admin creates a waiter → … → bill settled, with totals equal to the DB).
- The KOT is created exactly once: 20 parallel accepts on one order give 1 ticket.
- Parallel waiters (10 × 5 orders) give unique order numbers and no lost orders. Several orders on the same table land on one table session.
- Duplicate submit with the same clientRef gives 1 order. A different body with the same key gives 409.
- Reject: a reason is required, REJECTED can't be accepted, a resubmit links to the old order, and only the owner can resubmit.
- Role matrix: a waiter gets 403 on every billing, admin, report, catalog-write, stock and bill callable. Other roles get 403 on `waiter.createOrder`. Waiter A can't read waiter B's orders.
- An inactive item, a wrong channel, qty 0/51/1.5 or an unknown table all give 422. Client-sent prices are ignored.
- WS: a waiter receives only `{type, ref}` on `waiter`, never `live_orders` or `kitchen`. The kitchen never sees money.
- Web vitest for the cart, the state chips and reject-reason validation. One e2e spec for the waiter → billing → kitchen → waiter flow.
- The existing QR, website, till and kitchen suites stay green.

## Corrections after checking the code (approved by the manager, 2 Dec 2026)

**Sequencing.** `main` still prices QR lines with the old tax rounding;
`qa/regression` has the T-12 per-line paise rule. Migration 013, roles and the
failing tests come first; the `qrLines.ts` and `tableSession.ts` extractions
follow once `qa/regression` is merged into `main` and then into this branch.

Where this section and the text above disagree, this section wins.

1. **Pricing.** `lib/pricing.ts` (`priceCart`) is the website path only. QR
   orders are priced inline in `qrApi.ts`: the catalog row decides the kind,
   qty is an integer 1..`MAX_QR_LINE_QTY`, `stock_qty <= 0` is refused, price
   is `round2`, and tax is per line via `lineTaxPaise(toPaise(lineTotal), rate)`
   from `lib/money` (alcohol only). That loop moves into `lib/qrLines.ts` **in
   its own commit, with the existing QR suites green, before any waiter code
   uses it**. Behaviour is unchanged.
2. **Menu.** The QR menu is every active `food` and `alcohol` item; cafe is
   excluded by `kind`, not by a "RESTAURANT channel" filter. The waiter menu
   uses the same query. A veg mark is shown only if the catalog has a column
   for it; none is invented.
3. **Retry key.** `qr_orders.client_ref` has one global unique index (011)
   shared with guest phones. Waiter keys are stored namespaced as
   `w:<uid>:<clientRef>`, and the replay check compares `waiter_uid` and
   `table_id` (not the guest session). `request_hash` for a waiter is sha256 of
   `[tableId, lines(id, qty, note), note]`. **`qrApi` refuses a guest
   `client_ref` that starts with `w:` (422)**, so a guest can't pre-claim or
   probe a waiter key. There is a test for this.
4. **Counters.** `CounterName` in `lib/counters.ts` is a TS union with a
   `PREFIX` map. `waiterOrder` is added there as well as the `counters` row.
5. **Accept.** `kitchen.acceptOrderToKitchen` blocks only `CANCELLED`/`SERVED`
   for QR. `REJECTED` is added explicitly (409). It copies `customer_name` to
   the ticket today, so `ordered_by_username` is a real code change there.
6. **Push-to-bill and status changes.** `pushQrOrderToBill` blocks only
   `CANCELLED`; it must also refuse `REJECTED`, with a test.
   `setQrOrderStatus` / `legalQrTransition` treat `REJECTED` as terminal (no
   `REJECTED → ACCEPTED` on that path), and `QR_STATUSES` includes it.
7. **customer_name** is `NOT NULL DEFAULT 'Guest'`. A waiter order stores the
   waiter's full name there, so the existing boards and ticket read sensibly,
   plus `waiter_username`.
8. **Roles.** The `users.role` CHECK is in 001. `wsHub.CHANNELS_BY_ROLE` is
   `Record<Role, …>`, so adding `'waiter'` to `VALID_ROLES` makes tsc demand a
   waiter entry. The `byChannel` stats and `pgFanout.KNOWN_CHANNELS` also list
   the channels. The local auth claim is built in `server/event.ts` from
   `users.role` through `normalizeRole`; no other mapping is needed.
   `staffAdmin` validates against `VALID_ROLES`.

### Answers and decisions (manager, 2 Dec 2026)

- **Item notes (Q1):** yes. An optional line `note`: trimmed, at most 140
  characters, control characters stripped. Shown on the KOT and the billing
  card as text only (no `innerHTML`). The QR guest path is unchanged.
- **Free tables (Q2):** a waiter may order on a table with no open session.
  Push-to-bill opens the session as it does today. The table grid shows
  "order pending" from the `qr_orders` state.
- **Reject (Q3):** billing roles only (billing, manager, admin).
- **Waiter activity (Q4):** a dedicated read-only `waiterActivity` query for
  admin, owner and manager. It returns only `waiter_order.*` entries plus
  per-waiter counts (orders, accepted, rejected) for a date range. The general
  audit log is **not** opened to the manager.
- **Waiters see prices** and the server-quoted total; the Tables screen shows
  no bill money.
- **`WTR-` numbers stay off customer receipts** (the KOT shows them).

### Change 1: the waiter cancels their own pending order (manager, 2 Dec 2026)

Supersedes "no waiter cancel in v1". As in captain apps, nothing has reached
the kitchen while an order is NEW, so no approval is needed.

- `waiter.cancelOrder { ref, reason? }`: owner only, NEW only. Row lock,
  `NEW → CANCELLED`. Accepted, rejected or cancelled orders → 409. The reason
  is optional here. Audited as `waiter_order.cancel` with the role and reason.
  Broadcast on `live_orders` with a type that does not ring, so the billing
  card disappears.
- After ACCEPTED the waiter cannot cancel; billing/manager/admin cancel
  through the existing path (below).

### Change 2: accept puts the lines on the table bill (manager, 2 Dec 2026)

Supersedes "push-to-bill stays manual" **for waiter orders only**. In a real
POS the KOT and the running table bill are created together; a manual push
step lets accepted food never reach a bill.

- `acceptOrderToKitchen` for `origin='waiter'`, in **one transaction**: lock
  the order, create the KOT (unique index as today), append the lines to the
  table's open `table_sessions` row (opening one if the table is free, or if
  its last bill was settled), set `pushed_to_bill=true` and
  `table_session_id`, keep status ACCEPTED. All or nothing. A repeat accept
  (`created:false`) adds nothing.
- The open-or-append code moves out of `pushQrOrderToBill` into
  `lib/tableSession.ts`, in its own commit with the QR suites green, and both
  paths call it.
- Each appended line is tagged `src: {kind:"qr", ref}`. **The tag never
  reaches a printed bill or receipt** (tested).
- Waiter-facing COMPLETED = kitchen DONE. The table grid shows "pending" while
  a table has only NEW orders, and occupied once a session is open.
- **Guest QR orders are unchanged**: manual push-to-bill, untagged lines.

### Cancelling an accepted, auto-billed waiter order (approved)

Today `lib/kitchenCancel.ts` refuses once the ticket is DONE and otherwise
closes the ticket; it never touches `table_sessions`. That was safe because a
pushed guest order is SERVED and cannot be cancelled. An auto-billed waiter
order stays ACCEPTED, so without this a cancel would leave its lines charged.

1. Cancel (`setQrOrderStatus → CANCELLED`, billing/manager/admin) of an
   ACCEPTED waiter order whose ticket isn't DONE: in the **same transaction**,
   lock the session, remove exactly the lines tagged with this ref, recompute
   the totals with the existing helpers, close the KOT, and audit
   `qr_order.cancel` with the caller's role, a **required** reason,
   `lines_removed` and `amount_removed`.
2. Refused with a clear 409, changing nothing, when: the ticket is DONE (the
   existing message); the session is no longer open ("already on a settled
   bill; a manager can void that bill"); or the tagged lines are not all still
   on the session exactly as added ("the table bill has been changed… remove
   its items on the table bill, then cancel"). Nothing is guessed.
3. A settled bill is voided with the existing manager `voidBill`, unchanged.
- **Rounding:** the existing T-06/T-12 helper; no new rule.
- **Tests:** `WAITER_ACCEPTANCE_TESTS.md` (next to this file) is the
  checklist. The waiter 403 matrix is generated from the dispatcher's action
  list (W-SEC-01). Each e2e spec uses its own table and order.

## Done means
The migration is applied to a fresh DB and to a copy of the seeded DB, and the rollback is tested. Backend tsc, eslint and tests pass. Web tsc, oxlint, vitest and build pass. e2e passes. Security has reviewed the diff. The tester has passed the browser test at 360/768/1024/1440 with no console errors. The README and docs are updated (roles, migration 013, test counts).
