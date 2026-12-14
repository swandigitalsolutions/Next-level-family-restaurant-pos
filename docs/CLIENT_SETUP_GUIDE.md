# Restaurant setup guide

For the restaurant owner and manager. It covers what to buy, how to set up the printers, what to do on the first day, and the daily routine.

Items marked **(coming)** are planned but not built in the software yet. Don't plan service around them.

---

## 1. What to buy

The POS runs in a **web browser**. Any device with an up-to-date **Google Chrome or Microsoft Edge (version 131 or newer)** can be a till, a kitchen screen or a waiter tablet. You don't install any POS software on the tills.

| # | Item | How many | Why |
|---|---|---|---|
| 1 | **Counter PC, laptop or Windows touch POS terminal** | 2: Food and Cafe | Bills are rung up here. The bar menu is empty for now, so no Bar till is needed. **Choose Windows.** Bills print through the computer's own printer driver, and Windows is the tested choice for thermal printers. A laptop keeps working through a power cut on its battery |
| 2 | **80 mm thermal receipt printer** with auto-cutter, USB connection and a Windows driver | 2, one per till | Prints the customer's tax invoice. **It must be 80 mm (3-inch) paper.** A 58 mm printer cuts off the prices on the right. Suitable models include Epson TM-T82/T88, TVS RP 3160, Posiflex, Rugtek, or a generic 80 mm USB printer |
| 3 | **Kitchen device**: a Windows PC, laptop or tablet with a 10-inch or larger screen, on a wall mount | 1 | Orders appear here with a loud alarm, and it prints the KOTs. It must have Chrome or Edge and a USB port for the kitchen printer. Keep it plugged in |
| 4 | **Kitchen 80 mm printer for KOTs** (same type as item 2) | 1 | Prints a KOT (kitchen order ticket) for every new order, numbered K-0001, K-0002… each day |
| 5 | **Waiter phones or tablets** | 1 per waiter on shift | Waiters take orders at the table and send them to the billing counter. A 7–10-inch Android tablet or any recent smartphone with Chrome works. They don't print |
| 6 | **Router** with **two Wi-Fi networks**: staff and guest | 1 | Tills, the kitchen and waiters use the **staff** Wi-Fi. Customers use the **guest** Wi-Fi to scan the table QR codes. Keep the two separate so customers can't reach staff screens |
| 7 | **Thermal paper rolls**, 80 mm | A box | Keep at least a week's supply |
| 8 | **Reliable broadband**, plus a **4G backup router with a data SIM** | 1 each | **The POS runs on an online server (Oracle Cloud), so billing needs the internet.** The 4G router takes over when the broadband fails |
| 9 | **UPS** (600–1000 VA) | 1 | Keeps the router and the modem running through short power cuts. Desktop tills need one too; laptops have batteries |
| 10 | **Numbered paper bill pad** | 1 | Backup for when the internet or the system is down (see §5) |

No server is needed in the restaurant: it runs online. *Alternative:* a small on-site server (such as a Raspberry Pi with an SSD, battery clock and backup drive) keeps billing working without internet. Your installer can advise.

**Not needed, or not supported:**
- **Cash drawer that opens by itself.** The software can't trigger it. Use a drawer you open by hand or with a key.
- **Barcode scanner.** Not used.
- **Card machine or UPI QR.** Use your bank's own machine. The POS is not connected to it: the cashier records the payment as Card or UPI.

---

## 2. Printer setup, step by step

Do this once on each till, for its own printer.

1. **Install the driver.**
   - Install the printer maker's Windows driver from its CD or website.
   - Connect the printer by USB and switch it on.
   - Open **Settings → Bluetooth & devices → Printers & scanners** and check that the printer is listed.
2. **Print the printer's own test page.**
   - Switch the printer off.
   - Hold the **FEED** button and switch it on.
   - A test slip proves the paper and the print head work.
3. **Set the paper to 80 mm roll.**
   - Open the printer's **Printing preferences**.
   - Set the paper size to **80 mm × Receipt** (it may be called "Roll paper" or "Continuous").
   - **Never leave it on A4 or Letter.** On A4, one line prints at the top of a long blank slip.
4. **Make it the default printer.**
   - In the same Settings page, choose the thermal printer and click **Set as default**.
   - Turn off **"Let Windows manage my default printer"**.
5. **Set Chrome's print settings.** This only has to be done once, because Chrome remembers it for each printer.
   - Open the POS and ring up a test sale with **Save & print**.
   - In the print box, open **More settings** and set:
     - **Margins: None**
     - **Headers and footers: off.** Otherwise every bill prints the web address and the date.
     - **Scale: 100**, not "Fit to page".
   - The paper size shown should be about 80 × 85 mm for a short bill. If it shows A4, update Chrome.
6. **Skip the print box (recommended for a busy counter).**
   - Make a desktop shortcut that opens Chrome like this:
     ```
     chrome.exe --kiosk-printing --app=http://<POS address>
     ```
   - Use this shortcut to open the POS. Bills then print straight to the default printer, with no print box.
7. **Test print checklist.** All of these must pass before opening:
   - A short bill prints on **one slip**, with nothing cut off on the right and **one cut**.
   - A long bill (15 or more items) comes out as **one continuous slip**.
   - A reprint from **Bill history** says **DUPLICATE**.

> To check the layout without using paper, choose **Save as PDF** in the print box. The PDF shows exactly what the roll will print.

### Kitchen KOT printer

Do steps 1–5 above on the **kitchen device**, with the kitchen printer as its default printer. Then:

1. **Make the kitchen shortcut.** It opens the kitchen screen straight away and prints with no print box:
   ```
   chrome.exe --kiosk-printing --app=http://<POS address>/kitchen
   ```
2. **Sign in** with a `kitchen` account and tap the screen once (for the sound).
3. **Check auto-print.** **Auto-print KOT** at the top is **On** by default. It is set on each device separately: switch it **Off** on any other device that opens the kitchen screen, or both will print.
4. **Test.** Send one order to the kitchen. One KOT should print, numbered **K-0001** on the first order of the day.
   - Reload the page: the same KOT must **not** print again. Each ticket prints once on this device.
   - Tap **Reprint KOT** on the ticket: it prints again, marked **REPRINT**.

**What a KOT shows.** The KOT number, the table, the time and the dishes with their notes. It also shows who sent the order: the waiter's name, or **Guest QR** or **Counter** when no waiter took it.

**Reprints are recorded.** The server decides whether a print is a reprint, so any second print of the same ticket, from any device, says **REPRINT**. Each reprint is recorded in the **Audit log** with who did it. This stops a second copy being passed off as a new order.

**Prices on the KOT.** The KOT shows rates and the total by default. To print KOTs without prices, ask your installer to set `KOT_SHOW_PRICES=false` on the server. The kitchen screen itself never shows prices.

---

## 3. First day setup

The admin does these steps once, before the first real service.

1. **Change every password.**
   - Sign in as the admin and open **Staff**.
   - Give every account a new password of at least 8 characters.
   - **Deactivate any test or demo accounts**, such as `admin / admin123`. Accounts can't be deleted, only deactivated. They must never be active on the restaurant's system.
   - Changing a password signs that person out everywhere.
2. **Add staff, one account per person.** Never share a login, because the audit log records who did what. Choose each person's role:

   | Role | For |
   |---|---|
   | `billing` | Cashiers on the Food till, and the reception that accepts orders |
   | `waiter` | Waiters with tablets or phones |
   | `kitchen` | The kitchen screen |
   | `cafe_billing` | The outside cafe counter |
   | `manager` | Shift managers: menu, tables, cancelling bills, reports |
   | `owner` | The owner: view-only dashboard, bills, reports and audit log |
   | `admin` | Full control, including staff |

   When someone leaves, **deactivate** their account. It stops working on their next tap.
3. **Tables and QR codes.**
   - Open **Tables & QR** and add each table with its number and seats.
   - Click **Print all table codes**.
   - **Print them from a browser opened at the same address customers will use.** Each code contains that address.
   - If a card is lost, regenerate that table's code and reprint it.
4. **Menu and photos.**
   - Open **Menu** and check every item, its price and its category.
   - The **bar menu is empty**: no bar items are used. Leave it empty. Its tab shows "No bar items", and **+ Item** stays greyed out because there is no bar category.
   - Add photos: tap the photo box and pick a JPEG, PNG or WEBP of up to 12 MB.
   - Switch off any item you don't sell.
5. **GST.**
   - **Food and cafe bills:** the cashier picks the GST rate on the till (0, 5, 12, 18 or 28%). It starts at **5%** and stays as set between sales. Confirm the right rate with your accountant.
   - The GSTIN (29DAJPM7356F1Z8) and FSSAI licence (21226012000778) print on every bill. If either changes, ask your installer to update it, because it needs a rebuild.
6. **Kitchen screen.**
   - Sign in on the kitchen device with a `kitchen` account.
   - **Tap the screen once** to switch on the sound. Browsers stay silent until someone taps.
   - The order alarm is called **Table orders** (a waiter's or a guest's QR order) in **Order sounds**.
   - **Order sounds** ring for `billing` (reception: every new QR and waiter order) and `kitchen` (tickets). `manager` hears only **escalations**: an order still not accepted after 5 minutes (`ORDER_ESCALATE_MIN`). Admin, owner, cafe and waiter screens never ring.
   - Check **Auto-print KOT: On** (see §2, Kitchen KOT printer).
   - Turn screen sleep off and keep the device plugged in.
7. **Server settings.** Your installer sets these. Tell them if you want anything other than the default:

   | Setting | Default | What it does |
   |---|---|---|
   | `MAX_TILL_DISCOUNT_PCT` | 20 | The biggest discount a cashier can give, as a % of the bill before tax. A bigger discount needs a manager or admin signed in on the till |
   | `DAY_CLOSE_HOUR` | 4 (4 am) | When the business day ends. After it, the previous day's leftover kitchen tickets close and unaccepted QR orders expire, so the screens start clean. Anything less than 6 hours old is never closed |
   | `KOT_SHOW_PRICES` | true | Prints rates and the total on the KOT. Set to `false` to hide them |
   | `ORDER_ESCALATE_MIN` | 5 | Minutes a QR or waiter order can wait unaccepted at reception before the manager is alerted (1–120) |

   **Empty tables free themselves.** A table opened by mistake, with nothing on it, frees itself after **10 minutes** without changes.
8. **Rehearse first.** Bills can **never be deleted**, so run a practice service on a **test copy** of the system that your installer sets up, never on the live one. Practise:
   - a food bill and a cafe bill;
   - a table bill;
   - a QR order and a waiter order through to the kitchen, each printing a KOT;
   - a bill reprint and a KOT reprint;
   - a discount above 20% (the cashier is refused; a manager can give it);
   - a cancelled bill.

---

## 4. Daily routine

### Opening

1. **Power and screens.** Switch on the modem and the router, and **check the internet works**. Then open the tills, the kitchen screen and the waiter tablets.
2. **Sign in.** Each person signs in with **their own** account.
3. **Kitchen.** Tap the kitchen screen once so the alarm can sound, and check **Auto-print KOT: On**.
4. **Paper.** Check every printer, including the kitchen printer, has paper and a spare roll nearby.
5. **Test the printer.** If a printer was moved or replaced, print one test bill.

### During service

- **Orders arrive from three places:**
  - the cashier at the till;
  - customers scanning the table QR code;
  - waiters' tablets.
- **QR and waiter orders** ring at **reception** (`billing`) first. Reception accepts them, which sends them to the kitchen, or rejects them with a reason. If one waits **5 minutes** unaccepted, the **manager** is alerted too.
- **Every order sent to the kitchen prints a KOT** on the kitchen printer.
- **Owner's account (no charge).** When the owner eats, takes or gives away food, a **manager or admin** settles the table or direct sale with **Payment mode → Owner's account (free)** and an optional note. Payable is ₹0 and the bill prints **OWNER'S ACCOUNT — NOT CHARGED**. It's left out of sales, GST and payment totals, so it never upsets the cash count. If such a bill is cancelled, it stays in the owner's list marked **Cancelled** with the reason, and drops out of the totals. The owner sees each one in their **Owner's account** tab, on the dashboard and in the month report and PDF, and it's recorded in the audit log. Cashiers and the cafe counter can't use it.
- **The kitchen** marks each order **Start cooking → Ready → Done**. The waiter's tablet and the customer's phone update by themselves.

### Closing: day-end (Z) report

1. **Settle open tables.** Settle every open table. Release any table opened by mistake (an empty one frees itself after 10 minutes anyway).
2. **Print the Z report.**
   - A manager, admin or owner opens **Reports → Day-end (Z)**.
   - Choose today's date and print it on the 80 mm printer.
   - The report shows the number of bills, gross sales, discounts, tax, round-off and **net sales**, split by Cash/Card/UPI and by Food/Cafe, plus the list of cancelled bills.
3. **Count the cash and check it against the Z report.**
   - **Cash:** the cash in the drawer must match the report's Cash total.
   - **Card / UPI:** compare with your card machine's and UPI app's settlement for the day.
4. **Sign out.** Each person signs out.
5. **For your accountant:** a manager can download any period from **Bill history → Export CSV**. **Reports → GST report** gives GST totals for up to 92 days at a time.
6. **Month reports (owner).** The owner's **Reports → Month** tab shows any month's totals, GST, day-by-day sales, top items, cancelled bills (count and value, not in sales) and every bill, with **Download PDF**. When a month closes, its PDF is saved on the server automatically and listed under **Saved month reports** by name (for example "November 2026"), each with a **Download PDF** button. Saved reports are never deleted. Report dates read like "15 Nov 2026". **Once a month's report is saved, its bills can't be cancelled:** Bill history shows "Month closed — this bill can't be cancelled." So cancel any wrong bill before the month ends.

---

## 5. When something goes wrong

### The internet is down

**Billing needs the internet.** Your POS runs on an online server (Oracle Cloud), so without internet the tills, kitchen screen, waiter tablets and QR ordering all stop.

1. If you have a **4G backup router**, switch to it and carry on.
2. If not, write bills on the **numbered paper bill pad**, and take cash, or card/UPI on the bank's own machine.
3. When the internet is back, **enter every paper bill in the POS as a new bill**, in pad order. Then file the pad pages.

> **Alternative setup:** if the POS server is placed **in the restaurant** instead of online, billing keeps working without internet. Only the owner's view from home and the online backup wait for the connection. Ask your installer if outages are frequent.

### Someone was signed out in the middle of a sale

The sale isn't lost. When **the same person** signs in again on **the same till** during **the same business day** (04:00 to 04:00), the unsaved sale comes back. Unsaved items for a table come back onto that table's bill **only if it is still open**. If the bill was closed meanwhile, they're dropped and the till shows **"Not restored: Table X's bill was closed."** Someone else signing in doesn't see it, and a sale left overnight is dropped.

### A sale says "not confirmed"

The connection dropped while saving. **Don't ring it up again.** When the till comes back it shows either:

- **"Billed as FOOD-…, do not charge it again"**, meaning the bill was saved; or
- **Restore sale**, which safely resends the same sale. The same sale is **never** billed twice.

### The printer fails or runs out of paper

- **The bill is still saved.** Printing doesn't affect the sale.
- Fix the printer: paper, cover closed, USB cable, power.
- Reprint from **Bill history**. The reprint is marked **DUPLICATE**.
- **A KOT didn't print** (kitchen printer out of paper or off): fix the printer, then tap **Reprint KOT** on that ticket on the kitchen screen. If no KOTs print at all, check **Auto-print KOT** says **On**.
- **Common fixes:**
  - **Text cut off on the right:** the driver is set to 58 mm. Set it to 80 mm.
  - **A long blank slip:** the paper is set to A4. Set it to 80 mm roll.
  - **Prints to the wrong printer:** set the thermal printer as the default.
  - **The print box appears every time:** open the POS with the `--kiosk-printing` shortcut (§2, step 6).

### No alarm sound

Tap the screen once, which is needed after every reload. Check the device volume, and that **Order sounds** isn't muted. Only `billing` and `kitchen` sign-ins ring for orders; a `manager` rings only for orders waiting over 5 minutes.

### The POS server is down, or a till shows a "Reconnecting…" banner for a long time

1. Check the internet first (see "The internet is down"). If the internet works, switch to the **paper bill pad**.
2. Call your installer.
3. When the system is back, enter the paper bills as new bills. Bills are never edited.

### An item has to come off a table's bill

- **Not yet saved to the table:** remove it freely.
- **Already sent to the kitchen but not served:** it can be removed only with a reason. The reason, the item, the quantity and the amount are recorded in the **Audit log**.
- **Served** (the kitchen pressed **Done**): **a served item can't be removed from the bill** by anyone, a manager included, even with a reason.

### A wrong bill was printed

A **manager or admin** cancels it in **Bill history** and gives a reason. The bill stays on record marked **CANCELLED**, and it drops out of sales. Then ring up the correct bill.

---

## 6. Updating the POS (for your installer)

1. **Back up the database first** (`scripts/backup_db.ps1`, or the server's backup job).
2. **Apply every new database migration, in number order**, before starting the new version. This release needs **021_owner_account.sql** and **022_qr_escalated_at.sql** on top of 001–020. The server won't work properly without them.
3. Install the new server and web app, then restart the server.
4. Sign in on one till and check a test bill, the kitchen screen and the owner's **Owner's account** tab.

Each migration has a matching undo script in `migrations/rollback/`. Roll the server code back first, then the database.

## 7. Coming later (not built yet)

- **Split payment** (part cash, part card) on one bill.
- **Online pre-orders** from the website with Razorpay. This is built but switched off.
- **Automatic cash drawer opening.**
