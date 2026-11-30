# Deployment plan — local-first / hybrid

_21 Nov 2026 (revised after the management decisions of the same day).
**Nothing has been deployed, bought or configured.** Prices are estimates
from Indian retail listings and third-party summaries (November 2026),
marked "est."; confirm with a supplier before ordering. Steps marked
**[verify on site]** depend on hardware that has not been tested._

The step-by-step install commands already exist in `DEPLOYMENT_GUIDE.md` (Pi)
and are referenced rather than repeated. This document decides **what to
buy, how to wire it, how it behaves when things fail, and what must be
proven on site** before the restaurant relies on it.

---

## 1. Target architecture

```
                         ┌──────────────── internet (broadband; optional 4G backup) ───────────────┐
                         │                                                                          │
   owner at home ──https──▶ staff.<domain>  ── Cloudflare Access (email PIN) ──┐                     │
   public website ─https──▶ menu.<domain>   ── only /api/website/menu, photos ─┤ Cloudflare Tunnel   │
                         │                                                     │ (outbound from Pi)  │
                         └─────────────────────────────────────────────────────┼─────────────────────┘
                                                                               │
 ┌──────────────────────── restaurant ──────────────────────────────────────────┼─────────────────────┐
 │                                                                              ▼                     │
 │  UPS ─┬─ router / Wi-Fi ── STAFF network ─┬─ Raspberry Pi 5 (POS + PostgreSQL 16, NVMe SSD, RTC)   │
 │       │                                   ├─ food till ── USB 80 mm printer                        │
 │       ├─ Pi + switch                      ├─ bar till  ── USB 80 mm printer                        │
 │       └─ counter printer                  ├─ cafe till ── USB 80 mm printer                        │
 │                                           ├─ kitchen screen (tablet/TV: KDS + alarm)               │
 │                                           └─ manager phone/laptop                                  │
 │                            GUEST network ── guests' phones ──▶ Pi QR menu only (see §4.3)           │
 │  USB backup drive on the Pi (nightly + hourly in service) ──▶ encrypted off-site copy (nightly)     │
 └────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

**Principle:** everything needed to take an order, cook it and bill it lives
inside the restaurant. The internet is only for the owner's remote view, the
public website's menu, and off-site backups.

---

## 2. Hardware

### 2.1 Bill of materials

| # | Item | Qty | Why | Est. price (₹) |
|---|---|---|---|---|
| 1 | **Raspberry Pi 5, 8 GB** | 1 | The POS server | ≈ 7,800 (ThinkRobotics listing) |
| 2 | Official 27 W USB-C power supply | 1 | The Pi 5 needs 5 V / 5 A; weaker supplies throttle USB and the SSD | ≈ 1,000–1,500 (est., unverified) |
| 3 | M.2 NVMe adapter (HAT) + 256 GB NVMe SSD | 1 | Database on an SSD, not a microSD card (cards wear out and corrupt on power loss) | ≈ 3,500–5,000 (est., unverified) |
| 4 | Case with active cooler | 1 | Sustained load in a hot kitchen-side room | ≈ 800–1,500 (est.) |
| 5 | **RTC backup battery** for the Pi 5 (official, plugs into the J5 connector) | 1 | Keeps the clock through power cuts when there is no internet to sync from. Bill dates and the "today" for reports come from this clock | ≈ 300–600 (est.) |
| 6 | 32 GB microSD | 1 | Recovery boot / spare OS image | ≈ 500 (est.) |
| 7 | USB SSD or flash drive, 128 GB+ | 1 | Local backup copy, on a *different* device from the database | ≈ 1,500–2,500 (est.) |
| 8 | **Line-interactive UPS, 600–1000 VA, with USB** | 1 | Pi + router + switch + counter printer (§5) | ≈ 2,100–3,300 for 600 VA (Amazon.in / Pricee listings) |
| 9 | Router with **two Wi-Fi networks** (staff, guest), DHCP reservations; ideally VLAN / firewall rules (§4.3) | 1 | Network separation | depends on model; a 4G-capable router (§2.3) can be this device |
| 10 | 80 mm thermal receipt printer, auto-cutter, USB (+LAN), ESC/POS | 3 (food, bar, cafe) | One per billing counter | ≈ 4,000–7,500 each, generic (Flipkart/IndiaMART listings); branded Epson/TVS more (unverified) |
| 11 | Kitchen display: 10″+ tablet or a TV + small PC, wall mount, loud speaker | 1 | Kitchen tickets and the kitchen alarm (§2.2) | existing device, or ≈ 12,000+ (est.) |
| 12 | Spare Raspberry Pi 5 (cold standby, image pre-loaded) | 1 (recommended) | Replace a dead Pi in minutes, not days | ≈ 7,800 |

**One-time total (est.):** ≈ ₹21,000–30,000 without the spare Pi and printers
already owned; ≈ ₹45,000–55,000 with three new printers and a spare Pi.
**Monthly:** ≈ ₹150–350 (electricity ≈ ₹50–100 at ~10 W; off-site storage
plan if the free quota is exceeded; tunnel and Access are free).

### 2.2 Receipt printers (billing counters)

**How printing works in this POS** (verified in code; `pos/PRINTING.md`):
the till's **browser** renders an 80 mm receipt and calls `window.print()`;
the till's **operating system driver** sends it to the printer. The Pi never
talks to a printer. Consequences:

- The printer belongs to a **till device**, by USB, or by LAN if that till
  can see it. Hosting does not change printing.
- Choose till devices whose OS has a driver for the printer. **Windows
  laptops / mini-PCs are the safe choice** for printing counters. Android
  tablets need the printer vendor's Android print service, which must be
  tested before buying [verify on site].
- **Set the printer's paper to "80 mm receipt / roll"** in the driver, and in
  Chrome/Edge (version 131 or newer): margins None, headers off, scale 100.
- **Skip the print dialog** with Chrome/Edge kiosk printing
  (`--kiosk-printing`) and the thermal printer as the till's default
  printer. Community reports say this flag is mainly reliable on Windows and
  can affect print quality on some printers, so test it per printer
  [verify on site].
- **Not supported:** cash-drawer kick (needs an ESC/POS pulse the browser
  cannot send; open drawers manually or by key) and an automatic reprint
  queue (a bill saved while the printer is offline is reprinted from Bill
  history).

**Buying criteria:** 80 mm, auto-cutter, ESC/POS, USB (LAN optional),
a Windows driver (and a CUPS/ESC/POS driver if a Pi or Linux till will
print), local service support, paper widely available.

### 2.3 Kitchen printers

**Not implemented in this POS.** The kitchen receives orders on a **screen**
(the kitchen display) with an audible alarm; it never receives money
(verified). Recommendation: a wall-mounted tablet or TV in the kitchen,
plugged in permanently, sound on, screen-sleep off.

If the owner wants paper kitchen tickets, it is new work: printing a ticket
when reception accepts an order, from the kitchen device's browser, with the
same kitchen-never-sees-money rule. Estimate and approve it separately; it is
not required for launch.

### 2.4 Internet backup (optional for local-first)

With local-first, **billing does not need the internet**, so a 4G backup line
is optional. It is worth it if the owner wants remote access and the public
website menu to survive broadband outages. A 4G router with WAN fail-over
(e.g. TP-Link TL-MR100 ≈ ₹2,900; Archer MR200/MR400 ≈ ₹5,200–5,500 at Indian
retailers) plus a data SIM. Check SIM compatibility before buying (a seller
Q&A reports Jio 5G SIMs not working in some TP-Link routers).

---

## 3. Server setup (summary; commands in `DEPLOYMENT_GUIDE.md`)

1. Raspberry Pi OS 64-bit (Bookworm) on the NVMe SSD; boot from NVMe.
   Install the RTC battery; check `timedatectl` keeps the time across a
   power cut **with the internet unplugged** [verify on site].
2. PostgreSQL 16; role `pos_app`; migrations **001–004, 006–010** (005 is for
   Supabase only); record them in `schema_migrations` (guide §3).
3. Node 22 LTS (22.12+ runs the server); `npm ci` and `npm run build` on the
   Pi. First `npm ci` compiles native modules for arm64, and `sharp` is the
   most likely first failure: upload one dish photo to prove it
   [verify on site].
4. `/etc/nlpos/env` (mode 600): `NODE_ENV=production`, a fresh `JWT_SECRET`
   (48 random bytes), `DATABASE_URL` as `pos_app`, `DB_POOL_MAX=20`,
   `STATIC_DIR`, `ASSETS_DIR=/var/lib/pos/assets`, `RESTAURANT_TZ`. Website
   ordering stays **off**.
5. systemd service, restart on failure (guide §6.2). Firewall: SSH and the POS
   port only from the staff network (guide §6.3).
6. First admin created by the documented procedure; **no development
   account may exist** (`admin/admin123` and the rest); every password 8+
   characters.

---

## 4. Network

### 4.1 Addressing

| Device | Network | Address |
|---|---|---|
| Router | both | 192.168.10.1 (staff), 192.168.20.1 (guest) — example |
| Raspberry Pi | staff | **fixed: DHCP reservation**, e.g. 192.168.10.10; a local name such as `pos.local` |
| Tills, kitchen screen, printers (LAN) | staff | DHCP reservations, so a printer's address never changes |
| Guests' phones | guest | DHCP, client isolation on |

Each till must reach the Pi **directly** (not through NAT) so the Pi sees
each till's own address. The new sign-in protection keys the per-person
lock on the device's address; through NAT all tills would share one
address, which is still safe now (one person's mistakes no longer lock out
others), but the address ceiling (30 failures / 15 min) would then be shared
[verify on site: the Pi's log shows distinct till addresses].

### 4.2 Staff network

WPA2/WPA3 with a strong password known only to staff, changed when someone
leaves. Staff traffic to the Pi is plain HTTP on this network: the separation
from guests is what protects it (or add LAN TLS later, guide §11).

### 4.3 Guest network and QR ordering — choose one

QR ordering needs the guest's phone to reach the POS. Separating guests from
staff (which is required) is what makes this a decision:

| | **N1. Guests order through the internet** | **N2. Guests reach the Pi on the LAN (recommended if the router can do it)** |
|---|---|---|
| How | Guest Wi-Fi is internet-only. The QR code points at a public hostname on the Cloudflare Tunnel that forwards **only** `/menu/*`, `/api/qr/*` and the static files | Router firewall rule: guest network → Pi, **one port only**. On the Pi, Caddy listens on that port and forwards **only** the QR paths; staff routes are not reachable from the guest network |
| Internet outage | **QR ordering stops**; staff take orders at the table (billing unaffected) | **QR ordering keeps working** |
| Router needed | Any with a guest network | One with inter-network firewall rules (VLAN-capable / business router) |
| Risk | QR endpoints on the internet: anyone with a photographed code can place fake orders (they still need reception's acceptance before the kitchen sees them; finding S-3) | Guest network can reach one port of the Pi |

QR codes contain the address of the page that printed them, so **print them
from the address guests will use** (the public hostname for N1, the Pi's
guest-facing address for N2). The Caddy path list for N2 is a design to be
tested, not yet verified [verify on site].

### 4.4 Remote access for the owner

- **Never** forward staff routes through an open tunnel (guide §10).
- Use a **separate hostname** (e.g. `staff.<domain>`) on the Cloudflare Tunnel,
  protected by **Cloudflare Access**: an application policy listing the
  owner's and managers' email addresses; Access emails a one-time PIN
  (expires after 10 minutes) before any request reaches the POS. Free for
  teams under 50 users. The POS's own sign-in and lockout still apply behind
  it.
- Tailscale was considered: its free Personal plan is for non-commercial use,
  so it would need a paid plan here.

---

## 5. Power and UPS

**Loads (est.):** Pi 5 with NVMe ≈ 5–12 W; router ≈ 8–12 W; switch ≈ 5 W;
ONT/modem ≈ 6–10 W; an idle thermal printer ≈ 2–5 W (peaks of tens of watts
while printing). Total ≈ 30–40 W in normal operation.

**Requirement:**
- A **600–1000 VA line-interactive UPS** feeding the Pi, router, ONT, switch and
  the main counter's printer. At ≈ 35 W a small 600 VA unit should give
  roughly an hour [est., **measure on site**; vendor figures for a PC load are
  15–20 minutes].
- **USB connection to the Pi + Network UPS Tools (NUT)**: at low battery the
  Pi shuts PostgreSQL and itself down cleanly. PostgreSQL survives a hard power
  loss (write-ahead log), but a clean shutdown is the safer habit. Choose a
  UPS whose USB port works with NUT's `usbhid-ups` driver [verify on site].
- Tills on laptops/tablets run on their own batteries; a desktop till needs
  its own small UPS.
- Mini DC UPS units (≈ ₹1,000–2,500) can keep just the router/ONT up for
  hours, as an alternative for the network part.

**Test:** with the restaurant open-like (tills connected), switch off the
mains: billing and printing on the main counter continue; note the runtime;
let the battery reach the low threshold once to prove the clean shutdown.

---

## 6. Backups

### 6.1 What, where, how often

| Copy | What | When | Where | Kept |
|---|---|---|---|---|
| Nightly | `pg_dump -Fc` of `posdb` (verified with `pg_restore --list` before it is kept) + tar of uploaded dish photos | 03:30 | USB backup drive on the Pi | 30 days |
| In service | `pg_dump -Fc` only | hourly, 12:00–23:00 | USB backup drive | 2 days |
| Off-site | the nightly pair, **encrypted** (`rclone` with a `crypt` remote, to the owner's cloud drive) | after the nightly dump | owner's Google Drive (or similar) | 90 days |

- The recipe in `DEPLOYMENT_GUIDE.md` §9 is the verified starting point (it
  fails loudly instead of writing empty files). Add the hourly line and the
  `rclone copy` step; if the internet is down, the copy runs again the next
  night and catches up.
- The `rclone crypt` passwords are written down and kept **with the owner,
  off site**. Without them the off-site copies cannot be restored.
- **Alerting:** the script ends by recording success (e.g. a ping to a free
  "dead man's switch" monitoring service, or an email); the owner is told when
  a night is missed. A backup nobody checks has failed silently before (guide
  §9 note).
- The database is small (estimated ~1 GB after several years at ~150 bills a
  day), so these sizes are modest.

### 6.2 Restoration testing (monthly, 30 minutes)

1. On a laptop or the spare Pi with PostgreSQL 16: download last night's
   off-site copy and decrypt it with `rclone`.
2. `createdb restore_test`; create role `pos_app` if absent;
   `pg_restore -d restore_test --exit-on-error posdb-<stamp>.dump`.
3. Check: number of bills, last FOOD/ALC/CAFE bill numbers equal the till's
   last bill; the integrity queries (no gaps in bill numbers, totals add up)
   pass.
4. Start the POS against `restore_test` (or the spare Pi), sign in, open Bill
   history and the dashboard for the backup's date.
5. Write the date, the backup used and the result in a log the owner can see.
   A failed restore is treated as an incident: fix the backup that week.

### 6.3 If the Pi dies during service

1. Switch to **paper bills** (a pre-printed pad, numbered) — billing continues.
2. Move the NVMe SSD to the spare Pi (most failures are the board, not the
   disk) — or restore the latest dump onto the spare (§6.2 steps on the real
   machine). Target: back in service within an hour with a prepared spare.
3. Enter the paper bills as new bills afterwards (bills are never edited).

---

## 7. Internet outage behaviour

| Function | Broadband down (local-first) | Power cut (UPS) |
|---|---|---|
| Staff sign-in on the restaurant network | **Works** | Works while UPS lasts |
| Food / bar / cafe billing and table service | **Works** | Works on UPS-powered tills / battery devices |
| Kitchen screen and both alarms (reception, kitchen) | **Works** | Works if the kitchen device has power |
| Receipt printing | **Works** (local) | Only printers on UPS |
| Bill history, dashboard on the LAN | **Works** | Works |
| QR ordering by guests | **Works with N2; stops with N1** (§4.3) | As left |
| Owner's dashboard from home | Stops (resumes when the line is back, or via 4G backup) | Stops if the router is down |
| Public website's menu | Stops | Stops |
| Website ordering / Razorpay | Off anyway | Off |
| Off-site backup | Skipped; catches up the next night | Skipped |
| Clock | Kept by the RTC battery | Kept by the RTC battery |
| Card / UPI payments | **Not part of the POS**: the card terminal and the customer's UPI app need their own connectivity. If they fail, take cash and record it as Cash | |

---

## 8. Hardware and integration validation required before launch

The software is tested; the following **is not, and must pass on site**.
The POS is **not production-ready** until every item below has passed.

| # | Test | Pass when |
|---|---|---|
| H-1 | Install on the Pi 5 (arm64), from `DEPLOYMENT_GUIDE.md` | `/api/health` is up; a dish photo uploads (`sharp` works) |
| H-2 | Load on the Pi | 10+ tills billing at once for 10 minutes without errors; screens stay responsive (the 30-till test ran on a PC, not a Pi) |
| H-3 | Receipt printing, each counter | Short and 15-line bills print on one slip, cut once, nothing cut off; mixed table prints two slips; kiosk printing works (or the dialog is accepted) |
| H-4 | Printer offline | Bill still saved; reprint from Bill history works |
| H-5 | Kitchen screen | Alarm audible across the kitchen during service noise; accepted order appears within seconds; screen never sleeps |
| H-6 | Wi-Fi coverage | Every till, the kitchen and the far tables stay connected; the offline banner appears within about a minute when a till loses Wi-Fi |
| H-7 | UPS | Runtime measured with the real load; clean shutdown via NUT at low battery |
| H-8 | Clock | Power cut with the internet unplugged: the time is still right after restart |
| H-9 | Backup and restore | Nightly + hourly run; off-site copy arrives encrypted; a full restore (§6.2) succeeds |
| H-10 | Internet outage | Broadband unplugged during a test service: §7 holds |
| H-11 | QR ordering on the chosen network design (N1 or N2) | A guest phone orders; staff routes are **not** reachable from the guest network |
| H-12 | Remote access | Owner reaches `staff.<domain>` only after the Access PIN; the public hostname serves only the menu paths |
| H-13 | Sign-in protection on the real network | The Pi sees each till's own address; one person's six wrong passwords lock only that person |
| P-1 | **Payments** | Card terminal and UPI acceptance settled and reconciled against the POS's Card/UPI totals for a day. **Razorpay (website ordering) is not to be switched on until it is tested with live keys and re-audited** |
| P-2 | GSTIN | Printed on receipts once issued (rebuild with `VITE_RESTAURANT_GSTIN`) |

---

## 9. Rollout

| Phase | What | Gate |
|---|---|---|
| 0. Decide | Network design N1/N2; buy list (§2); 4G yes/no; approve the audit branch | Owner sign-off |
| 1. Build | Install (§3), network (§4), UPS (§5), backups (§6), tunnel + Access (§4.4) | H-1, H-7, H-8, H-9, H-12 |
| 2. Rehearse | Staff accounts, menu/bar/stock, QR codes; a mock service on a **separate rehearsal database** (bills cannot be deleted) | H-2 to H-6, H-10, H-11, H-13 |
| 3. Pilot | Real service, paper pads on standby, Swan Digital on call | First two services without incident |
| 4. Live | Switch to the production database; first monthly restore drill booked | P-1 done; owner sign-off |

**Rollback:** previous code tag + rebuild + restart. Migrations 006 and 007 have
rollbacks in `pos/aws/db/migrations/rollback/` (roll the code back first for
007). Data: restore last night's dump.

## Sources

Raspberry Pi 5 price: [thinkrobotics.com](https://thinkrobotics.com/products/raspberry-pi-5), [robu.in](https://robu.in/product/raspberry-pi-5-model-8gb/) ·
Pi 5 power: [cnx-software.com](https://www.cnx-software.com/2023/11/05/raspberry-pi-5-review-raspberry-pi-os-bookworm-benchmarks-power-consumption/), [bret.dk](https://bret.dk/how-to-power-the-raspberry-pi-5-a-complete-guide/) ·
Printers: [shopgobbler.com](https://shopgobbler.com/products/80mm-thermal-printer-with-auto-cutter-usb-lan), [flipkart (F2C)](https://www.flipkart.com/f2c-80mm-thermal-receipt-printer-3-inch-usb-lan-auto-cutter/p/itmee1130d486180), [indiamart](https://www.indiamart.com/proddetail/80-mm-usb-lan-thermal-receipt-printer-12194055248.html) ·
UPS: [amazon.in (Artis 600VA)](https://www.amazon.in/Artis-PS-600VA-600VA-Line-Interactive/dp/B018LYLAOG), [pricee.com](https://pricee.com/ups/ups-products-price-in-india), [producthunter.in](https://www.producthunter.in/electronics/best-mini-ups-for-wifi-router) ·
4G routers: [fgtechstore.com](https://fgtechstore.com/blog/best-4g-lte-router-india/), [flipkart (MR400)](https://www.flipkart.com/tp-link-archer-mr400-1200-mbps-4g-router/p/itmf3xhygnbrbrvh), [reliancedigital.in](https://www.reliancedigital.in/product/tp-link-archer-mr200-v5-ac750-wireless-dual-band-4g-lte-router-black-kuzsme) ·
Kiosk printing: [chromium-discuss](https://groups.google.com/a/chromium.org/g/chromium-discuss/c/u-EZS2lfJzY), [churchsuite](https://support.churchsuite.com/article/699-silent-browser-printing) ·
Cloudflare Access: [cloudflare.com/plans](https://www.cloudflare.com/plans/sase-zero-trust.md), [one-time PIN docs](https://developers.cloudflare.com/cloudflare-one/identity/one-time-pin/) ·
Tailscale: [tailscale.com/pricing](https://tailscale.com/pricing/) ·
rclone crypt: [docs (Debian copy)](https://sources.debian.org/src/rclone/1.60.1%2Bdfsg-4/docs/content/crypt.md)
