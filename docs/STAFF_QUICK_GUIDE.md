# Staff quick guide

One page per job. Find your role and read only that page.

**Rules for everyone**
- Sign in with **your own** username and password. Never share them.
- **Sign out** when you leave the device. If you're signed out in the middle of a sale, the unsaved sale comes back only when **you** sign in again on the **same till**, on the **same business day** (04:00 to 04:00). Unsaved items for a table come back onto **that table's bill only if it is still open**. If the bill was closed, they're dropped and the till shows **"Not restored: Table X's bill was closed."** Another person never sees it, and a sale left overnight is dropped.
- A bill can never be deleted. If something is wrong, ask a manager.
- Items marked **(coming)** don't exist in the system yet.

---

## Cashier (Food till)

You sign in as `billing`. Open **Food billing**. (The bar menu is empty; bar items aren't used.)

Every new QR and waiter order rings on your screen first. Accept it quickly: if it waits 5 minutes, the manager is alerted too. The alarm is called **Table orders** (from a waiter or a guest's QR scan). If you hear nothing, open **Order sounds** at the top and check **Table orders** isn't muted.

**A quick counter sale (no table)**
1. Search or tap items to add them. Use **+ / −** to change the quantity.
2. Optional: add a discount (₹ or %), and the customer's name and phone.
   - You can give **up to 20%** of the bill. For more, call a **manager**.
3. **Food bill:** check the **GST %**. It is normally 5% and stays as set.
4. Choose **Cash**, **Card** or **UPI**. For food the owner eats or takes, call a **manager**.
   - For cash, type the cash received. A sale with less cash than the total can't be saved.
5. Press **Save & print**. The bill prints, and food goes to the **kitchen**.
   - Use **Save** only if the customer doesn't want a printed bill.

**AC Hall and packing charges** (Food bill only)
- Guests sitting in the **AC hall**? Turn on **AC Hall (+₹15)**. The bill shows **AC Hall Charges ₹15.00**. It is **Off** for every new bill.
- A parcel? Type the amount in **Packing charges**. It starts at **0** for every bill and can be at most ₹2,000.
- Both charges are added after the discount, and **GST is charged on them** at the food rate.
- Both sit just under **Discount**, for a counter sale and for a table. On a table, set them before you settle the bill.

**A table**
1. Choose the table. It becomes busy.
2. Add the items, then press **Send to kitchen**. A KOT prints there and the table stays open.
3. Add more later the same way and press **Send to kitchen** again. (Bar items alone show **Save to table**: they don't go to the kitchen.) On the open table, each round's items are tagged with their order number.
   - On the settled bill, the same dish from several rounds prints as **one line** (for example 2 × ₹200).
   - **Taking an item off:** an item already sent to the kitchen but not served can come off only with a **reason**. The reason is recorded in the audit log. Once the kitchen has marked it **Done**, it is served, and **a served item can't be removed from the bill**, not even by a manager.
4. When the guests ask for the bill, press **View bill**, check it, then press **Save & print**.
5. **Opened the wrong table** and nothing is on it yet? Press **Release table**. If you forget, an empty table frees itself after 10 minutes. Tap it to open it again; anything you had added on the till is kept.

**Moving a table**
1. On the open table, press **Move**.
2. Move the **whole bill** to a free table, or pick **some items** (and how many of each) to move to another table.

**Orders from QR codes and waiters** (the **QR orders** screen)
- A new order **rings**.
- Press **Accept to Kitchen** to send it to the kitchen.
- **Guest QR orders and waiter orders** then go onto the table's bill automatically, and the table shows as occupied to the cashier and the waiters.
- A guest order accepted before the update may still show **Add to table bill**: press it, or it won't be charged.
- **Waiter order you can't take:** press **Reject** and type a reason. The waiter sees it and can fix the order. Once accepted, a waiter order can still be **cancelled with a reason** until the kitchen marks it Done.
- **Guest QR order you can't take:** press **Cancel** before the kitchen marks it Done. Once accepted, type a reason: its items come off the bill.

**A waiter wants to change an accepted order**
- The request **rings** and shows at the top of **QR orders**, under **Waiting for your approval**:
  - **EDIT REQUEST**: the dishes to add (**+**) and to take off (crossed out), and the new total.
  - **DELETE REQUEST**: the waiter's reason.
- Press **Approve**: the table's bill changes, and the kitchen gets an alert and an **EDITED KOT**.
- Press **Reject** and type a reason. The waiter sees the reason.
- If the food has already been served, or the table settled, the request can't go through. The app turns it down and tells the waiter.
- An order the waiter changed shows an **Edited** tag.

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

**Change an order you've sent**
- **Still Pending** (billing hasn't accepted it yet): press **Edit order**, change the dishes, press **Save changes**. It changes at once.
- **Accepted, Preparing or Ready**: press **Edit order**, add or remove dishes, then press **Send edit to billing**. Billing must approve it before the kitchen sees it.
- To take the whole order back: press **Delete order** and type a reason. Billing must approve it.
- While billing decides, the order says **Edit requested** or **Delete requested**. Changed your mind? Press **Withdraw request**.
- If billing says no, you see **Billing rejected your edit** (or **delete**) and the reason.
- Once the kitchen marks the order **Done** (served), it can't be changed.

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
- **Auto-print KOT** is **On** by default. Only the main kitchen device should be On; switch it Off on any other device showing this screen.
- A KOT didn't print, or you need another copy? Tap **Reprint KOT** on that ticket. The copy says **REPRINT**, and every reprint is recorded with your name. **Don't cook a REPRINT as a new order.**
- Reloading the screen does not print the same KOT again.
- The KOT shows who sent the order: the waiter's name, or **Guest QR** (the customer ordered by QR code) or **Counter** (the cashier).
- Press **Done** only when the food has really left the kitchen. After that it counts as **served** and can't be taken off the bill.
- The printed KOT shows prices, unless the owner has switched them off. The kitchen screen never shows prices.

**An edited order**
- When billing approves a waiter's change, the ticket **rings**, the screen flashes and a red box shows **ORDER EDITED – PLEASE CHECK**:
  - **+** dishes to add;
  - crossed-out dishes to stop or leave out.
- An **EDITED KOT** prints with only the changes. **Cook only the + lines from it, not the whole order again.**
- Read the change, then press **Seen**. The red box goes on every kitchen screen.
- If a waiter deletes the order, the ticket shows **Cancelled**. Stop cooking it.

**At 4 am** the previous day's leftover tickets close by themselves, so the screen starts the day clean.

---

## Cafe counter

You sign in as `cafe_billing`. You see **Cafe billing**.

1. Search or tap items. Use **+ / −** for quantity.
2. Optional: a discount in ₹.
3. Check the **GST %**. It is normally 5% and stays as set.
4. Choose **Cash**, **Card** or **UPI**, then press **Save & print**. The order goes to the **kitchen**.
5. **Today at this counter** shows your sales for today.

Reprints and cancellations: ask a manager.

---

## Manager

You sign in as `manager`. You can do everything a cashier does, plus the following.

**Owner's account (no charge)**
- For food the owner gives away (family, guests of the owner), settle the table or direct sale with **Payment mode → Owner's account (free)**. Add an optional note saying who it was for.
- **Payable is ₹0**, with no discount and no GST, and the printed bill says **OWNER'S ACCOUNT — NOT CHARGED**.
- It's left out of sales, GST and payment totals. The owner sees every such bill, and it's recorded in the audit log.
- Only a manager or admin, on a table or a direct sale. Cashiers and the cafe counter don't have this option.

**Discounts above 20%**
- Cashiers are limited to 20%. For a bigger discount, sign in on the till with your own account and give it yourself.

**Cancel a bill**
1. Open **Bill history**, open the bill, and cancel it.
2. Type a real reason (at least 4 characters). The bill stays on record marked **CANCELLED** and drops out of sales.
3. A bill from a **closed month** (its report already saved) can't be cancelled. It shows "Month closed — this bill can't be cancelled."

**Menu**
- **Menu** screen: add or edit items, prices, categories and photos.
- The bar menu stays empty: no bar items are used. Its tab shows "No bar items", and **+ Item** stays greyed out because there is no bar category. That's expected.
- Set stock counts where you track stock.
- Switch off sold-out items.

**Tables & QR**
- Add or edit tables.
- **Show QR** for one table, or **Print all table codes**.
- A table with past bills can't be deleted. It is archived instead, and its history stays.

**Reports**
- **Dashboard:** today only: sales, bills, average bill, discounts, cancelled bills, sales by hour, Food and Cafe split, how they paid and tables by sales.
- **Reports → Day-end (Z):** print at closing and check the cash against it.
- **Reports → GST report:** GST totals for up to 92 days at a time.
- **Bill history → Export CSV:** sales for any period, for the accountant.
- **Waiter activity:** each waiter's orders: pending, accepted, rejected and cancelled.

**Kitchen screen and waiter support**
- You can open the **Kitchen** screen and the **QR orders** board.
- **Escalation:** QR and waiter orders go to the billing counter first. You're alerted (with a sound) only when one has waited **5 minutes** without being accepted. It then shows on your **QR orders** board, so accept or reject it there.
- The kitchen board doesn't ring for you.

**Not your role:** adding staff and reading the audit log are admin-only.

---

## Owner

You sign in as `owner`. **You can see everything, but you can't change anything**, so nothing you tap can alter a bill.

- **Owner's account:** a badge shows when a manager has settled new bills to your account. The **Owner's account** tab lists them by month (pick the month): bill number, items, value, date, who settled it and their note. Opening it clears the badge. A cancelled one stays in the list marked **Cancelled**, with who cancelled it and the reason, and isn't counted in the totals.
- **Dashboard:** choose **Today**, **7 days**, **30 days** or **This month** at the top. You see sales, bills, average bill, discounts, cancelled bills, sales by hour, Food and Cafe split, how they paid, tables by sales, a **Last 30 days** trend, the **Top 10 items** and **Slow movers** (not on Today). **Tables by sales** includes a **Counter (direct sale)** row for sales with no table. There is also an **Owner's account** tile (value given, not charged). Only the owner gets the range tabs; managers and admins see today only.
- **No order sounds.** Your screens never ring.
- **Bill history:** any bill. Search by number, name or phone.
- **Reports:** the Day-end (Z) report, the GST report and **Month**: any month's totals, GST, daily sales, top items and every bill, with **Download PDF**. The month view and its PDF also show **cancelled bills** (how many, their value, not in sales) and list the **Owner's account** bills separately, as not charged and not in sales. Each closed month is saved as a PDF automatically and listed under **Saved month reports** by name (for example "November 2026"), each with its own **Download PDF** button. Saved reports are never deleted. Report dates read like "15 Nov 2026".
- **A closed month's bills can't be cancelled.** Once its PDF is saved, **Bill history** shows "Month closed — this bill can't be cancelled." on its bills instead of the cancel button.
- **Staff:** who works here and their roles (view only).
- **Audit log:** who did what and when, including cancelled bills with the reasons given, items taken off a table with the reason, and every KOT reprint.

To change staff, prices or bills, ask the **admin** or a **manager**.
