# How our POS compares with real restaurant POS systems

_6 Dec 2026._

## Scope

- **Our POS:** the code in `wt/integrate`, read as it stands, including uncommitted work (migrations 013–016, GST slabs, round-off, counter KOT, moving tables and items, the Reports screen, and kitchen KOT printing in progress).
- **Reference systems:** Petpooja, Posist/Restroworks, Toast and Square for Restaurants.
- **About the "real POS" column:** it describes what these systems typically offer, from general knowledge of restaurant POS products in India. It was **not** checked feature by feature against each vendor's current documentation.

### Column key

| Column | Values |
|---|---|
| **Ours** | **Yes** = built. **Partial** = built with real limits. **No** = absent. **WIP** = being built now and not committed |
| **Priority** | **MUST** = needed before an Indian family restaurant goes live. **SHOULD** = within the first months. **NICE** = optional |

---

## 1. Billing

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Hold / recall a sale | **Partial** | A table holds a running bill across the meal (`billing.openTable` / `saveTableSession`). A counter sale cannot be parked to start another one | Park any order (table, counter, takeaway) and recall it from a list | SHOULD |
| Split bill between guests | **Partial** | **Move → items** moves chosen lines or quantities to another table, which then settles on its own (`billing.moveItems`). No "split into N bills" or equal split | Split by item, by seat or equally, on one table | SHOULD |
| Split payment (part cash, part UPI) | **No** | One payment mode per bill: Cash / Card / UPI (`lib/money.ts PAYMENT_METHODS`). Backlog item T-04 | Several modes on one bill, very common in India (cash + UPI) | **MUST** |
| Merge tables | **No** | No merge action in `billing.ts`. A whole bill can be moved to a **free** table only (`moveTable`) | Merge two running tables into one bill | SHOULD |
| Open item (not on the menu) | **No** | Every line must be a catalog item, priced on the server | Ad-hoc item with a typed name and price, usually manager-gated | NICE |
| Bill discount | **Yes** | ₹ or % on the bill (`Billing.tsx discountMode`), capped at the subtotal. GST is charged on the value after the discount (T-06) | Same | — |
| Item discount | **No** | A discount applies to the whole bill only | Per-line discount | SHOULD |
| Discount control (limit or approval) | **Partial** | Till roles are capped at 20% of the bill (`MAX_TILL_DISCOUNT_PCT`); more needs a manager or admin signed in (`billing.ts assertDiscountAllowed`). No reason recorded and no PIN override | Role-based limits, manager PIN override, and a reason | SHOULD |
| Complimentary / NC item | **No** | ₹0 items are refused on purpose (`catalogAdmin.ts`). The only route is a 100% discount, with no reason recorded | Mark an item or bill NC/complimentary with a reason, reported separately | **MUST** |
| Service charge | **No** | Nothing found | Optional, configurable percentage. In India it must be voluntary (CCPA guidelines, 2022) | NICE |
| Round-off | **Yes** | Half-up to the nearest rupee, stored and printed (migration 014, `bills.round_off`) | Same | — |
| Payment modes | **Yes** | Cash, Card, UPI, recorded by hand. Quick cash buttons (₹100 / 200 / 500 / 2000), and cash short of the total is refused | Same, plus wallet modes and integrated card/UPI terminals | — |
| Credit / on-account | **No** | Nothing found | Customer ledger, due amounts, settle later | SHOULD |
| Void / cancel a bill | **Yes** | Manager or admin only. Reason of 4–300 characters required. The bill is never changed, the void is recorded, and reprints say CANCELLED (`billing.voidBill`, migration 004) | Same | — |
| Refund (partial) | **No** | Voiding the whole bill is the only route | Partial refund against a bill, with a reason | SHOULD |
| GST invoice | **Yes** | GSTIN, FSSAI, SAC 996331, CGST/SGST halves; food and cafe use a slab picked at the till (default 5%), bar uses a rate per item (`Receipt.tsx`, `money.ts GST_SLABS`) | Same, with tax configured per item or category | — |
| Takeaway / parcel order type | **Partial** | A counter sale (DIRECT mode) works as takeaway, but there is no order type, no parcel or packing charge, and **no kitchen ticket** (see §2) | Dine-in / takeaway / delivery types, packing charges, token numbers | **MUST** |

## 2. KOT (kitchen order ticket)

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| KOT on the kitchen screen | **Yes** | QR, waiter and till-table orders appear oldest first with an alarm; the kitchen never sees prices (`Kitchen.tsx`, `kitchen.ts`) | KDS optional; paper KOT is the norm in India | — |
| KOT print | **Yes** | **Auto-print KOT** switch per device; each new ticket prints once (no repeat after a reload); numbered K-0001 per day; prices printed unless `KOT_SHOW_PRICES=false` (`Kitchen.tsx`, `kitchen.printKot`, #13). Not yet tested on a real printer | Automatic KOT print to the kitchen or station printer on every order | — (test before go-live) |
| KOT reprint | **Yes** | **Reprint KOT** button on each ticket (`Kitchen.tsx`) | Reprint any KOT | — |
| Modify KOT / cancel an item after the KOT | **Partial** | Taking a sent-but-not-served dish or a bar item off a table needs a reason and is audited (`table.item_void`, #71). A served item (ticket DONE) can't be removed. No cancellation KOT is printed | Item-level cancel or modify after KOT, a reason required, and a cancellation KOT printed | SHOULD |
| KOT for till-table orders | **Yes** | **Save to table** creates a counter ticket (migration 015, `source='counter'`) | Same | — |
| KOT for counter / takeaway sales | **No** | A DIRECT counter sale creates a bill only, no kitchen ticket | Every order type sends a KOT | **MUST** |
| KOT number on the slip | **Yes** | `kot_no` (else the order ref), table, time, waiter, items and notes (`KotSlip`) | Same | — |
| Course / fire control | **No** | Nothing found | Hold courses, then fire mains | NICE |
| Kitchen station routing (bar vs kitchen) | **No** | One kitchen channel. Backlog item T-13 (bar routing) | Route items to the right printer or station | SHOULD |

## 3. Tables

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Transfer table | **Yes** | **Move** the whole bill to a free table (`billing.moveTable`), including waiter orders and KOT labels | Same | — |
| Move items between tables | **Yes** | `billing.moveItems` | Same | — |
| Merge tables | **No** | See §1 | Same as §1 | SHOULD |
| Reservation | **No** | Nothing found | Bookings with time and party size | NICE |
| Table status | **Partial** | Available / occupied, plus the QR/waiter order status on the waiter tablet. No "bill printed" or "dirty" states. Tables can be archived (migration 016) | Colour states: vacant, running, bill printed, paid, cleaning | SHOULD |
| Table QR self-ordering | **Yes** | QR menu per table, with reception approval before the kitchen (`qrApi.ts`, `QrOrders.tsx`) | Available in some systems | — |

## 4. Menu

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Variants (half / full, sizes) | **Partial** | Bar items have a `bottle_size`. A half/full dish has to be entered as two separate items | Variants under one item, very common on Indian menus | SHOULD |
| Add-ons / modifiers | **Partial** | A free-text note per item (waiter, QR). No priced add-ons (extra cheese, extra raita) | Priced add-on groups | SHOULD |
| Availability | **Yes** | Item on/off (`status`); stock count shows "Sold out" / "N left" on the till (`Billing.tsx`) | Same | — |
| Combos | **No** | Nothing found | Combo meals with fixed pricing | NICE |
| Pricing by outlet or time | **No** | One price per item | Area- or time-based pricing, happy hours | NICE |
| Photos | **Yes** | Upload, re-encoded to WEBP (`catalogAdmin.uploadItemImage`) | Same | — |

## 5. Customers

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Phone lookup | **Partial** | Name and phone are optional on a bill. **Bill history** searches by phone (trigram index, migration 009). There is no lookup or autofill at the till | Enter a phone at the till and see the name and past orders | SHOULD |
| Customer history / CRM / loyalty | **No** | Bills by phone only | Profiles, visit history, loyalty points, SMS | NICE |

## 6. Inventory

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Stock count per item | **Yes** | `stock_qty` goes down on sale and never below 0; NULL means not tracked (`lib/stock.ts`) | Same | — |
| Low-stock alert | **No** | Only "N left" on the till | Alerts and a reorder list | SHOULD |
| Recipe / raw-material stock | **No** | Nothing found | Recipe-based ingredient deduction, purchases, wastage | NICE |

## 7. Reports

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Day-end (Z) report | **Yes** | Bills, gross, discount, tax, round-off and net, by payment mode and bill type, plus the voids with reason and who did them. Printable on the 80 mm printer (`reports.dayEnd`, `Reports.tsx`) | Same, often also by cashier and shift | — |
| GST report | **Yes** | Up to 92 days at a time (`reports.gstReport`) | Same, with GSTR-1-ready export | — |
| Sales by item / category over a date range | **Partial** | The dashboard shows today's top items and the last 7 days. CSV export is per bill (`csvExport.ts`). There is no item- or category-wise report for a chosen period | Item, category and variant sales for any period | **MUST** |
| Sales by hour | **Partial** | Today only (dashboard "Busiest hours today") | Any period | NICE |
| Payment-mode report | **Yes** | In the Z report, by date | Same | — |
| Void and discount report | **Partial** | The Z report lists voids and the total discount. There is no per-bill discount list over a period | Per-bill discount and void detail, by staff member | SHOULD |
| Staff / waiter report | **Partial** | **Waiter activity** (orders pending, accepted, rejected, cancelled). No sales by cashier | Sales and voids by cashier or waiter | SHOULD |

## 8. Users

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Roles | **Yes** | 7 roles: admin, manager, owner (view only), billing, kitchen, cafe_billing, waiter. Checked on the server for every request (`lib/config.ts`, `nav.ts`) | Configurable permissions | — |
| PIN / quick login | **No** | Username and password (at least 8 characters) | 4–6 digit PIN switch on shared tills | SHOULD |
| Shift open / close with cash float | **No** | Nothing found. The Z report is per day, not per shift or drawer | Opening float, cash in/out, shift close with variance | SHOULD |
| Audit log | **Yes** | Admin and owner (`Audit.tsx`) | Same | — |

## 9. Printing

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Bill print, 80 mm | **Yes** | Browser printing, a page sized to the bill, GST invoice layout. **Not yet tested on a real printer** (`pos/PRINTING.md`) | Direct ESC/POS printing | — (test before go-live) |
| Bill reprint | **Yes** | Bill history, marked DUPLICATE / CANCELLED | Same | — |
| KOT print | **Yes** | See §2 | Same as §2 | — (test before go-live) |
| Cash drawer kick | **No** | Not possible with browser printing | Drawer opens on cash payment | NICE |

## 10. Reliability

| Feature | Ours | Evidence | Real POS (typical) | Priority |
|---|---|---|---|---|
| Offline billing | **No** | Hosting is planned on Oracle Cloud, so a till with no internet cannot bill. The web app has no service worker or offline queue. Fallback: 4G router, then paper pad (`CLIENT_SETUP_GUIDE.md` §5) | Offline billing on the till, synced when back online (a key selling point of Petpooja/Posist) | **MUST** (offline mode, or a mandatory 4G fail-over router plus a paper procedure) |
| Retry safety (no duplicate bills or orders) | **Yes** | `client_ref` idempotency for bills, QR and waiter orders. A "not confirmed" sale can be restored without double billing (`pendingSale.ts`, migration 011) | Same | — |
| Live sync across devices | **Yes** | WebSocket with automatic reconnect; alerts shared across servers through PostgreSQL (`realtime.ts`, `pgFanout.ts`) | Same | — |
| Backups | **Partial** | Backup scripts exist (VPS kit, R2 planned). A restore has not yet been proven on the production host | Managed by the vendor | **MUST** (prove one restore before go-live) |

## 11. Other channels (not in the brief, but standard in India)

| Feature | Ours | Real POS (typical) | Priority |
|---|---|---|---|
| Zomato / Swiggy order integration | **No** | Aggregator orders land directly in the POS and print a KOT | SHOULD (if the restaurant sells on aggregators) |
| Own website ordering | **Partial**: built, switched off, Razorpay untested | Online ordering module | NICE |

---

## Must-have gaps, ranked

Ranked by how soon service would break without them.

1. **KOT printing.** Built (#13, with reprint). Test on a real 80 mm kitchen printer before go-live.
2. **Kitchen tickets for counter and takeaway sales**, with a takeaway/parcel order type. A DIRECT sale never reaches the kitchen today, and parcel orders are a large share of Indian family-restaurant trade.
3. **Internet resilience.** Hosting is planned on Oracle Cloud, so either build offline billing or make a **4G fail-over router mandatory** with a rehearsed paper-pad procedure. Decide this before go-live.
4. **Split payment** (cash + UPI on one bill). This happens daily, and without it cash and UPI totals in the Z report won't reconcile.
5. **Complimentary items and discount reasons.** Cashiers are now capped at 20%, but there is no NC/complimentary mark and no discount reason in the reports.
6. **Cancellation KOT.** Removing an item after its KOT now needs a reason and is audited, and a served item can't be removed (#71). The kitchen still gets no printed cancellation slip.
7. **Item- and category-wise sales report** for any date range. Owners use it daily to decide stock and menu.
8. **Prove one backup restore and one real-printer bill print** on the production setup before the first service.

**Next tier (SHOULD):** half/full variants and priced add-ons; merge tables and split bill; PIN login and shift cash float; sales by cashier; low-stock alerts; partial refunds; credit customers; kitchen/bar station routing; Zomato/Swiggy integration.
