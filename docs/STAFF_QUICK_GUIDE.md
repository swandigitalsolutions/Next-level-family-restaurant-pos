# Staff quick guide

One page per job. Find your role and read only that page.

**Rules for everyone**
- Sign in with **your own** username and password. Never share them.
- **Sign out** when you leave the device.
- A bill can never be deleted. If something is wrong, ask a manager.
- Items marked **(coming)** don't exist in the system yet.

---

## Cashier (Food and Bar tills)

You sign in as `billing`. Open **Food billing** or **Bar billing**.

**A quick counter sale (no table)**
1. Search or tap items to add them. Use **+ / −** to change the quantity.
2. Optional: add a discount (₹ or %), and the customer's name and phone.
   - You can give **up to 20%** of the bill. For more, call a **manager**.
3. **Food bill:** check the **GST %**. It is normally 5% and stays as set.
4. Choose **Cash**, **Card** or **UPI**.
   - For cash, type the cash received. A sale with less cash than the total can't be saved.
5. Press **Save & print**. The bill prints.
   - Use **Save** only if the customer doesn't want a printed bill.

**A table**
1. Choose the table. It becomes busy.
2. Add the items, then press **Save to table**. The dishes go to the **kitchen**, and a KOT prints there.
3. Add more later the same way and press **Save to table** again.
4. When the guests ask for the bill, press **View bill**, check it, then press **Save & print**.
   - A table with **food and drinks** prints **two bills**: `FOOD-…` and `ALC-…`.
5. **Opened the wrong table** and nothing is on it yet? Press **Release table**. If you forget, an empty table frees itself after 10 minutes. Tap it to open it again; anything you had added on the till is kept.

**Moving a table**
1. On the open table, press **Move**.
2. Move the **whole bill** to a free table, or pick **some items** (and how many of each) to move to another table.

**Orders from QR codes and waiters** (the **QR orders** screen)
- A new order **rings**.
- Press **Accept to Kitchen** to send it to the kitchen. It is added to that table's bill.
- Or press **Reject order** and type a reason. The waiter sees it and can fix the order.

**Reprint a bill**
- Open **Bill history**, find the bill by number, name or phone, and print it. It prints marked **DUPLICATE**.

**A mistake on a printed bill**
- Call a **manager**. Only a manager can cancel a bill.

**"Not confirmed" after a sale**
- **Don't ring it up again.** Wait for the till to show either "Billed as …", or **Restore sale** to resend it safely.

**Not yet possible (coming)**
- Paying one bill with two methods (part cash, part card).

---

## Waiter (tablet or phone)

You sign in as `waiter`. You see **Tables & orders**.

**Take an order**
1. Tap the **table**.
2. Tap the dishes. Use **+ / −** for quantity. Add a note to a dish (for example "no onion") or to the whole order.
   - Greyed-out items are **Unavailable**.
3. Press **Send to billing**. The order goes to the billing counter for approval.

**Follow your orders**
- Your orders show their status: **Pending → Accepted → Preparing → Ready**.
- **Ready** means the food can be served.
- **Rejected:** read the reason, press **Edit & resubmit**, fix the order and send it again.
- **Cancel order:** you can cancel your own order **only while it is still Pending**.

**Good to know**
- You never handle money or bills. The cashier settles the table.
- If sending fails or the screen says **offline**, check the Wi-Fi and press **Send to billing** again. The system recognises a resend, so the order is never placed twice.

---

## Kitchen

You sign in as `kitchen`. You see **Kitchen orders**.

1. **After every restart, tap the screen once**, or the alarm can't sound.
2. A new order **rings** and appears with:
   - the table;
   - the dishes and their notes;
   - the waiter's name, if a waiter took it.
3. Press **Start cooking** when you begin.
4. Press **Ready** when it's ready to serve. The waiter and the guest's phone see it at once.
5. Press **Done** when it has left the kitchen.
6. **Cancelled** on a ticket means reception or the waiter cancelled it. Stop cooking it.

**KOT slips**
- Every new order prints a **KOT** on the kitchen printer, numbered **K-0001**, K-0002… from the start of each day.
- Check the top of the screen says **Auto-print KOT: On**. Only the main kitchen device should be On.
- A KOT didn't print, or you need another copy? Tap **Reprint KOT** on that ticket.
- Reloading the screen does not print the same KOT again.

The kitchen screen never shows prices.

**At 4 am** the previous day's leftover tickets close by themselves, so the screen starts the day clean.

---

## Cafe counter

You sign in as `cafe_billing`. You see **Cafe billing**.

1. Search or tap items. Use **+ / −** for quantity.
2. Optional: a discount in ₹.
3. Check the **GST %**. It is normally 5% and stays as set.
4. Choose **Cash**, **Card** or **UPI**, then press **Save & print**.
5. **Today at this counter** shows your sales for today.

Reprints and cancellations: ask a manager.

---

## Manager

You sign in as `manager`. You can do everything a cashier does, plus the following.

**Discounts above 20%**
- Cashiers are limited to 20%. For a bigger discount, sign in on the till with your own account and give it yourself.

**Cancel a bill**
1. Open **Bill history**, open the bill, and cancel it.
2. Type a real reason (at least 4 characters). The bill stays on record marked **CANCELLED** and drops out of sales.

**Menu**
- **Menu** screen: add or edit items, prices, categories and photos.
- Bar items need a bottle size and a tax %.
- Set stock counts where you track stock.
- Switch off sold-out items.

**Tables & QR**
- Add or edit tables.
- **Show QR** for one table, or **Print all table codes**.
- A table with past bills can't be deleted. It is archived instead, and its history stays.

**Reports**
- **Dashboard:** today's sales, bills, average bill, payment mix, busiest hours, top items and the last 7 days.
- **Reports → Day-end (Z):** print at closing and check the cash against it.
- **Reports → GST report:** GST totals for up to 92 days at a time.
- **Bill history → Export CSV:** sales for any period, for the accountant.
- **Waiter activity:** each waiter's orders: pending, accepted, rejected and cancelled.

**Kitchen screen and waiter support**
- You can open the **Kitchen** screen and the **QR orders** board.

**Not your role:** adding staff and reading the audit log are admin-only.

---

## Owner

You sign in as `owner`. **You can see everything, but you can't change anything**, so nothing you tap can alter a bill.

- **Dashboard:** today's sales, bills, payment mix, top items and the last 7 days.
- **Bill history:** any bill. Search by number, name or phone.
- **Reports:** the Day-end (Z) report and the GST report.
- **Staff:** who works here and their roles (view only).
- **Audit log:** who did what and when, including cancelled bills and the reasons given.

To change staff, prices or bills, ask the **admin** or a **manager**.
