# Waiter tablet ordering (FEAT-W): acceptance tests

_Written by the tester on 2 Dec 2026
from the developer's `WAITER_ORDERING_PLAN.md`, to run when the developer
reports that `feat/waiter-ordering` is complete. Every case is checked three
ways where it applies: in the UI, in the API response and in the database._

## 0. How to run this

**Build under test.** A `git archive` export of `feat/waiter-ordering` at the
commit the developer reports, run two ways:

1. the production image (`compose -p tester`, replica A on `18091`, replica B
   on `18092`, `REALTIME_FANOUT=pg`) for the UI, e2e and realtime cases;
2. `tester-pg` (`55437`, `posdb_test`, migrations 001–013) for the backend
   suite.

**Browser.** Edge headless through Playwright. Every page records console
errors, page errors, failed requests and HTTP ≥ 400 responses, and records
the number of `createOscillator` calls, which is how a "ring" is detected
(audio is unlocked with one tap first, as on a real device).

**Seed data.** Everything is created through the API, except the first admin:

| Data | Value |
|---|---|
| Accounts | `admin`, `manager`, `cashier` (billing), `cook` (kitchen), `cafe`, `owner`, plus `waiter1` / `Waiter#2026a` and `waiter2` / `Waiter#2026b`, both created **through the Staff screen** in case W-HP-01 |
| Tables | T1–T10, `T05` (the spec's "Table 05"), G1, G2 |
| Menu | the seeded food and cafe menus, plus bar items Kingfisher Premium ₹250 at 18% (stock 500) and Budweiser ₹250 at 18% (stock 2) |
| Reference dishes | Chicken Tikka ₹200, Veg Roll ₹80, Dal Fry ₹100 (food, untaxed) |

**Viewports.**

| ID | Size | Meaning |
|---|---|---|
| V1 | 360 × 740 | phone |
| V2 | 768 × 1024 | tablet, portrait |
| V3 | 1024 × 768 | tablet, landscape |
| V4 | 1024 × 1366 | large tablet, portrait |
| V5 | 1366 × 1024 | large tablet, landscape |
| V6 | 1440 × 900 | desktop |

**Case types.** **M** = manual browser step, **E** = automated e2e
(Playwright), **A** = direct API call, **D** = database assertion. A case
passes only if every listed check holds.

**Money rule used for expected values.** Food and cafe are never taxed. Alcohol
is taxed at its own rate on the value after any discount share (the T-06
decision: GST on the post-discount value). The waiter's cart total must equal
the server's quote (the T-12 rule). Every money figure is checked by hand
against the menu prices **and** against `qr_orders` / `bills`.

---

## 1. Happy path: the 13 steps (W-HP)

One continuous run at **V3** (tablet landscape) for the waiter, **V6** for
billing, **V3** for the kitchen. The run is repeated with the waiter at **V2**
and at **V1**. Waiter and billing use replica B and the kitchen uses replica A,
so every realtime hop crosses replicas.

| # | Step | Type | Expected result |
|---|---|---|---|
| W-HP-01 | Admin opens Staff → "+ Add a staff member", chooses role **Waiter**, and saves `waiter1` | M, D | Waiter is in the role picker. Saved with an inline success. `users.role='waiter'`, status active. Audit entry `staff.create` with role waiter |
| W-HP-02 | `waiter1` signs in on the tablet | M, E | Lands on `/waiter`. The nav shows only the waiter screens. Visiting `/billing`, `/dashboard`, `/menu`, `/kitchen`, `/orders`, `/staff` or `/audit` redirects to `/waiter` |
| W-HP-03 | The Tables screen loads | M, A | Grid of large cards (≥ 64 px), one per active table, showing status. The `waiter.listTables` response holds **no** money fields (`total`, `subtotal`, `grand_total`, `price`, `amount`) |
| W-HP-04 | Tap **Table 05** | M | The order screen opens for T05: category tabs, search, item cards with photo, price, veg mark and availability |
| W-HP-05 | Add Chicken Tikka ×2 and Veg Roll ×1, add the item note "less spicy" and the order note "window seat" | M | Cart: 2 × ₹200 = ₹400, 1 × ₹80 = ₹80, **total ₹480.00** (food, no tax). The qty ± and remove controls work, and qty can't go below 1 or above 50 |
| W-HP-06 | Press **Submit** | M, A, D | The button is disabled while sending. The order is confirmed with a number `WTR-000001`. Exactly one `qr_orders` row with `origin='waiter'`, `status='NEW'`, `waiter_uid` = waiter1, `table_no='T05'`, `grand_total=480.00`, and both notes stored. Audit `waiter_order.create` |
| W-HP-07 | Billing rings | M, E | The cashier's Live Orders board (replica B) shows the order under **Waiter Orders** within 2 s, with the waiter's name, T05, items, notes and ₹480.00. The cashier's device rings once (oscillator count rises). The kitchen device is **silent** and shows nothing |
| W-HP-08 | Cashier presses **Accept to Kitchen** | M, D | `status='ACCEPTED'`. **In the same transaction** the order's lines are added to T05's open table bill (a `table_sessions` row is opened if T05 had none): Chicken Tikka ×2 and Veg Roll ×1, ₹480.00. On the food till, T05 now shows **occupied, ₹480.00, 2 items**. There is **no "Add to table bill" button** for waiter orders. The waiter's "My orders" shows **Accepted** live, without a reload |
| W-HP-09 | KOT is created exactly once | D, M | `SELECT count(*) FROM kitchen_tickets WHERE source='qr' AND source_id=<ref>` = **1**. The kitchen device (replica A) rings once and shows the ticket: T05, items with qty, notes, **"Waiter: waiter1"**, and **no ₹ and no price anywhere** on screen or in the `listKitchenTickets` payload |
| W-HP-10 | Cook taps **Start cooking** | M | Ticket → PREPARING. The waiter sees **Preparing** live. The billing board shows PREPARING live (T-11 path) |
| W-HP-11 | Cook taps **Mark ready** | M | Ticket → READY. The waiter sees **Ready** live. The billing board shows READY |
| W-HP-12 | Cook taps **Hand over**, and the waiter's tablet throughout | M, E | Ticket → DONE, and the waiter sees **Completed** (Completed = kitchen DONE). Every change in W-HP-08 to W-HP-12 reached the waiter within 3 s without a reload. The waiter's WebSocket frames were only `{type, ref}` on channel `waiter` (checked by tapping the socket in the browser). The T05 table bill still holds the same lines, **once** |
| W-HP-13 | Cashier opens T05 on the food till (no push step) and settles Cash, ₹500 received | M, D | The open bill **already** holds the 2 items, 3 units, ₹480.00. Change due **₹20.00**. Bill `FOOD-xxxxxx`: subtotal 480.00, tax 0.00, discount 0.00, grand_total 480.00, Cash. Each line appears **once** in `bills.items`. T05 is free again. The receipt shows the bill number only, never `WTR-`. **The dashboard rises by exactly ₹480.00 and 1 bill** |

**W-HP-14: variant with alcohol and a discount** (checks T-06 / T-12 on the
waiter path).

- *Steps:* the waiter orders Chicken Tikka ×1 (₹200) and Kingfisher Premium
  ×2 (₹500, 18%) on T06. The cashier accepts, which puts the lines on T06's
  running bill automatically, then settles with a ₹100 discount.
- *Expected cart and order:* the waiter's cart total and the stored order
  agree, showing the tax line, e.g. ₹200 + ₹500 + ₹90 tax = **₹790.00**.
  The cart total must **equal** `qr_orders.grand_total`.
- *Expected settle:* two bills, FOOD and ALC.
  - The ₹100 discount is split pro-rata over subtotals: FOOD 100 × 200/700 = ₹28.57; ALC ₹71.43 (the remainder).
  - ALC tax is charged after the discount: 18% × (500 − 71.43) = ₹77.14.
  - FOOD total ₹171.43; ALC total 500 − 71.43 + 77.14 = ₹505.71.
- *Database:* both bills match these figures to the paisa, and FOOD + ALC
  equals the "Settle" button's total.
- *Rounding rule (manager's decision, 2 Dec):* there is no new rule. The
  figures must equal what the existing T-06/T-12 shared helper produces:
  largest-remainder allocation of the discount in paise, and tax rounded
  half-up per line.
- *Three-way check:* waiter cart total = billing board total =
  `qr_orders.grand_total`, and settle preview = settled `bills` = the
  hand-worked figures above.
- *Receipts:* show only the FOOD-/ALC- bill numbers, never the `WTR-` number.

---

## 2. Reject → reason → edit & resubmit (W-RJ)

| # | Step | Type | Expected result |
|---|---|---|---|
| W-RJ-01 | The waiter submits Dal Fry ×1 on T07. The cashier presses **Reject** without a reason | M, A | The reason is required: the confirm button is disabled in the modal. A direct `reject` call with a blank, all-spaces or 301-character reason returns **422**, and the order stays NEW |
| W-RJ-02 | Cashier rejects with the reason "Dal Fry finished, offer Dal Tadka" | M, D | `status='REJECTED'`, `reject_reason` stored exactly (trimmed), `rejected_by_uid` = cashier, `rejected_at` set. Audit entry with the reason. **No** kitchen ticket |
| W-RJ-03 | Waiter's tablet | M | Shows the order as **Rejected** live, with the exact reason text and an **"Edit & resubmit"** button. No other waiter sees it |
| W-RJ-04 | Waiter presses Edit & resubmit, swaps Dal Fry for Dal Tadka (Spicy) ₹120, and submits | M, D | A **new** order (new `WTR-` number, new `public_ref`) with `resubmitted_from` = the rejected order's ref, status NEW, total ₹120.00. The rejected order is unchanged |
| W-RJ-05 | History is linked | M, D | The waiter's history shows the old and new orders linked ("resubmitted from WTR-…"). The billing board shows the new order as a normal NEW order, with the link visible. The audit log has `waiter_order.resubmit` |
| W-RJ-06 | Accept the resubmitted order | D | 1 kitchen ticket for the new ref and 0 for the rejected ref |
| W-RJ-07 | Accept a REJECTED order through the API | A | **409**. No ticket is created |
| W-RJ-08 | Reject an ACCEPTED order, or reject a REJECTED one again | A | **409**. Nothing changes |
| W-RJ-09 | Resubmit an order that isn't REJECTED (NEW or ACCEPTED) | A | **409** |
| W-RJ-10 | waiter2 resubmits waiter1's rejected order | A | **403** (or 404 without revealing that the order exists). Nothing is created |
| W-RJ-11 | Resubmit the same rejected order twice | A, D | Either one new order (idempotent on clientRef) or the second returns 409. It must **never** create two live orders from one rejection |
| W-RJ-12 | A reason containing HTML or script (`<img src=x onerror=alert(1)>`) | M | Shown as plain text on the waiter tablet and the billing board. No script runs and no console error |
| W-RJ-13 | The waiter calls billing's actions on their own order: `qrOrdersAdmin.reject`, `qrOrdersAdmin.setQrOrderStatus`, `kitchen.acceptOrderToKitchen` | A | **403** for each. The waiter's only way out of an order is their own cancel (section 2b) |

---

## 2b. Waiter cancels their own pending order (W-CN)

The manager's decision of 2 Dec: a waiter can cancel only their own order, and
only while it is NEW (pending).

| # | Step | Type | Expected result |
|---|---|---|---|
| W-CN-01 | waiter1 submits Veg Roll ×1 on T10. Billing rings. waiter1 presses **Cancel** on the NEW order and confirms | M, D | `status='CANCELLED'`. The audit log has `waiter_order.cancel` (actor waiter1, ref). **No** kitchen ticket and **no** bill lines are created. The waiter sees **Cancelled** |
| W-CN-02 | Billing board after W-CN-01 | M | The card **disappears live** from Live Orders / Waiter Orders without a reload, and the device **does not ring** (the oscillator count doesn't change). The status counts drop by 1 |
| W-CN-03 | Cancel an **ACCEPTED** order (UI and API) | M, A | The UI shows no cancel control once the order is accepted. A direct call returns **409**. The order, KOT and bill lines are unchanged |
| W-CN-04 | Cancel a **REJECTED**, an already **CANCELLED**, or a kitchen-DONE order | A | **409** for each, and nothing changes |
| W-CN-05 | **waiter2 cancels waiter1's** NEW order | A | **403 or 404**, revealing nothing about the order. It stays NEW |
| W-CN-06 | Cashier, cook, cafe or owner calls the waiter cancel endpoint | A | **403** |
| W-CN-07 | **Cancel races accept:** fire waiter1's cancel and the cashier's accept at the same moment (`Promise.all`, 20 repetitions on fresh orders) | A, D | In every repetition **exactly one wins**. Either CANCELLED, with 0 tickets and 0 bill lines, while accept returns 409; or ACCEPTED, with 1 ticket and the lines on the bill once, while cancel returns 409. Never both, and never a 500 |
| W-CN-08 | Double-tap Cancel | E, D | One `waiter_order.cancel` audit entry. The second call is idempotent or returns 409, never a 500 |
| W-CN-09 | Accept a CANCELLED order (a stale billing screen, via the API) | A, M | **409**. No ticket and no bill lines. The stale card goes away on refresh, or live |
| W-CN-10 | After cancelling, the waiter places a new order on the same table | M, D | A normal new `WTR-` order. Nothing from the cancelled order reaches the table bill |

---

## 3. Abuse and edge cases (W-AB)

| # | Case | Type | Expected result |
|---|---|---|---|
| W-AB-01 | **Double-tap Submit** (dblclick, and 5 rapid taps) | E, D | Exactly **1** order. The button is disabled after the first tap. Billing rings once |
| W-AB-02 | **The same `clientRef` sent twice** with an identical body | A, D | Both return the same `ref`/`order_no`, and there is 1 row |
| W-AB-03 | The same `clientRef` with a **different** body (a qty changed) | A | **409**. The original order is unchanged |
| W-AB-04 | **Double-tap Accept**, then 20 parallel accepts on one order (API, `Promise.all`, half on replica A and half on B) | E, A, D | Exactly **1** `kitchen_tickets` row **and the order's lines added to the table bill exactly once** (the line count and total of the open `table_sessions` row equal the single order). The kitchen rings once. Every response is 200 with the same ticket id (or `created:false`), and none is a 500 |
| W-AB-05 | **Accept from two billing devices** (replicas A and B) within 100 ms | M, D | 1 ticket, 1 kitchen ring and the lines on the bill once. Both boards end on ACCEPTED live |
| W-AB-06 | **Two waiters, same table:** waiter1 and waiter2 each submit on T08, and both orders are accepted | M, D | 2 orders, each tagged with its own waiter. Both ring billing. After both accepts, **one** `table_sessions` row for T08 holds all the lines, and the settled bill total = the sum of both orders |
| W-AB-07 | **Several orders on one table:** waiter1 submits 3 orders on T09 over time (Chicken Tikka ×1 = ₹200; Veg Roll ×2 = ₹160; Dal Fry ×1 = ₹100), accepted one by one | D, M | 3 orders, 3 tickets and **one** open bill for T09 that grows after each accept: ₹200 → ₹360 → ₹460. The settled bill = **₹460.00** = the sum of the 3 orders, checked by hand. Re-accepting any of them adds nothing |
| W-AB-08 | Waiter order **and QR guest order** on the same table | D | The waiter order's lines go onto the bill **on accept**. The guest order still needs billing's **manual "Add to table bill"**, and accepting it alone adds **no** lines (the QR behaviour is unchanged). After both, one session, and the settled total = the sum. The kitchen tickets show "Waiter: …" only on the waiter's ticket |
| W-AB-20 | **An accepted waiter order is cancelled in the kitchen.** T05 holds waiter order A (Chicken Tikka ×2 = ₹400) and order B (Veg Roll ×1 = ₹80), both accepted. The cook cancels A with the reason "customer left" | M, D | **Exactly A's lines are removed** from the open T05 bill (matched by their order-ref tag) **in the same transaction** as closing A's KOT. The T05 total drops from ₹480 to **₹80**, and B's line is untouched. A's ticket is CANCELLED, and the waiter sees A as Cancelled live. Audited with the reason. Settling T05 gives a ₹80.00 bill |
| W-AB-20a | Kitchen cancel **without a reason** (blank, or all spaces) | A, M | **422**. The cancel control requires a reason. The ticket, the order and the bill lines are unchanged |
| W-AB-20b | Kitchen cancel when the **ticket is already DONE** | A | **409**. Nothing changes: the ticket stays DONE and the bill lines stay |
| W-AB-20c | Kitchen cancel after the **table bill is already settled** | A, M | **409** with the message "manager can void that bill" (or equivalent). The settled `bills` row is unchanged (append-only), and the ticket and order are unchanged |
| W-AB-20d | The **cashier edits or removes A's lines** on the table bill (qty 2 → 1, or the line deleted), then the cook cancels A | A, M | **409** with the message "remove its items on the table bill, then cancel" (or equivalent). The bill keeps exactly what the cashier left, and the ticket and order are unchanged. After the cashier removes the rest of A's lines, the cancel succeeds and removes nothing extra |
| W-AB-20e | **Cancel racing settle:** the cook cancels A while the cashier settles T05 (`Promise.all`, 10 repetitions) | A, D | Exactly one wins each time. Either the cancel succeeds and the bill is ₹80, or the settle succeeds at ₹480 and the cancel returns 409 (case c). Never a settled bill that excludes A while A's KOT stays open, or the reverse |
| W-AB-20f | **The internal order-ref tag never leaks**: inspect the settled bill (`bills.items`, the Bill history detail, the printed receipt in print media, the CSV export) and the guest QR menu | D, M | The `src` / order-ref tag on table-bill lines **does not appear** on any settled bill line, receipt, bill-history screen or CSV. Lines show only name, qty, price and line total, exactly as for a till-entered line |
| W-AB-21 | **The table's bill is settled while a waiter order is still NEW**, then billing accepts it | D | The accept opens a **new** table session holding only the new order's lines. It never adds lines to the settled bill, and it never changes an existing `bills` row (bills are append-only) |
| W-AB-22 | **Accept fails halfway** (the DB statement timeout is forced, or the server is killed during accept) | D | All or nothing: either ACCEPTED, with 1 KOT and the lines on the bill, or still NEW with neither. Never a KOT without bill lines, or bill lines without a KOT |
| W-AB-09 | **Item made unavailable mid-cart:** waiter adds Veg Roll; admin marks it unavailable; waiter submits | M, A | **422** with a message naming Veg Roll. The cart stays intact for editing, and no order is created. The menu refresh shows Veg Roll disabled |
| W-AB-10 | Item **sold out by stock** mid-cart (Budweiser stock 2, cart qty 3) | M, A | Refused with a clear message. Stock is not driven negative |
| W-AB-11 | **Price changed mid-cart:** admin changes Chicken Tikka ₹200 → ₹210 before submit | M, D | The order is stored at **₹210** (server price). The waiter is shown the updated total before or at confirmation, and is never silently charged a different amount than displayed |
| W-AB-12 | **Network dropped mid-submit:** set the context offline after the request leaves (or abort the response), then come back online and press Submit again | E, D | The UI shows an offline or not-confirmed state, **not** success. The retry reuses the same `clientRef`, giving exactly **1** order. A reload during the outage doesn't lose the cart or create a duplicate |
| W-AB-13 | **WebSocket drops** while an order is Accepted, and the kitchen marks it READY during the outage | M | An offline banner appears. On reconnect the tablet refetches and shows **Ready**, with no reload needed |
| W-AB-14 | Waiter **deactivated mid-shift** by admin | M, A | The next waiter action returns 401/403, and the tablet goes to the login screen with a clear message. The socket is closed within `WS_REVALIDATE_MS`. Orders already submitted stay intact |
| W-AB-15 | qty **0, −1, 51, 1.5, "2", 1e3** in `createOrder` | A | **422** for every invalid value. 50 is accepted; 51 is refused |
| W-AB-16 | **Unknown table**, an inactive table, or a table id from another channel | A | **422** or **404**. No row is created |
| W-AB-17 | Item from **another channel** (a cafe item id, or a CAFE category) | A | **422** |
| W-AB-18 | Empty cart; more than the maximum number of lines; a note of 10,000 characters | A, M | 422, with a sensible limit enforced. Submit is disabled for an empty cart |
| W-AB-19 | Rapid-fire 30 orders from one waiter in 10 s | A | Either all are accepted, or rate-limited with 429, with no 500s and no lost or duplicated order numbers |

---

## 4. Security and authorization (W-SEC)

| # | Case | Type | Expected result |
|---|---|---|---|
| W-SEC-01 | **Waiter calls every non-waiter callable** with a valid waiter token: billing (`createBill`, `settleTable`, `voidBill`, `releaseTable`), `queries.listOrders`, `queries.auditLog`, the dashboard and stats queries, `exportReport` / CSV export, `catalogAdmin.*`, `staffAdmin.*`, `tablesAdmin.*`, `kitchen.*`, `qrOrdersAdmin.*` (accept, reject, push-to-bill), `websiteOrdersAdmin.*`, `queries.listCatalogItems` | A | **403** for every one (generated from the dispatcher's full action list, so a new callable can't be missed). No data in any 403 body |
| W-SEC-02 | **Other roles call the waiter callables** (`createOrder`, `listMyOrders`, `resubmitOrder`, the cancel action) as cashier, cook, cafe and owner | A | **403**. Manager and admin may *read* (as the plan says) but **cannot create** orders as a waiter (403 on `createOrder`), unless the plan is changed |
| W-SEC-03 | **Waiter A reads waiter B's orders:** `listMyOrders` as waiter1 returns only waiter1's. Calling it with waiter2's ref or uid in the body, or fetching a specific order by ref | A | Only the caller's own orders, and any body uid/ref filter is ignored. A direct fetch of B's order returns **403/404**, revealing neither its existence nor its contents |
| W-SEC-04 | **Tampered price/qty/tax** in `createOrder`: `price: 1`, `tax_rate: 0` on Kingfisher, `grand_total: 1`, `discount: 100`, a negative qty, `waiter_uid` set to waiter2, `status: 'ACCEPTED'`, `origin: 'guest'` | A, D | Every money field the client sends is **ignored**: the order is priced from the catalog (Kingfisher at 18%). Fields the server owns (`status`, `origin`, `waiter_uid`, `order_no`) can't be set by the client. A negative qty returns 422 |
| W-SEC-05 | **Waiter subscribes to `live_orders` or `kitchen`** over the WebSocket (crafted subscribe message, or a URL parameter) | A | Refused or ignored. Over 60 s of activity, the waiter socket receives **only** `waiter`-channel frames, and every frame is exactly `{type, ref}` with no items, names or money |
| W-SEC-06 | **Waiter frames reveal nothing about other waiters' orders** | A | waiter2's socket gets either no frame for waiter1's order, or only `{type, ref}`. Using that ref returns 403/404 |
| W-SEC-07 | **Kitchen never sees money** on waiter tickets | A, M | The `listKitchenTickets` payload and the kitchen screen hold no price, total or tax |
| W-SEC-08 | **Guest QR session can't create waiter orders** (`x-guest-session` against `waiter.createOrder`, or `origin: 'waiter'` sent to `/api/qr/orders`) | A | **401/403**, or the guest order stays `origin='guest'` |
| W-SEC-09 | **Waiter UI routes** typed by hand (`/billing`, `/dashboard`, `/menu`, `/staff`, `/audit`, `/orders`, `/kitchen`, `/qr-orders`, `/cafe`) | E | Each redirects to `/waiter`. The server returns 403 for any data those screens would load |
| W-SEC-10 | **Audit trail** | D | `waiter_order.create`, `waiter_order.resubmit`, `waiter_order.cancel` and `qr_order.reject` (with the reason) are recorded with actor, role and ref. Accept, which adds the lines to the bill, is attributed to the cashier, and a kitchen cancel to the cook. Staff create, update and deactivate of a waiter are all recorded |
| W-SEC-11 | **Migration 013 grants**: as `pos_app`, try to UPDATE `bills`, ALTER `qr_orders`, or UPDATE `schema_migrations` | D | Every one is denied (append-only bills still hold). The app refuses to start as a superuser |
| W-SEC-12 | **Migration 013 rollback** | D | Rollback on a fresh database and on a seeded copy restores the 012 schema. No waiter row orphans a constraint, or the rollback refuses clearly when waiter data exists. Re-applying 013 works |

---

## 5. Billing, kitchen and admin side of the feature (W-UI)

| # | Case | Type | Expected result |
|---|---|---|---|
| W-UI-01 | Billing board **"Waiter Orders"** filter/section | M | Shows only `origin='waiter'` orders, with the waiter's name. Counts per status are correct. A waiter order's card has **no "Add to table bill"** button, while guest QR cards keep it. A waiter-cancelled order disappears without ringing (W-CN-02). The QR guest orders still show in their own view |
| W-UI-02 | Reject modal | M | The reason field is required, with a 300-character limit shown. Cancel leaves the order NEW. Focus moves into the modal, and Escape closes it |
| W-UI-03 | Kitchen ticket | M | Shows **"Waiter: waiter1"** on waiter tickets only, and nothing else changes on the kitchen screen |
| W-UI-04 | Staff → waiter role | M | Create, edit, reset password, deactivate and reactivate a waiter. Deactivate takes effect on the next tap (W-AB-14) |
| W-UI-05 | **Waiter activity** view (manager and admin) | M, A | Lists per-waiter order counts and status mix for the day, matching `qr_orders` counts in the database. Cashier, owner, cook and cafe get 403 |
| W-UI-06 | Empty and error states on the waiter screens | M | No tables: an empty state. Menu load failure (block `/api/callable/waiter/getMenu`): an error state with Try again that recovers. No orders yet: an empty state |
| W-UI-07 | Loading states | M | Skeleton or spinner on tables, menu and My orders, with no layout jump (CLS) when the data arrives |

---

## 6. Regression: existing flows must not change (W-REG)

Run the existing backend suite, the web vitest suite and
`pos/web/e2e/audit.e2e.mjs` on the feature branch. **The counts must be ≥ the
`qa/regression` baseline with 0 new failures.** Then repeat these manual checks
at V1 and V6:

| # | Flow | Expected result |
|---|---|---|
| W-REG-01 | **QR guest flow:** guest orders ₹280 on T03 → reception rings → accept → kitchen rings → PREPARING/READY/SERVED back to the guest and the reception board | Identical to the QA-04 result: rings 6 then 7, no money in the kitchen, the guest's steps reach Served. The guest order has `origin='guest'` and no "Waiter:" line. **Accept does NOT put a guest order on the bill**: T03's open bill stays empty until billing presses "Add to table bill", and then the lines appear once |
| W-REG-02 | **Website order** (website ordering enabled in the test stack only, with a mock payment) | Create → webhook confirmed → accept → kitchen. The website board updates, and the order can't be accepted before payment (409) |
| W-REG-03 | **Food till:** a direct sale (cash ₹480, change ₹20; card ₹100) and a mixed table (food + bar with a ₹100 discount) | Totals and bills equal the hand-calculated values and the database. Tax only on alcohol, after the discount (T-06) |
| W-REG-04 | **Cafe till:** cash ₹130, card ₹80 | CAFE bills, tax 0, "Today at this counter" rises by the total |
| W-REG-05 | **Manager void** | A reason is required. The bill is marked cancelled and excluded from takings. Cashier and owner get 403 |
| W-REG-06 | **Dashboard** (owner and admin) | Sales today, the bill count, the average and the Food/Bar/Cafe and payment splits all equal the database's non-voided bills **including the settled waiter orders**. Waiter orders are counted once, as their bill, and never as an order on top |
| W-REG-07 | **Roles unchanged** | admin, manager, cashier, cook, cafe and owner land where they did before. A waiter appears in no other role's nav |
| W-REG-08 | **Earlier findings stay fixed** | T-05 (short cash), T-06 (post-discount tax), T-09 (360 px nav), T-10 (password field name), T-11 (live reception board) and T-12 (guest tax shown) re-checked |

---

## 7. Viewports, accessibility and console (W-VP)

These run on **every** waiter screen (Tables, Order + cart, My orders, the
rejected-order detail), and on the billing Waiter Orders section, the Reject
modal and the kitchen ticket, at **V1–V6**.

| # | Check | Expected result |
|---|---|---|
| W-VP-01 | **No horizontal scroll** | `document.documentElement.scrollWidth − innerWidth = 0` on every screen at every viewport, including with the cart open and a long item note |
| W-VP-02 | **Tap targets ≥ 44 × 44 px** | Every button, link, tab, qty ± control, table card and chip action measures ≥ 44 px both ways (`getBoundingClientRect`). Table cards are ≥ 64 px. Spacing between adjacent targets is ≥ 8 px |
| W-VP-03 | **Orientation change** V2 ↔ V3 with an open cart | The cart contents and the scroll position of the menu are kept. The layout reflows without overlap. The Submit button stays reachable without scrolling the cart off-screen |
| W-VP-04 | **No console errors** | 0 `console.error`, 0 page errors, 0 failed requests and 0 unexpected 4xx/5xx during W-HP, W-RJ and W-UI at every viewport. 4xx responses the case itself expects are excluded and listed |
| W-VP-05 | **Accessibility** | Each control has an accessible name (qty buttons "One more/One less of <item>"). Status chips carry text, not colour only. Keyboard: Tab reaches every control, focus is visible, the cart drawer and Reject modal trap focus and Escape closes them. `lang` is set, and there is one `h1` per screen. Contrast ≥ 4.5:1 for chip text and prices |
| W-VP-06 | **Reduced motion** | With `prefers-reduced-motion: reduce`, no essential animation is lost and nothing animates continuously |
| W-VP-07 | **Text scaling** | At 200% browser zoom on V2, no text is clipped and no control overlaps another |

---

## 8. Automated e2e cases to add to `pos/web/e2e` (proposed)

Suggested names, so they show up in the e2e run alongside the existing 61
specs:

1. `waiter: happy path tablet → billing ring → accept (KOT + bill lines in one step) → kitchen → waiter Completed → settle (totals = DB)`
   covers W-HP-01 to W-HP-13.
2. `waiter: reject requires a reason; waiter sees reason; edit & resubmit links history`
   covers W-RJ-01 to W-RJ-06.
3. `waiter: double submit and 20 parallel accepts → one order, one KOT, bill lines once`
   covers W-AB-01, W-AB-04.
4. `waiter: offline mid-submit, then retry → one order`
   covers W-AB-12.
5. `waiter: API refuses every non-waiter action (403) and cross-waiter reads`
   covers W-SEC-01 to W-SEC-03.
6. `waiter: tampered price/qty/tax/status ignored or refused`
   covers W-SEC-04, W-AB-15.
7. `waiter: cancel own NEW order; cancel vs accept race → exactly one wins`
   covers W-CN-01 to W-CN-07.
8. `waiter: 3 orders on one table → one bill = the sum; kitchen cancel removes exactly that order; 409 when DONE / settled / edited; no src tag on the receipt`
   covers W-AB-07, W-AB-20 to W-AB-20f.
9. `waiter: responsive — no overflow, targets ≥ 44px at 360/768/1024/1366/1440, both orientations`
   covers W-VP-01 to W-VP-03.

Each spec should create its own table and order and advance only the ticket
**matching its own order number**, so the suite doesn't depend on test order
(lesson from D-05).

---

## 9. Decisions (manager, 2 Dec 2026)

1. **Waiter cancel (changed 2 Dec):** the owner only, NEW only, 409 once
   the order is accepted, rejected or done; audited; the billing card
   disappears without ringing. Covered by section 2b (W-CN-01 to W-CN-10).
2. **The waiter sees current prices** and the server-quoted total on the
   tablet. The Tables screen shows no bill money (W-HP-03).
3. **Accept adds the lines to the table bill (changed 2 Dec)**, in the same
   transaction as the KOT. Waiter orders have no manual push; guest QR
   orders keep the manual "Add to table bill" (W-REG-01, W-AB-08).
   "Completed" in the waiter UI means kitchen **DONE** (W-HP-12). An accepted
   order cancelled in the kitchen has exactly its tagged lines removed from
   the open bill, in the same transaction as closing its KOT, with a reason
   required. It is refused (409) when the ticket is DONE, when the bill is
   settled, or when the cashier has already edited those lines
   (W-AB-20 to W-AB-20f).
4. **`WTR-` numbers stay off receipts.** Receipts and bill history show only
   bill numbers, as in W-HP-13 and W-HP-14.
5. **Rounding:** the existing T-06/T-12 shared helper (largest-remainder
   allocation of the discount in paise, tax rounded half-up per line). It is
   asserted three ways in W-HP-14.
6. **Reporting:** all results go to the project manager, who relays
   them to the developer and security review.
