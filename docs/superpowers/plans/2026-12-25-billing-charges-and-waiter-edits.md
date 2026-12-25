# Billing Charges and Waiter Order Edits Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an AC Hall ₹15 toggle and a Packing Charges field to Food billing, and let waiters edit/delete accepted orders through a billing-approved request that alerts the kitchen and prints an EDITED KOT.

**Architecture:** Additive only. Two migrations add bill charge columns and an `order_change_requests` table plus kitchen-ticket edit columns. Server money code stays the single source of truth, and the web preview mirrors it. Approval runs in one transaction that rewrites the order's tagged table-bill lines, the order and its kitchen ticket, then broadcasts after commit.

**Tech Stack:** Node 22+ / TypeScript / Fastify-style callable handlers / PostgreSQL (`pg`), tests with `node --test`. React 18 + Vite + vitest for web.

**Spec:** `docs/superpowers/specs/2026-12-25-billing-charges-and-waiter-edits-design.md`

## Global Constraints

- Branch `feat/billing-charges-waiter-edits` from `origin/main` `ff9c7105`. No push, no deploy, no commit to `main`.
- Commit only when the user asks (user rule overrides the skill's "frequent commits"). Steps say "checkpoint": run the suites instead.
- Backend tests run ONLY against the local throwaway cluster: `postgres://postgres@localhost:55432/posdb_test`. Before any test command, `unset DATABASE_URL` (the shell holds the live DB URL). `TEST_DATABASE_URL` must be unset or point at localhost.
- Bill line labels, exactly: `AC Hall Charges`, `Packing Charges`. Never the words "service charge".
- `AC_HALL_CHARGE = 15` (₹, server constant). `MAX_PACKING_CHARGE = 2000`.
- GST on both charges at the bill's food GST % (CGST+SGST halves rounded per line, like food lines). Discount reduces item value only.
- Charges only on FOOD bills (Food billing screen: counter `createBill` type FOOD and table `settleTable`'s food group). Never ALCOHOL, CAFE or website.
- Owner's account bills: charges forced to 0.
- Identity for every bill: `grand_total = subtotal − discount + ac_charge + packing_charge + tax + round_off`, and `tax = Σ line taxAmount + charges_tax`.
- Waiter edit window: order accepted and kitchen ticket QUEUED/PREPARING/READY, table session open. Pending (NEW, no ticket) orders are edited directly.
- Existing behaviour unchanged when the new options are unused. All existing tests pass unchanged (baseline: web 567/567; backend recorded in Task 0).
- Handlers fail gracefully: `HttpError` with an actionable staff message. Broadcast failures are logged, never thrown.

## Review Focus

1. **Retried/double-tapped counter bill with AC on.** The retry must produce the same bill (charges inside `cartSignature`/pending record). Test in Task 6 (signature changes when AC toggles) and Task 3 (same `client_ref` replays the same charges).
2. **Approving a request after the table was settled or the food served.** Expect a clean 409 that auto-rejects the request with a note, and nothing changed. Test in Task 8.
3. **Two billing staff approve the same request at once / double-tap Approve.** Expect one change applied and the second call to return the same APPROVED result. Test in Task 8.
4. **Edit removes more of a dish than is still on this table** (part moved via Move items). Expect a refusal with a message, and no partial change. Test in Task 8.
5. **A second edit of the same ticket must ring and print again.** The alarm dedupes on event key; the request id must be the key, and the print record must be per edit. Test in Task 9 (print claim per `edited_at`) and Task 12 (second edit prints again).

---

### Task 0: Baseline and local database

**Files:** none

- [ ] **Step 1:** Local cluster on 55432 is running with `posdb_test` and migrations 001–022 applied (done in session; re-run `pg_ctl start` if needed).
- [ ] **Step 2:** Record the baseline. Run `cd pos/aws/backend && unset DATABASE_URL && npm test` and note the pass count in the plan's progress notes. Web: `cd pos/web && npm run check`. Expected: 567 passed, build OK.

### Task 1: Migrations 023 and 024

**Files:**
- Create: `pos/aws/db/migrations/023_bill_charges.sql`, `pos/aws/db/migrations/rollback/023_bill_charges.down.sql`
- Create: `pos/aws/db/migrations/024_order_change_requests.sql`, `pos/aws/db/migrations/rollback/024_order_change_requests.down.sql`
- Test: `pos/aws/backend/test/migration-023-024.test.ts`

**Interfaces — produces:**
- `bills.ac_charge`, `bills.packing_charge`, `bills.charges_tax`: `numeric(10,2) NOT NULL DEFAULT 0 CHECK (>= 0)`.
- `order_change_requests` exactly as spec §6, plus `UNIQUE (order_ref) WHERE status='PENDING'`, `retry_key text UNIQUE`, index `(status, requested_at)`, `GRANT SELECT, INSERT, UPDATE ON order_change_requests TO pos_app`.
- `kitchen_tickets.edited_at timestamptz`, `edit_changes jsonb`, `edit_seen_at timestamptz`, `edit_printed_at timestamptz`.
- `qr_orders.edited_at timestamptz` (a pending order edited directly; shows "Edited" on the board).
- Both migrations are idempotent (`IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`), in the style of 013/014 with a header comment (why / what / rollback).

- [ ] **Step 1: Write the failing test** `migration-023-024.test.ts`:
  - `bills has ac_charge, packing_charge, charges_tax defaulting to 0` (insert a bill via `buildBillRow`/`insertBill` without them → 0).
  - `a negative charge is refused by the database` (`23514`).
  - `only one PENDING change request per order` (second insert → `23505`; an APPROVED + a PENDING is fine).
  - `migrations run twice without error` (read both files, run them again via the pool).
- [ ] **Step 2:** Run `node --require ts-node/register --test test/migration-023-024.test.ts`. Expected: FAIL (column does not exist).
- [ ] **Step 3:** Write both migrations and rollbacks. Apply to `posdb_test` with `psql -v ON_ERROR_STOP=1 -f`.
- [ ] **Step 4:** Re-run. Expected: PASS.
- [ ] **Step 5 (checkpoint):** `resetDb` still works (CASCADE covers the new table). Run `test/round-off.test.ts`: PASS.

### Task 2: Server bill math with charges

**Files:**
- Modify: `pos/aws/backend/src/lib/config.ts` (add `AC_HALL_CHARGE = 15`, `MAX_PACKING_CHARGE = 2000`)
- Modify: `pos/aws/backend/src/lib/money.ts` (`computeFoodBill`, `splitSettlement`, new `billChargesOf`)
- Test: `pos/aws/backend/test/bill-charges.test.ts`

**Interfaces — produces:**
- `export interface BillCharges { ac: number; packing: number }` and `export const NO_CHARGES: BillCharges`.
- `export function billChargesOf(acHall: unknown, packing: unknown): BillCharges`. `acHall === true` → `ac = AC_HALL_CHARGE`. Anything else → 0. `packing` is parsed with `toFloat`, must be `0 ≤ x ≤ MAX_PACKING_CHARGE` and is rounded to paise. Otherwise it throws `ValidationError("Packing charges must be between ₹0 and ₹2,000.")`.
- `computeFoodBill(items, discount, gst, charges: BillCharges = NO_CHARGES)`: the result adds `acCharge`, `packingCharge`, `chargesTax` (all rupees).
- `splitSettlement(items, discount, gst, charges: BillCharges = NO_CHARGES)`: the food `SettlementGroup` adds `acCharge`, `packingCharge`, `chargesTax`. Alcohol groups have 0. `grandTotal` includes the charges. Non-zero charges with no food lines throw `ValidationError("AC Hall and Packing charges go on the food bill. Add a food item first.")`.
- Charges tax (paise) = `lineTaxPaise(acP, gst, true) + lineTaxPaise(packP, gst, true)`. It is added into the bill's `tax`, and payable = items − discount + charges + tax, then round-off.

- [ ] **Step 1: Write failing tests** (exact values):
  - `no charges: computeFoodBill output is unchanged` (deepEqual with the 3-arg call for 3 existing fixtures from round-off.test.ts).
  - `AC on, no GST: ₹200 thali → total 215`. `computeFoodBill([{name:"Thali",price:200,qty:1}],0,0,{ac:15,packing:0})` → `acCharge 15, chargesTax 0, grandTotal 215`.
  - `AC + packing with 5% GST and a ₹20 discount`: items 500, discount 20 → taxable items 480 → item tax 2×12.00=24.00; charges 15+30 → expected `chargesTax 2.26` (AC 0.38+0.38 = 0.76, packing 0.75+0.75 = 1.50), `tax 26.26`, payable `480+45+26.26 = 551.26`, `roundOff -0.26`, `grandTotal 551`.
  - `billChargesOf`: `(true, 0)` → `{ac:15,packing:0}`. `("yes", 0)` → `ac 0`. `(false, "25.555")` → packing 25.56. `(false, -1)` and `(false, 2000.01)` throw.
  - `splitSettlement: charges ride the food bill`: food 300 + alcohol 200, AC on → food group `acCharge 15`, alcohol `acCharge 0`, and the `grandTotal` sum identity holds.
  - `splitSettlement: charges with only bar lines throw`.
  - `identity`: for each result, `subtotal − discount + ac + packing + tax + roundOff === grandTotal` in paise.
- [ ] **Step 2:** Run `node --require ts-node/register --test test/bill-charges.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement in `money.ts` / `config.ts`.
- [ ] **Step 4:** Re-run, plus `test/money.test.ts test/round-off.test.ts test/gst-food-cafe.test.ts`. Expected: all PASS.

### Task 3: Billing handlers persist and return the charges

**Files:**
- Modify: `pos/aws/backend/src/lib/billDoc.ts` (`BuildBillInput.acCharge?/packingCharge?/chargesTax?`, `BillRow.ac_charge/packing_charge/charges_tax`, `insertBill` columns)
- Modify: `pos/aws/backend/src/handlers/callable/billing.ts` (`createBill`, `settleTable`, `settledResult`)
- Modify: `pos/aws/backend/src/handlers/callable/queries.ts:45` (bill row adds `ac_charge`, `packing_charge`)
- Test: `pos/aws/backend/test/bill-charges.test.ts` (handler section)

**Interfaces:**
- Consumes: `billChargesOf`, `computeFoodBill(…, charges)`, `splitSettlement(…, charges)` from Task 2.
- Produces: request body fields `ac_hall?: boolean`, `packing_charge?: number` on `billing.createBill` (type FOOD only) and `billing.settleTable`. Sending them with type ALCOHOL/CAFE and a non-zero value → 422 `"AC Hall and Packing charges are for food bills only."`. Bill reads return `ac_charge: number, packing_charge: number`.
- Audit details of `bill.create` / `table.settle` add `ac_charge`, `packing_charge` only when non-zero.

- [ ] **Step 1: Write failing handler tests** (seed like `round-off.test.ts`):
  - `createBill FOOD with ac_hall stores ac_charge 15 and the total includes it`.
  - `createBill ALCOHOL with ac_hall is refused 422`. `CAFE with packing_charge 10 is refused 422`.
  - `owner's account ignores charges: all zero`.
  - `same client_ref retried returns the same bill (one row, same charges)`.
  - `settleTable with food+bar and packing 20 → only the FOOD bill has packing_charge 20`.
  - `settleTable with only bar lines and ac_hall → 422, session still open`.
  - `getBill / bill history row returns ac_charge and packing_charge`.
  - `a bill without the new fields is byte-identical to today` (row columns 0, totals unchanged).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Pass `charges = type === "FOOD" && !owner ? billChargesOf(body?.ac_hall, body?.packing_charge) : NO_CHARGES`, after rejecting non-food requests that carry non-zero charges.
- [ ] **Step 4:** Re-run, plus `billing.test.ts bill-retry.test.ts owner-account.test.ts full-service.test.ts`. Expected: PASS.

### Task 4: Reports, CSV and monthly report include the charges

**Files:**
- Modify: `pos/aws/backend/src/lib/csvExport.ts` (append header columns `"AC Hall Charges","Packing Charges"` at the END, after `"Cancel Reason"`, so positional readers are unaffected; `csvLine` appends `r.ac_charge, r.packing_charge`; SELECT adds both)
- Modify: `pos/aws/backend/src/lib/monthReport.ts` (`salesFor` totals add `ac_charge`, `packing_charge`; `gstFor` adds per food/cafe bill a taxed line `{rate: bill food rate, taxableP: ac+packing, taxP: charges_tax}` when ac+packing > 0; PDF rows add "AC Hall Charges" and "Packing Charges" after "Discount")
- Modify: `pos/web/src/lib/types.ts:356` (totals add `ac_charge`, `packing_charge`), `pos/web/src/screens/Reports.tsx:157` (two rows)
- Test: `pos/aws/backend/test/bill-charges.test.ts` (report section), existing `qr-and-export.test.ts`/`month-report.test.ts` updated only where they assert the exact header

**Interfaces — consumes:** bill columns from Task 1, filled by Task 3.

- [ ] **Step 1: Failing tests:** `CSV header ends with AC Hall Charges,Packing Charges and a row carries 15.00/0.00`; `salesFor totals ac_charge/packing_charge sum the bills`; `gstFor taxable includes the charges at the food rate and tax equals Σ bill.tax`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The bill's food rate = the first item's `taxRate` (all food lines share it); if none, 0.
- [ ] **Step 4:** Run the new and existing report tests. Expected: PASS.

### Task 5: Web bill preview mirrors the server

**Files:**
- Modify: `pos/web/src/lib/billMath.ts`
- Test: `pos/web/src/lib/billMath.test.ts` (create if absent, else extend)

**Interfaces — produces:**
- `export const AC_HALL_CHARGE = 15; export const MAX_PACKING_CHARGE = 2000;`
- `export interface PreviewCharges { ac: number; packing: number }`
- `previewBills(lines, discount, foodGst = 0, charges: PreviewCharges = { ac: 0, packing: 0 })`: the FOOD `PreviewBill` gains `acCharge`, `packingCharge`. ALCOHOL has 0. Same tax/round-off math as Task 2.
- `export function packingError(raw: string): string | undefined` → `"Packing charges can't be negative."` / `"Packing charges can't exceed ₹2,000."` / undefined.

- [ ] **Step 1: Failing tests:** the same numeric cases as Task 2 (215; 551 with tax 26.26 and roundOff −0.26; food+bar split), and `no charges → identical output to the 3-arg call`.
- [ ] **Step 2:** `cd pos/web && npx vitest run src/lib/billMath.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: PASS.

### Task 6: Food billing panel, receipt and bill history show the charges

**Files:**
- Modify: `pos/web/src/screens/Billing.tsx` (state `acHall: boolean` default false, `packing: string` default "0"; field "Packing charges" directly under the Discount `<Field>`; a labelled switch "AC Hall (+₹15)" using a real `<button role="switch" aria-checked>` or checkbox from `components/ui` if one exists; totals rows "AC Hall Charges" / "Packing Charges" when > 0; both sent as `ac_hall`, `packing_charge` in `createBill` and `settleTable`; both included in `cartSignature`, the pending-sale record and `writeDraft`; both reset in each post-bill reset block next to `setDiscount("0")`; hidden when `isBar`; disabled with hint "Charges go on the food bill" when the cart has no food lines, and when `owner`)
- Modify: `pos/web/src/screens/Billing.css` (switch row styling with existing tokens)
- Modify: `pos/web/src/components/Receipt.tsx` (`ReceiptData.ac_charge?`, `packing_charge?`; rows after Discount, before tax, only when > 0)
- Modify: `pos/web/src/lib/receipts.ts:29` (map `ac_charge`, `packing_charge`), `pos/web/src/lib/types.ts:110` (`Bill.ac_charge?`, `packing_charge?`)
- Modify: `pos/web/src/screens/Orders.tsx:241` (detail rows, same pattern as round-off)
- Modify: `pos/web/src/screens/Billing.tsx` `buildReceipts` (fallback receipt carries the food bill's charges)
- Test: `pos/web/src/screens/Billing.test.tsx`, `pos/web/src/components/Receipt.test.tsx`

**Interfaces — consumes:** `previewBills(…, charges)`, `AC_HALL_CHARGE`, `packingError` (Task 5). Request fields from Task 3.

- [ ] **Step 1: Failing tests:**
  - `AC Hall is off by default; turning it on shows "AC Hall Charges ₹15.00" and raises the total`.
  - `Packing charges field sits under Discount and adds its line when > 0`; `a negative packing shows the inline error and Settle is disabled`.
  - `createBill is called with ac_hall true and packing_charge 20` (mock `callable`, as existing tests do).
  - `after a bill, AC is off and packing is 0 again`.
  - `Bar billing shows neither control`.
  - `cartSignature differs when AC toggles` (via the pending-sale banner behaviour, or by exporting the signature builder if tests already do so).
  - Receipt: `prints AC Hall Charges and Packing Charges only when non-zero`.
- [ ] **Step 2:** `npx vitest run src/screens/Billing.test.tsx src/components/Receipt.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run, then `npm run check`. Expected: all PASS, build OK.

### Task 7: Waiter backend — direct edit, edit/delete requests, withdraw

**Files:**
- Create: `pos/aws/backend/src/lib/orderChange.ts` (pure helpers)
- Modify: `pos/aws/backend/src/handlers/callable/waiter.ts` (new actions; `waiterOrderView` additions)
- Test: `pos/aws/backend/test/waiter-edits.test.ts`

**Interfaces — produces:**
- `orderChange.ts`:
  - `export interface OrderLine { itemId: string; itemName: string; kind: string; qty: number; price: number; taxRate: number; lineTotal: number; note?: string | null }`
  - `export interface OrderDiff { added: Array<{ itemId: string; name: string; qty: number; note: string }>; removed: Array<{ itemId: string; name: string; qty: number }> }`
  - `export function diffOrderLines(before: OrderLine[], after: OrderLine[]): OrderDiff`. Quantities summed per `itemId`. A note-only change is not a change.
  - `export function keepOriginalPrices(current: OrderLine[], priced: OrderLine[]): OrderLine[]`. A line whose `itemId` is on the current order takes that line's `price`/`taxRate` (lineTotal recomputed). New items keep the menu price.
- `waiter.editOrder { ref, items, note?, clientRef }` → `{ mode: "edited" | "requested", order: WaiterOrderView }`
  - Own order only (404 otherwise). Items validated/priced with `priceQrLines(pool, items, { notes: true })` + the stock check from `placeOrder` (extract it to a shared function, behaviour unchanged).
  - status `NEW` and no `kitchen_ticket_id` → direct: under `FOR UPDATE`, update `items, subtotal, tax, grand_total, note, edited_at=now(), updated_at`; audit `waiter_order.edit` with diff; broadcast `{type:"qr_order.edited", ref: \`${ref}:${editedAtMs}\`}` on `live_orders`; `notifyWaiter`. If the row is no longer NEW under lock → 409 `"Billing just accepted this order. Send an edit request instead."`.
  - status `ACCEPTED`, ticket `QUEUED|PREPARING|READY`, session open → insert `order_change_requests` (kind `edit`, `items` = `keepOriginalPrices(current, priced)`, `retry_key = w:<uid>:<clientRef>`); audit `waiter_order.edit_requested`; broadcast `{type:"qr_order.change_requested", ref: requestId}` on `live_orders`.
  - Unchanged list → 422 `"No changes to send."`. An empty list → 422 `"To remove everything, delete the order instead."`. Ticket DONE/CANCELLED → 409 `"This order has been served. Ask billing to change the bill."`. Existing PENDING request → 409 `"An edit or delete for this order is already waiting for billing."`. The same `clientRef` replayed → returns the existing request result (`deduplicated: true`).
- `waiter.requestDelete { ref, reason, clientRef }` → `{ mode: "requested", order }`. Same window rules. `reason` is required (`reasonError` rules, max `MAX_REASON`). Audit `waiter_order.delete_requested`.
- `waiter.withdrawRequest { ref }` → `{ ok: true }`. The own PENDING request → `WITHDRAWN`, audit `waiter_order.change_withdrawn`, broadcast `qr_order.status` on `live_orders`. None pending → 409 `"Nothing is waiting for billing on this order."`.
- `waiterOrderView` adds `edited: boolean` (edited_at not null), `pending_request: { id, kind, requested_at } | null`, `last_decision: { kind, status: "APPROVED"|"REJECTED", note: string|null, at } | null` (the latest decided request). `listMyOrders` loads these with one extra query keyed by the order refs (no N+1).

- [ ] **Step 1: Failing tests:** `diffOrderLines` cases (add, remove, qty up/down, note-only = no change); `keepOriginalPrices` keeps the old price after a menu price change; `editOrder on a NEW order edits in place and sets edited_at`; `editOrder racing an accept returns 409 with the request hint`; `editOrder on ACCEPTED creates one PENDING request`; `same clientRef → same request, deduplicated`; `another waiter's order → 404`; `DONE ticket → 409`; `requestDelete needs a reason`; `withdraw sets WITHDRAWN`; `listMyOrders shows pending_request and last_decision`.
- [ ] **Step 2:** Run `test/waiter-edits.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run, plus existing `waiter*.test.ts` and `migration-013.test.ts`. Expected: PASS.

### Task 8: Billing approves or rejects requests

**Files:**
- Modify: `pos/aws/backend/src/handlers/callable/qrOrdersAdmin.ts` (`approveChangeRequest`, `rejectChangeRequest`)
- Modify: `pos/aws/backend/src/handlers/callable/queries.ts` (`qrAdminOrders` returns `change_requests`; `qrOrderRow` adds `edited_at`)
- Test: `pos/aws/backend/test/waiter-edits.test.ts` (approval section)

**Interfaces:**
- Consumes: `diffOrderLines`, `OrderLine` (Task 7); `lockSessionById`, `sessionTotals`, `releaseIfIdle` (tableSession); `assertCancellable`, `cancelKitchenTicketInTx` (kitchenCancel); `takeOffTheBill` (qrOrdersAdmin).
- Produces:
  - `qrOrdersAdmin.approveChangeRequest { id }` → `{ id, status: "APPROVED", order_ref, kind }` (BILLING_ROLES). Idempotent: already APPROVED → the same shape. REJECTED/WITHDRAWN → 409 `"This request was already <status>."`.
  - `qrOrdersAdmin.rejectChangeRequest { id, reason }` → `{ id, status: "REJECTED" }`. The reason is required (max `MAX_REASON`).
  - `queries.qrAdminOrders` response adds `change_requests: Array<{ id, kind, order_ref, order_no, table_no, waiter, reason, requested_at, added, removed, new_total }>` (PENDING, any date). `added`/`removed` from `diffOrderLines(order.items, request.items)`.
- Approval transaction (lock order: request row `FOR UPDATE`, then the order row `FOR UPDATE`, then the session via `lockSessionById`, then the ticket `FOR UPDATE`):
  - Re-check: order ACCEPTED, ticket not DONE/CANCELLED, session open. On failure: set the request to REJECTED with `decision_note` "Already served" / "Table already settled" / "Order cancelled", commit, then return 409 with the same message.
  - **edit:** `diff = diffOrderLines(order.items, req.items)`. For each item: `taggedQty` = qty of session lines tagged `src {kind:"qr", ref}` with that itemId; `newTagged = taggedQty + (afterQty − beforeQty)`; if `< 0` → 409 `"Part of this order was moved to another table. Change it there."` (request stays PENDING). Rewrite the session items: untouched lines + rebuilt tagged lines (price/taxRate/note from `req.items`), totals via `sessionTotals`. Update `qr_orders` `items/subtotal/tax/grand_total` (from `req.items`). Update the ticket `items` (mapped like `acceptOrderToKitchen`), `edited_at=now()`, `edit_changes=diff`, `edit_seen_at=null`, and if `diff.added.length && status='READY'` → `status='PREPARING'`, `ready_at=null`, and mirror `qr_orders.kitchen_status`.
  - **delete:** `assertCancellable(ticket.status)`, `cancelKitchenTicketInTx(client,"qr",ref)`, `takeOffTheBill(client, order)`, order → CANCELLED.
  - Request → APPROVED with `decided_by_*`, `decided_at`. Audit `waiter_order.edit_approved` / `delete_approved` with order_no, table_no, diff.
  - After commit: edit → broadcast `{type:"ticket.edited", ref: requestId, ticket: kitchenTicketRow(row)}` on `kitchen`. Delete → `{type:"ticket.updated", ticket:{id,status:"CANCELLED"}}`. Then `qr_order.status` on `live_orders` and `notifyWaiter(waiterUid, "waiter_order.status", ref)`. Each `.catch(log)`.
- Rejection: under lock, PENDING → REJECTED with the note; audit `waiter_order.edit_rejected`/`delete_rejected`; broadcast `qr_order.status`; `notifyWaiter`.

- [ ] **Step 1: Failing tests:** `approve edit adds and removes lines on the table bill, updates the order and the ticket with edit_changes`; `approve keeps prices of lines already on the order`; `adding to a READY ticket moves it to PREPARING`; `approve delete cancels the ticket and takes lines off the bill even while PREPARING`; `approve twice → same result, one change` (sequential and `Promise.all`); `approve after settle → 409 and the request is REJECTED "Table already settled"`; `approve after DONE → 409 "Already served"`; `removing more than is tagged (after moveItems) → 409, nothing changed`; `reject records the note and the waiter sees it`; `a till role cannot approve its way around: kitchen role → 403`; `qrAdminOrders lists the pending request with added/removed`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run, plus `kitchen.test.ts qr-*.test.ts reception-board-updates.test.ts item-void.test.ts`. Expected: PASS.

### Task 9: Kitchen backend — edited ticket view, revised KOT, Seen

**Files:**
- Modify: `pos/aws/backend/src/lib/ticketRow.ts` (adds `edited_at: string|null`, `edit_changes: OrderDiff|null`, `edit_seen: boolean`)
- Modify: `pos/aws/backend/src/handlers/callable/kitchen.ts` (`printKot` edit mode; `markEditSeen`)
- Test: `pos/aws/backend/test/kitchen-edits.test.ts`

**Interfaces — produces:**
- `kitchen.printKot { id, edit: true }` → `Kot` plus `edited: true` and `lines = [...added as {name, qty, note, sign:"+"}, ...removed as {name, qty, note:"", sign:"−"}]`, no prices. Claim: `UPDATE … SET edit_printed_at=now() WHERE id=$1 AND (edit_printed_at IS NULL OR edit_printed_at < edited_at)`. No row updated → `reprint: true` + audit `kot.reprint` (details `edit: true`). `edit: true` on a never-edited ticket → 409 `"This ticket has not been edited."`.
- `kitchen.markEditSeen { id }` → the ticket row (KITCHEN_ROLES). Sets `edit_seen_at=now()`, broadcasts `ticket.updated`. Idempotent.

- [ ] **Step 1: Failing tests:** `printKot edit lists only the changes with signs`; `first edit print is not a reprint, second is`; `after a second edit the next edit print is not a reprint`; `markEditSeen sets edit_seen and is idempotent`; `a normal printKot is unchanged`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run, plus `kitchen.test.ts kot-number.test.ts counter-kot.test.ts`. Expected: PASS.

### Task 10: Waiter screen — Edit, Delete, Withdraw

**Files:**
- Modify: `pos/web/src/lib/waiterCart.ts` (`Draft.editOf?: string | null`)
- Modify: `pos/web/src/lib/types.ts` (`WaiterOrder.edited`, `pending_request`, `last_decision`)
- Modify: `pos/web/src/screens/Waiter.tsx`, `pos/web/src/screens/Waiter.css`
- Test: `pos/web/src/screens/Waiter.test.tsx`

**Interfaces — consumes:** `waiter.editOrder`, `waiter.requestDelete`, `waiter.withdrawRequest` (Task 7).

Behaviour:
- PENDING card: **Edit order** + existing **Cancel order**.
- ACCEPTED / PREPARING / READY card with no pending request: **Edit order** + **Delete order**.
- Pending request: a note "Edit requested – waiting for billing" / "Delete requested – waiting for billing" + **Withdraw request**. Edit/Delete hidden.
- `last_decision` REJECTED and newer than the order's last edit: the note "Billing rejected your edit: <note>" (or delete).
- Edit opens `OrderView` with the draft pre-filled (as `openTable(t, resubmit)` does) and `editOf` set. The header reads "Table N · edit order". The send button reads "Save changes" for PENDING and "Send edit to billing" otherwise. Submit calls `waiter.editOrder { ref: editOf, items, note, clientRef }`. Toast: "WTR-… updated" / "Edit sent to billing".
- Delete opens a sheet like `CancelSheet` with a required reason → `waiter.requestDelete`.
- `WAITER_EVENTS` already covers `waiter_order.status`, so no new event names are needed.

- [ ] **Step 1: Failing tests:** button sets by status; the edit flow calls `editOrder` with `ref` and the edited lines; the pending request shows the waiting note and Withdraw calls `withdrawRequest`; delete requires a reason; the rejected decision shows the note.
- [ ] **Step 2:** `npx vitest run src/screens/Waiter.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: PASS.

### Task 11: Billing board — change request cards

**Files:**
- Modify: `pos/web/src/screens/QrOrders.tsx`, `pos/web/src/screens/Boards.css`
- Modify: `pos/web/src/lib/realtime.ts` (`ALARM_FOR` adds `"qr_order.change_requested": "qr"`, `"qr_order.edited": "qr"`)
- Modify: `pos/web/src/lib/types.ts` (`ChangeRequest` type matching Task 8; `QrOrder.edited_at`)
- Test: `pos/web/src/screens/QrOrders.test.tsx`, `pos/web/src/lib/realtime.test.ts`

Behaviour: pending requests render above the order list, as cards headed `<order_no> · Table <n> · EDIT REQUEST` (or `DELETE REQUEST`) `by <waiter>`. Lines are `+ 1 Paneer Tikka` / `− 2 Butter Naan` (removed struck through), "New total ₹…", or the delete reason. **Approve** → `approveChangeRequest`. **Reject** → a sheet with a required reason → `rejectChangeRequest`. An order with `edited_at` shows an "Edited" pill.

- [ ] **Step 1: Failing tests:** the card renders the diff and the reason; Approve/Reject call the right actions; Reject needs a reason; the "Edited" pill; `ALARM_FOR` maps both new events to `qr`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: PASS.

### Task 12: Kitchen screen — banner, sound, revised KOT, Seen

**Files:**
- Modify: `pos/web/src/screens/Kitchen.tsx`, `pos/web/src/screens/Kitchen.css`
- Modify: `pos/web/src/lib/realtime.ts` (`ALARM_FOR` adds `"ticket.edited": "kitchen"`)
- Modify: `pos/web/src/lib/types.ts` (`KitchenTicket.edited_at`, `edit_changes`, `edit_seen`)
- Test: `pos/web/src/screens/Kitchen.test.tsx`

Behaviour:
- A ticket with `edited_at && !edit_seen`: a red banner "ORDER EDITED – PLEASE CHECK" at the top of the card, added lines marked **+**, removed lines struck through, and a **Seen** button → `kitchen.markEditSeen`.
- `ticket.edited` flashes the screen edge like `ticket.created`.
- Auto-print: a second localStorage set `kds.printedEdits` of `${id}@${edited_at}`, recorded before the fetch. Each unseen key → `printKot { id, edit: true }`. `KotSlip` prints a heading "EDITED KOT" and the signed lines when `kot.edited`.

- [ ] **Step 1: Failing tests:** the banner and the +/− lines render; Seen calls `markEditSeen`; an edited ticket auto-prints once with `edit: true`, and a later `edited_at` prints again; the slip shows "EDITED KOT"; `ALARM_FOR["ticket.edited"] === "kitchen"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Re-run. Expected: PASS.

### Task 13: Whole-branch verification and staff note

**Files:**
- Modify: `docs/STAFF_QUICK_GUIDE.md` (a short section each for cashier, waiter and kitchen)
- Create: `docs/RELEASE_NOTES_2026-12-25.md` (what changed, migrations 023/024, deploy order, rollback)

- [ ] **Step 1:** Backend: `cd pos/aws/backend && unset DATABASE_URL && npm test && npm run build && npm run lint`. Expected: all pass, with the count = baseline + new tests.
- [ ] **Step 2:** Web: `cd pos/web && npm run check && npm run lint`. Expected: pass.
- [ ] **Step 3:** Browser check against the local server and local DB only, at tablet (768px) and desktop (1280px), console clean: (a) food bill with AC on and packing 20 prints and saves the right total; (b) the waiter edits a pending order, then edits an accepted order, billing approves, and the kitchen shows the banner and the EDITED KOT; (c) the waiter delete request is approved and the ticket leaves the board.
- [ ] **Step 4:** Write the staff note and release notes. Report results honestly, including anything not verified.
