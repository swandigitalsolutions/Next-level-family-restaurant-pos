# Billing charges and waiter order edits: design

Date: 25 December 2026 · Base: GitHub `main` at `ff9c7105` (14 Dec), the code the
live Lightsail server runs · Branch: `feat/billing-charges-waiter-edits`

## 1. Why

The owner asked for three changes to the live POS:

1. Guests seated in the AC hall pay a flat AC charge. Today the cashier has no
   way to add it to a bill.
2. Takeaway/parcel orders carry a packing cost that varies per order. Today it
   cannot be put on the bill.
3. Waiters cannot change an order once billing has accepted it. In practice
   guests add or drop dishes after ordering, so waiters need a way to edit or
   delete an accepted order. Billing must stay in control of what reaches the
   kitchen and the bill, and the kitchen must clearly notice the change.

The app is in production, so nothing else changes. Every existing flow must
work exactly as it does today when the new options are not used.

## 2. Goals, non-goals, anti-goals

**Goals**

- G1. An **AC Hall** toggle in the Food billing bill panel. Off by default.
  When on, the bill carries a line **"AC Hall Charges ₹15"**.
- G2. A **Packing Charges** amount field directly below Discount in the Food
  billing panel. Default ₹0, editable per bill. It is added to the bill as its own line.
- G3. GST applies to both charges at the bill's food GST % (owner decision, 25 Dec).
- G4. A waiter can **request an edit** (add or remove items or quantities) or **request a
  delete** of their own order after billing has accepted it, until the food
  is served (owner decision).
- G5. Billing approves or rejects each request. On approval the table bill
  and the kitchen ticket change together. The kitchen sees **"ORDER EDITED –
  PLEASE CHECK"**, hears an alert sound, and a **revised KOT marked EDITED**
  prints listing only the changes (owner decision).

**Non-goals**

- No charges on the Bar or Cafe billing screens, or on website orders (owner decision:
  Food billing only).
- No settings screen for the ₹15 amount. It is one server constant.
- No edits to guest QR orders, only waiter orders.
- No change to the existing direct cancel of a waiter order (pending: cancel
  freely; accepted and still QUEUED: cancel with a reason).
- G4 also covers pending orders: the waiter edits them directly, with no
  approval (owner decision).

**Anti-goals (a failure even if it "works")**

- The word "service charge" anywhere on the bill. Under CCPA guidelines (2022),
  a service charge cannot be added to a bill. Use "AC Hall Charges".
- A bill whose printed total, saved total and reports disagree.
- A retried or double-tapped bill that charges the AC fee twice or drops it.
- An edit that changes the bill without the kitchen knowing, or the reverse.
- Any change to what an existing bill, report or KOT shows when the new
  options are unused.

## 3. Constraints found in the code

- **Server prices everything.** Bills are computed in
  `aws/backend/src/lib/money.ts` (`computeFoodBill` for counter bills,
  `splitSettlement` for table settles, which split into a FOOD and an ALCOHOL
  bill with the discount pro-rata). The client preview (`web/src/lib/billMath.ts`
  `previewBills`) mirrors it. Both must change identically.
- **Bill identity today:** `grand_total = subtotal − discount + tax + round_off`
  (migration 014). Round-off is threaded through `billDoc.ts`, `Receipt.tsx`,
  `receipts.ts`, `Orders.tsx`, `csvExport.ts`, `monthReport.ts`, `Reports.tsx`,
  `queries.ts` and `types.ts`. The new charges must follow every one of those paths.
- **Retry safety:** a bill carries a `client_ref`. The till's `cartSignature`
  and pending-sale draft decide whether a resend is "the same sale". The charges
  must be part of both.
- **Owner's account (free) bills** force discount, tax and round-off to 0. Charges must also be 0.
- **Waiter orders are `qr_orders` rows with `origin='waiter'`** (migration 013).
  On accept, the order's lines are appended to the open table session tagged
  `src: {kind:'qr', ref}` and one kitchen ticket is created (`source='qr'`,
  unique per source+source_id). Helpers already exist:
  `takeOffTheBill` (qrOrdersAdmin.ts), `appendLinesToOpenSession`,
  `cancelKitchenTicketInTx` / `assertCancellable` (kitchenCancel.ts),
  `notifyWaiter` and `broadcast` (broadcastClient.ts).
- Kitchen ticket statuses: QUEUED → PREPARING → READY → DONE (served), plus
  CANCELLED. The kitchen auto-prints KOTs via `kitchen.printKot`.
- New tables need explicit `GRANT … TO pos_app` (see migration 020).
- Migrations are numbered. The next is **023**, and each has a
  `rollback/NNN_*.down.sql`.

## 4. Approaches considered

**Charges**

- **A. New amount columns on `bills` (chosen).** `ac_charge` and
  `packing_charge`, stored like `round_off`. Clean reports, explicit receipt
  lines, an exact total identity. Costs more: every bill display path is touched.
- B. Add them as synthetic item lines. Less work, but they would appear in dish
  sales, top-seller and stock reports. Rejected.

**Waiter edits**

- **A. A new `order_change_requests` table (chosen).** One row per request,
  with its own PENDING/APPROVED/REJECTED/WITHDRAWN life. On approval the existing
  order, session lines and kitchen ticket are updated in one transaction. The
  order/KOT state machine stays untouched.
- B. Model an edit as a new waiter order linked to the old one. That doubles WTR
  numbers and KOTs for one table order and overloads `qr_orders` status
  constraints. Rejected.
- C. Let waiters edit directly without approval. Contradicts the request. Rejected.

## 5. Design: charges (G1–G3)

**Data (migration 023_bill_charges.sql + rollback)**

- `bills.ac_charge numeric(10,2) NOT NULL DEFAULT 0 CHECK (ac_charge >= 0)`
- `bills.packing_charge numeric(10,2) NOT NULL DEFAULT 0 CHECK (packing_charge >= 0)`
- Existing rows read 0, so nothing about past bills changes.
- New identity: `grand_total = subtotal − discount + ac_charge + packing_charge + tax + round_off`.

**Server**

- `config.ts`: `AC_HALL_CHARGE = 15` and `MAX_PACKING_CHARGE` (proposal: ₹2,000,
  the same kind of guard as the discount cap).
- `createBill` and `settleTable` accept `ac_hall: boolean` and
  `packing_charge: number` **only for food-billing requests**. The client never
  sends the ₹15. The server applies `AC_HALL_CHARGE` when `ac_hall` is true.
  Packing is validated: a number, ≥ 0, ≤ max, rounded to paise.
- Calculation (both `computeFoodBill` and the FOOD group of `splitSettlement`):
  1. The discount applies to item value only, as today.
  2. `charges = ac + packing`.
  3. GST at the bill's food rate on `(items − discount) + charges`. The
     charges' tax is added to the bill's `tax` (so CGST/SGST print as one
     figure each, as today).
  4. Round-off on the full payable.
- Table settle: charges go on the **FOOD** bill. If the table has no food lines,
  the server rejects charges ("AC Hall and Packing charges go on the food bill").
- Owner's account: charges forced to 0, like discount and tax.
- Audit `bill.create` / `table.settle` details include `ac_charge` and
  `packing_charge` when non-zero.

**Food billing panel (`Billing.tsx`, kind="food" only)**

```
 Discount        [ 0      ] [₹ | %]
 Packing charges [ 0      ]         ← new, below Discount
 AC Hall         [  ○ off ]  +₹15   ← new toggle (real switch, labelled)
 GST %           [ 5      ]
 Payment mode    [ Cash ▾ ]
 ─────────────────────────────
 Subtotal               ₹500.00
 Discount               −₹50.00
 AC Hall Charges         ₹15.00    ← only when on
 Packing Charges         ₹20.00    ← only when > 0
 CGST 2.5%               ₹12.13
 SGST 2.5%               ₹12.12
 Round off               −₹0.25
 Total                  ₹509.00
```

- Both reset after each bill (toggle off, packing 0), like the discount.
- Both are part of `cartSignature`, the pending-sale record and the till draft,
  so a retried sale is identical.
- Hidden on the Bar billing screen and in Cafe. Disabled with a hint when a
  table has no food lines, or when Owner's account is chosen.

**Everywhere a bill is shown**

Receipt (printed and on screen), bill history and its detail, CSV export,
monthly report and Reports totals show "AC Hall Charges" and "Packing Charges"
as separate lines or columns, only when non-zero, positioned like Round off.
Sales totals that today use `grand_total` stay correct automatically. Any
total that today recomputes from subtotal/discount/tax must add the charges (the
builder checks each round-off site listed in §3).

## 6. Design: waiter edit and delete requests (G4–G5)

**Data (migration 024_order_change_requests.sql + rollback)**

```
order_change_requests
  id               text PK default 'ocr_' || gen_random_uuid()
  order_ref        text NOT NULL REFERENCES qr_orders(public_ref)
  kind             text NOT NULL CHECK (kind IN ('edit','delete'))
  items            jsonb            -- edit: the full new item list (id, qty, note); null for delete
  reason           text             -- delete: required; edit: optional
  status           text NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING','APPROVED','REJECTED','WITHDRAWN'))
  requested_by_uid text NOT NULL REFERENCES users(uid)
  requested_by_username text
  requested_at     timestamptz NOT NULL DEFAULT now()
  decided_by_uid   text REFERENCES users(uid)
  decided_by_username text
  decided_at       timestamptz
  decision_note    text             -- reject reason shown to the waiter
  retry_key        text UNIQUE      -- a resent request is the same request
UNIQUE (order_ref) WHERE status = 'PENDING'   -- one open request per order
GRANT SELECT, INSERT, UPDATE ON order_change_requests TO pos_app

kitchen_tickets
  + edited_at     timestamptz       -- last approved edit
  + edit_changes  jsonb             -- {added:[{name,qty,note}], removed:[{name,qty}]}
  + edit_seen_at  timestamptz       -- kitchen tapped "Seen"
```

**When a request is allowed**

- Only on the waiter's own order (`waiter_uid = caller`), with role `waiter`.
- Order accepted and its kitchen ticket is QUEUED, PREPARING or READY (not DONE,
  not CANCELLED), and its table session is still open.
- No other PENDING request on that order.
- **Pending orders (not yet accepted): edited directly, no approval** (owner
  decision, 25 Dec). Billing hasn't acted yet, so "Edit order" on a PENDING
  card replaces that order's items and totals in place (server-priced, same
  rules as placing an order). Billing's board updates live, the card shows an
  **"Edited"** tag, and the board rings as for a new order. If billing accepts
  at the same moment, the row lock decides: the edit either lands before the
  accept (billing accepts the edited order) or fails with "Billing just
  accepted this order. Send an edit request instead". The waiter's direct
  Cancel of a pending order stays as today.
- Audit: `waiter_order.edit` (pending edit) with the diff.

**Waiter screen (`Waiter.tsx`, My orders)**

- Pending cards get **Edit order** (direct, see above) next to today's Cancel.
- Accepted, Preparing and Ready order cards get two buttons: **Edit order** and
  **Delete order**, both of which send a request to billing.
- Edit opens the same order editor used by "Edit & resubmit", pre-filled with
  the order's current items. The send button reads "Send edit to billing".
  Sending an unchanged list is blocked ("No changes").
- Delete asks for a reason (required) and sends a delete request.
- While a request is pending, the card shows "Edit requested – waiting for
  billing" (or "Delete requested") and a **Withdraw request** button. The edit
  and delete buttons are hidden.
- On approval or rejection the waiter gets the live notification (existing
  `notifyWaiter`), and a rejection shows billing's reason on the card.

**Billing (`QrOrders.tsx`, the Table orders board)**

- Pending requests appear at the top as their own cards with the existing board
  ring: "WTR-000012 · Table 7 · EDIT REQUEST by Ravi". The card shows the
  change as a diff: `+ 1 Paneer Tikka`, `− 2 Butter Naan`, plus the new order total.
  A delete request shows "DELETE REQUEST" and the reason.
- **Approve** / **Reject** (reject asks for a short reason). Roles: billing,
  manager, admin (the same as accepting orders today).

**Approval (one database transaction; order → table → session lock order as today)**

- Re-check every "allowed" rule under lock. If the ticket became DONE, the
  table was settled or the order was cancelled, the request is marked REJECTED
  with an automatic note ("Already served" / "Table already settled") and
  billing is told why.
- **Edit:**
  1. Compute the diff between the order's current items and the requested list.
  2. Lines already on the order keep their **original price**. Added quantity is
     priced from the current menu (server-side, existing waiter pricing rules,
     must be active and in stock).
  3. Replace the order's tagged lines on the table session
     (`takeOffTheBill`-style removal plus append with the same `src` tag). Lines
     already moved to another table are untagged and stay where they are. A
     removal larger than what is still tagged is refused with a clear message.
  4. Update `qr_orders.items`, `subtotal`, `tax`, `grand_total`.
  5. Update the kitchen ticket's `items`, set `edited_at = now()`,
     `edit_changes = diff`, `edit_seen_at = null`. If items were **added** to a
     READY ticket, move it back to PREPARING (new food must be cooked).
- **Delete:** the existing cancel path. `assertCancellable`, then
  `cancelKitchenTicketInTx`, `takeOffTheBill` and order → CANCELLED, now
  allowed for PREPARING and READY because billing approved it.
- Mark the request APPROVED with the approver, then write the audit log:
  `waiter_order.edit_requested` / `edit_approved` / `edit_rejected` /
  `edit_withdrawn`, and the same for delete, with order no, table and diff.
- After commit, broadcast `ticket.edited` (or `ticket.updated` CANCELLED for a
  delete) on `kitchen`, `qr_order.status` on `live_orders`, and notify the
  waiter. A failed broadcast is logged and never undoes the approval
  (existing pattern).

**Kitchen (`Kitchen.tsx`)**

- On `ticket.edited`, the ticket card shows a red **"ORDER EDITED – PLEASE CHECK"**
  banner, added lines marked **+** and removed lines ~~struck through~~, and
  plays the alert sound (existing `useAlarm`, a distinct tone if one fits).
- The banner stays until a cook taps **Seen** (sets `edit_seen_at`). Touching
  the board acknowledges the sound, as today.
- A **revised KOT** prints automatically on the kitchen printer, with the
  same KOT number and a heading **"EDITED KOT"**. It lists only the changes
  (`+` added, `−` removed) and the time. Reprint works as today.
- A deleted order leaves the board as CANCELLED, as an approved cancel does
  today.

## 7. Failure behaviour (every handler fails gracefully)

- Every new handler validates input and returns the existing error shape
  (`HttpError` → `{error:{code,message}}`) with a message staff can act on.
- Approval is all-or-nothing in one transaction. A crash midway leaves the
  bill, order and ticket unchanged and the request still PENDING.
- Double taps and resends: `retry_key` on requests; approve and reject are
  idempotent (a second approve of an APPROVED request returns the result, not an error).
- Offline waiter tablet: the request uses the existing draft and retry-key
  pattern (`lib/waiterCart`), so pressing Send again never makes two requests.

## 8. Tests and verification

- Backend (`node --test`): bill math with charges, GST on charges, owner
  account zeroing, table settle putting charges on the food bill and rejecting
  charges without food, retry identity; request rules (own order only, status
  window, one pending), approve edit (session lines, ticket, READY → PREPARING,
  original prices kept), approve delete, reject, withdraw, races (served or
  settled before approval).
- Web (`vitest`): panel toggle/field and totals preview match the server, reset
  after a bill, hidden on Bar/Cafe; waiter buttons by status, pending state,
  withdraw; billing request card diff and approve/reject; kitchen banner, Seen,
  revised KOT content.
- Existing suites must pass unchanged (`npm test` backend, `npm run check` web)
  as proof that nothing else moved.
- Browser check of the three flows at tablet and desktop widths against a local
  database. **Never** against the live database.

## 9. Rollout

- Built and tested locally on the feature branch. Nothing is deployed or
  pushed without the owner's go-ahead.
- Deploy order: back up the database, run migrations 023 then 024, deploy the
  backend, then the web build. Rollback files are provided for both migrations.
- Staff note: one paragraph each for cashier, waiter and kitchen.

## 10. Calls made by the designer (owner can override)

1. Labels "AC Hall Charges" and "Packing Charges". Avoid "service charge".
2. ₹15 is a server constant; packing is capped at ₹2,000.
3. The discount does not reduce the charges. GST is charged on the charges.
4. Charges reset after every bill.
5. Approvals happen on the Table orders board with the existing ring.
6. Waiters can withdraw a pending request.
7. Items kept on an edited order keep their original price. Added items take
   today's menu price.
8. Adding items to a READY order sends it back to PREPARING.
9. The kitchen's "edited" banner stays until a cook taps Seen.

## 11. Left to the builder

Exact component split, CSS, tone choice, test file layout, and the exact
wording of error messages within the tone of the existing app.
