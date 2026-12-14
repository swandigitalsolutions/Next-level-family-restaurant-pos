# Acceptance checklist — Next Level Family Restaurant POS

Every line is tested **by hand in a real browser** on the exact build that goes
to the client, at **counter PC 1440×900**, **tablet 1024×768 / 768×1024** and
**phone 390×844**, light and dark theme. A line passes only with a screenshot
and, where money is involved, the stored bill checked in the database.
Nothing ships until every line is **PASS** (or the owner signs off an exception).

Legend: **[ ]** not run · **PASS** · **FAIL #bug**

---

## A. Sign-in and roles
- A1 Each role lands on its own home: admin/manager/cashier → Dashboard or till, cook → Kitchen, cafe → Cafe till, waiter → Tables, owner → Dashboard.
- A2 Owner menu is exactly: Dashboard, Staff (view only), Bill history, Audit log, Reports. No billing anywhere; every write is refused by the server.
- A3 Each role sees only its own menu; typing another role's URL redirects; the server refuses its actions.
- A4 Wrong password ×7 → lockout with a clear countdown; correct login after it expires.
- A5 Sign out from every role; a deactivated user is signed out and cannot sign in.
- A6 Session survives a page reload; expired session returns to login without losing an unsaved bill silently.

## B. Tables (cashier, waiter, admin)
- B1 All tables visible on the till and the waiter tablet (test with 25 tables), in natural order T1…T25, no hidden overflow.
- B2 Table state is always true and **updates live on every device** without refresh: Free → Pending (waiter order sent) → Occupied (bill open) → Free (settled/released).
- B3 A table opened by mistake with nothing on it frees itself after 10 minutes; Release frees it immediately.
- B4 Move table (whole bill to a free table) and Move items (some lines to another table) — totals, kitchen tickets and waiter orders follow; both tables update live.
- B5 Admin: add, rename, change seats, show/print QR, new QR code, **delete** (unused → removed; used → archived and hidden everywhere; open bill → refused with a clear message).
- B6 Tables & QR screen shows each table's true state (Free / Occupied ₹amount), never stale "N open" counts.

## C. Waiter tablet (phone and tablet)
- C1 Tap any free or occupied table → menu opens; nothing ever blocks starting a new order.
- C2 Search, category chips (scroll/wrap works, no dead controls), add, qty ±, remove, item note, order note.
- C3 Review order / Send button always visible and tappable — nothing overlaps it (bottom bar, keyboard, safe area).
- C4 Send → order appears on billing within seconds; double-tap sends once; offline send shows "not confirmed" and retry sends once.
- C5 Billing accepts → waiter sees Accepted live; kitchen Cooking/Ready/Done → waiter sees each live.
- C6 Billing rejects with reason → waiter sees the reason; table is **not** stuck; Edit & resubmit works; new order on the same table works.
- C7 Waiter cancels own order: pending → allowed; accepted but not cooking → allowed with reason (items off the bill, kitchen told); cooking started → not allowed, clear message.
- C8 My orders: live orders show a running timer; served / rejected / cancelled show their final time, no running timer.
- C9 Two waiters on the same table; one waiter on two devices — both stay in sync.
- C10 Waiter cannot reach billing, reports, menu edit or other waiters' orders.

## D. Billing counter — food and bar tills
- D1 Table mode: choose a table first (no phantom table); add items; Send to kitchen; reload keeps the running bill.
- D2 "Send to kitchen" on a table sends only newly added food to the kitchen (once); bar items never go to the kitchen.
- D3 Direct sale: dish → Settle → Save in ≤ 4 taps; the food (and a cafe sale) reaches the kitchen once.
- D4 Discount ₹ and %; GST % 0/5/12/18/28 (invalid refused); CGST/SGST shown; bar drinks at their own rate.
- D5 Round-off to the nearest rupee shown and stored; total on screen = settle button = printed bill = stored bill.
- D6 Payment mode dropdown (Cash / UPI / Card); Cash shows received + change and blocks short cash; Card/UPI exact.
- D7 Settle a mixed table → FOOD bill + ALC bill, discount split, both printed.
- D8 Save & print → one receipt per bill; reprint from Bill history marked DUPLICATE.
- D9 Offline mid-settle → "not confirmed", cart kept; retry bills exactly once.
- D10 Two cashiers on the same table at once → no lost or duplicated items, no error page.
- D11 Switching Table ↔ Direct sale never silently loses a cart.
- D12 Long item names, 50 qty, 30 lines — layout holds, only the item grid scrolls, all buttons reachable.

## E. QR orders board (billing)
- E1 New guest and waiter orders appear live and ring; Accept → kitchen rings; Reject needs a reason.
- E2 Default view shows only **live** orders (New → Ready); served/closed/rejected/cancelled move to their filters; no timer runs on finished orders.
- E3 Cancel an accepted order (reason) → kitchen ticket cancelled, items off the bill.
- E4 Counts on filters always match the cards shown.
- E5 Alarm stops when nothing is waiting.

## F. Guest QR menu (customer's phone)
- F1 Opening the table QR shows the menu with photos, categories and **search** across all dishes.
- F2 Order → status live (Received → Accepted → Cooking → Ready → Served); rejected shows a polite message.
- F3 Archived / deleted table's QR shows "This table is no longer in use".
- F4 Prices on the guest cart match what the bill will charge (GST note where applicable).

## G. Kitchen display
- G1 Tickets from waiter, guest QR and counter, oldest first, with table, waiter, items, notes — **no prices**.
- G2 Start cooking → Ready → Handed over updates everywhere live; cancelled ticket shown clearly and stops.
- G3 Sound rings on new tickets; offline banner; reconnect catches up.
- G4 KOT prints automatically on the kitchen printer, exactly once per new order (waiter, guest QR, counter): KOT no., order ref, table, waiter, time, qty × rate = amount, notes, total. Reprint KOT works; no duplicate print on reconnect or reload.

## H. Cafe till
- H1 Add items, discount, GST %, payment mode, running total includes GST and round-off; Save / Save & print.
- H2 Today's takings on the cafe screen match the bills.

## I. Receipt (80 mm thermal)
- I1 Logo, name, GSTIN 29DAJPM7356F1Z8, FSSAI 21226012000778, TAX INVOICE, bill no, full date with year, table, cashier.
- I2 Lines: item, qty × rate, amount; Subtotal, Discount, CGST/SGST (or Tax), Round off, GRAND TOTAL, payment mode, SAC 996331.
- I3 One page per bill, 80 mm wide, only as long as the bill, black on white; logo printed on the first print.
- I4 Cancelled bill reprint says CANCELLED — NOT A VALID BILL.
- I5 First print on the restaurant's real printer: nothing cut off, auto-cut once per bill.

## J. Admin back office
- J1 Menu: add / edit / price change / availability / photo remove → till, waiter and guest menu update; card without photo is compact.
- J2 Staff: add, edit, role change, password reset, deactivate, reactivate, **delete** (no history → deleted; with history → deactivate only); cannot delete self or last admin.
- J3 Audit log records every money and permission action with who and when.
- J4 Void a bill: manager/admin only, reason required, removed from takings.

## K. Reports and dashboard
- K1 Dashboard "today" figures (sales, bills, payment mix, busiest hours, top items) equal the database for today only.
- K2 GST report for a date range equals the sum of stored bills (CGST, SGST, bar tax), CSV download opens correctly.
- K3 Day-end (Z) report equals the dashboard and the bills; prints on 80 mm.
- K4 Bill history: search by number/customer/date, filters, export.

## L. Reliability and layout (every screen)
- L1 No console errors on any page for any role.
- L2 No horizontal scroll; nothing overlapped or cut off; every list reachable; touch targets ≥ 44 px.
- L3 Light and dark theme readable; receipt always black on white.
- L4 Network drop and return on every role: banner, no lost data, catches up.
- L5 Server restart during service: tills reconnect, no lost bills.
- L6 Data retention: all bills kept; backups configured and a restore tested before go-live.
