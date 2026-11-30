# Management summary — Next Level Family Restaurant POS audit

_Swan Digital Solutions · 21 November 2026 (revised the same day after the
management decisions) · Audit branch `audit/pos-stability-and-deployment` —
prepared for a local commit, **not yet committed, pushed or merged**._

## In one paragraph

The POS software is in good shape. We installed it from scratch, ran it the
way it will run in the restaurant, and put every role and every main workflow
through about 600 automated checks. The money is right: every bill adds up,
tax applies only to the bar, cancelled bills are excluded from sales, and
nobody — not even the application — can alter a saved bill. We fixed two
problems that would have cost the restaurant money, two smaller ones, and,
as approved by management, the sign-in lockout and QR-order privacy. **The
software is ready for an on-site pilot. It is not yet production-ready:** it
has never run on the restaurant's actual hardware (Raspberry Pi, receipt
printers, network, UPS), and card/UPI and online payments have not been
tested. Nothing has been deployed.

## Management decisions and what was done

| Decision | Done |
|---|---|
| 1. Sign-in protection that cannot lock out all staff | **Done.** Wrong passwords now lock only that person on that device; a separate account limit stops guessing from many places, and a per-address limit stops mass guessing. 13 automated tests |
| 2. QR guests see only their own orders | **Done.** Each guest's phone gets a secure, unguessable session; earlier customers' orders and names are no longer visible. 12 automated tests |
| 3. Keep unrelated, uncommitted local work out of this audit | **Kept** separate; none of it is on the audit branch |
| 4. Prepare the commit | **Ready** — diff reviewed, secret scan clean, database changes proven reversible, all tests re-run. **Awaiting final approval** |
| 5. No push / merge / PR / deployment | Respected |
| 6. Local-first deployment plan | **Written** — hardware, printers, network, backups, restore drills, UPS, outage behaviour ([DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md)) |

## What works

- Food, bar and cafe billing; table service with the bill split into food and
  bar; discounts; Cash/Card/UPI recorded.
- Guest QR ordering → reception alarm → kitchen screen → guest's phone shows
  progress — now private to each guest.
- Dashboard and bill history match the bills exactly; CSV export.
- Menu, prices, photos, stock, staff accounts, audit log; permissions per role;
  the kitchen never sees money.
- Phones and tablets; keyboard accessible.

## What was fixed

| | Problem | Business effect | Status |
|---|---|---|---|
| 1 | Cancelling a QR order did not tell the kitchen | Food cooked for cancelled orders | Fixed |
| 2 | A served order could be cancelled and then never billed, untraceably | Food served without payment | Fixed |
| 3 | Reception's board never showed cooking / ready / served | Progress invisible at a glance | Fixed |
| 4 | A quantity like 2.5 was silently billed as 2 | Wrong bills and stock | Fixed |
| 5 | Developer tests could not run on the stated software version | Hidden test results | Fixed |
| 6 | One person's 6 wrong passwords locked **every** staff member out of that device for 5 minutes | Tills blocked during service | **Fixed (decision 1)** |
| 7 | Anyone with a photo of a table's QR code could see that day's orders and names at that table | Customer privacy | **Fixed (decision 2)** |

All test suites pass on the final build (23 Nov): backend 281/281, screens
204/204, browser scenarios 61/61, workflow checks 64/64, live security checks
5/5.

**Performance update (23 Nov).** With two years of simulated history (3.66
million bills), bill search at 100 users went from 11.5 seconds with timeouts
to under 1 second, and the rest of the slow paths improved similarly. One test
run failed during what appears to be a laptop freeze; the repeat was clean and
no bills were lost or duplicated. These results are from a laptop, so a test on
the real cloud is still required. See
[cloud capacity §0](CLOUD_CAPACITY_AND_DEPLOYMENT.md).

## Not in the product (not defects)

Split payments · service charge · refunds (bills can be cancelled, not
refunded) · expenses · purchase records · customer database · takeaway order
type · monthly report screen (CSV covers any date range) · settings screen ·
multiple branches · kitchen ticket printing (the kitchen uses a screen) ·
cash-drawer opening · card-terminal or UPI integration (payments are recorded,
not processed).

## Remaining risks

| Risk | Needs |
|---|---|
| **Never run on the Raspberry Pi**, the network, the UPS | On-site install and tests H-1 to H-13 |
| **Never printed on the real receipt printers** | One test per counter (H-3, H-4) |
| **Payments untested**: card/UPI reconciliation; Razorpay (website ordering, switched off) never used live | P-1 before launch; website ordering stays off |
| Clock after a power cut with no internet | RTC battery on the Pi (H-8) |
| QR ordering during an internet outage depends on the network design chosen | Decide N1 / N2 (plan §4.3) |
| Fake QR orders if the QR pages are put on the internet (S-3) | Prefer network design N2 |
| The GitHub repository was public on 12 Nov | Make it private (not re-checked) |

## Recommended hosting (approved direction: local-first)

A **Raspberry Pi 5 inside the restaurant** on a UPS, with nightly and in-service
backups to a local drive, an **encrypted nightly copy off-site**, and the
owner's dashboard from home through **Cloudflare Access** (emailed one-time
PIN; never an open link). Billing, the kitchen and printing keep working when
the internet is down.

| | Monthly | One-time |
|---|---|---|
| Recommended set-up | **≈ ₹150–350** | ≈ ₹21,000–30,000 (Pi, SSD, RTC battery, UPS, backup drive, case); ≈ ₹45,000–55,000 with three new printers and a spare Pi |
| Optional 4G backup line | ≈ ₹300–600 data | ≈ ₹2,900–5,500 router |

Estimates from November 2026 retail listings; confirm before ordering.

## Readiness

- **Software:** ready for an on-site pilot.
- **Production:** **not yet.** Requires the hardware validation list
  (DEPLOYMENT_PLAN §8, H-1 to H-13) and payment testing (P-1) to pass.
- **Deployment:** none performed; nothing may be deployed without approval.

## Next steps

1. Approve the local commit of the audit branch (then code review before any
   merge; pushing/merging needs separate approval).
2. Decide the guest network design (N1 or N2) and the hardware list.
3. Buy hardware; install; run H-1 to H-13 and P-1; monthly restore drill booked.
4. Enter the bar list and stock; confirm prices; real staff accounts only.
5. Make the repository private.

Detailed reports: [architecture](PROJECT_ARCHITECTURE.md) ·
[functional audit](FUNCTIONAL_AUDIT.md) · [security](SECURITY_AUDIT.md) ·
[fixes](BUG_FIX_REPORT.md) · [test results](TEST_RESULTS.md) ·
[hosting comparison](DEPLOYMENT_COMPARISON.md) ·
[deployment plan](DEPLOYMENT_PLAN.md)
