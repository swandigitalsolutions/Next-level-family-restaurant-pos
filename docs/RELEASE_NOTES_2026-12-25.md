# Release notes: 25 Dec 2026

## What's in this release

**1. AC Hall charge (Food billing).** A switch on the billing side bar,
**AC Hall (+₹15)**, under the discount. It is **off** for every new bill.
When it is on, the bill shows **AC Hall Charges ₹15.00**.

**2. Packing charges (Food billing).** A field under the discount,
**Packing charges**, starting at 0 for every bill (₹0 to ₹2,000). Any amount
typed in shows on the bill as **Packing Charges**.

How the money works for both charges:
- **Food bills only.** They are not on the bar till, the owner's account, or
  a bill of drinks only.
- GST is charged on both at the food rate (normally 5%), split CGST/SGST like
  the food. The discount comes off the items only, never off a charge.
- Total = items − discount + AC Hall + packing + GST, then rounded to the rupee.
- Both appear on the printed bill, in Bill history, in the day-end and month
  reports (only when not zero), and in the CSV export as two new columns,
  **"AC Hall Charges"** and **"Packing Charges"**. They come at the end, after
  "Cancel Reason", so the existing columns keep their positions.

**3. Waiters can edit or delete an order after sending it.**
- **Pending** (billing hasn't accepted it yet): the waiter edits it directly.
- **Accepted, Preparing or Ready**: **Edit order** and **Delete order** send a
  request to billing. A delete needs a reason. The waiter can withdraw the
  request while it waits.
- **Billing** sees the request ring and show at the top of **QR orders**, with
  the dishes added and removed and the new total. Billing presses **Approve**,
  or **Reject** with a reason that the waiter sees.
- **On approval:** the table's running bill changes. The kitchen ticket rings
  and shows a red **ORDER EDITED – PLEASE CHECK** box with the **+** added and
  crossed-out removed dishes until a cook presses **Seen**. A revised
  **EDITED KOT** prints with only the changes. A ticket that was Ready goes
  back to Preparing when dishes are added. An approved delete cancels the
  ticket and takes the order off the bill.
- **Once the kitchen marks it Done** (served), the order can't be changed.
  The same applies once the table is settled or the order cancelled. A request
  that arrives too late is turned down automatically, and the waiter is told
  why.
- Every request, approval, rejection and withdrawal is in the audit log.

Staff instructions: `docs/STAFF_QUICK_GUIDE.md` (Cashier, Waiter and Kitchen
pages).

## Database: migrations 023 and 024 (run BEFORE the new server starts)

| Migration | What it adds |
|---|---|
| `023_bill_charges.sql` | `bills.ac_charge`, `bills.packing_charge`, `bills.charges_tax`: numeric, default 0, never negative. |
| `024_order_change_requests.sql` | Table `order_change_requests` (`pos_app`: SELECT, INSERT, UPDATE). `kitchen_tickets.edited_at`, `edit_changes`, `edit_seen_at`, `edit_printed_at`. `qr_orders.edited_at`. |

Both are **additive**: every new column has a default or allows empty. The
server running now keeps working on a migrated database. The new server
**does not** work without them: it writes these columns on every bill.

## Deploy order

1. **Back up** the database.
2. Apply **023**, then **024**, as the database owner, and record them in
   `schema_migrations` if your deploy uses it. `deploy/scripts/migrate.sh`
   does this, one file at a time.
3. Deploy the new server and web build together.
4. Check:
   - A food bill with AC Hall on and packing ₹20 prints both lines, with GST
     on them.
   - A waiter's edit on an accepted order reaches billing and, once
     approved, the kitchen.

**If you deploy with `deploy/scripts/release.sh`:** its schema check
(`verify-schema.sh`) still expects **"21 application tables"**. A database at
migration 022 already has **22** tables, so the check fails before this
release. After 024 there are **23**. Update that number before you rely on the
script. This release does not change the deploy scripts.

## Rollback

1. Roll the **server code back first**: the new code reads and writes the new
   columns.
2. Then, only if you need to: `rollback/024_order_change_requests.down.sql`,
   then `rollback/023_bill_charges.down.sql`.
   - **024's rollback refuses** while any request is still PENDING, so no
     waiter's open request is lost silently. Approve or reject them first.
     The request history goes, but the audit log keeps every request and
     decision.
   - **023's rollback refuses** while any bill carries an AC Hall or packing
     charge. Bills are append-only, and dropping the columns would leave
     those bills' totals not adding up. In that case keep the columns: the
     old server ignores them.

## Tests

- Backend: new `test/bill-charges.test.ts`, `test/waiter-edits.test.ts`,
  `test/kitchen-edits.test.ts`, `test/migration-023-024.test.ts`.
- Web: billing, receipt, waiter, QR orders board, kitchen and alarm tests.
- Design: `docs/superpowers/specs/2026-12-25-billing-charges-and-waiter-edits-design.md`.
