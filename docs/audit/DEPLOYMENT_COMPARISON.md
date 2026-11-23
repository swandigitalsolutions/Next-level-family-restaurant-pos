# Deployment comparison — Next Level Family Restaurant POS

_21 Nov 2026, revised the same day after the management decisions. **Management
has chosen the local-first / hybrid route (option E)**; the detailed plan is
[DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md). Prices are **estimates** from November 2026 third-party pricing
summaries, not the providers' own pages, converted at **₹94 per US dollar**
(the rupee traded at about ₹93–94.5 in November). Indian GST (18%) is extra
where a provider charges it. Confirm on the provider's pricing page before
buying. Hardware prices are from Indian distributor listings and also vary._

## What the application needs (verified in the code)

These decide which platforms can run it at all:

1. **A process that stays up all evening.** Every till holds a WebSocket open
   to the server; that is how the reception and kitchen alarms ring.
2. **A writable disk** for dish photos uploaded from the menu editor.
3. **PostgreSQL 16** with a dedicated, non-superuser role (`pos_app`); the
   server refuses to run as superuser.
4. **Low latency to the database.** One bill makes several queries in one
   transaction; a database far away (e.g. Supabase in Tokyo, as currently
   created) makes every bill slow.
5. Printing happens **in each till's browser** to a printer attached to that
   till. It does not depend on where the server runs.

## Platforms that do not fit

| Platform | Why not |
|---|---|
| **Vercel** | Serverless functions cannot hold the tills' WebSockets open all evening, and there is no lasting disk for photos. Keep Vercel for the separate public **website** only. |
| Render / Railway **free** tiers | Sleep when idle (first till of the day waits) and have no lasting disk. |
| Shared "web hosting" | No long-running Node process. |
| Full AWS (Lambda + API Gateway + RDS, the unused CDK in `pos/aws/infra`) | Works in principle, but the self-hosted server replaced it; several managed services for one restaurant is the most expensive and complex choice. |

## Options that fit

| | **A. Raspberry Pi in the restaurant** (as designed) | **B. VPS + Supabase** (12 Nov plan) | **C. One VPS, database on the same machine** | **D. Render / Railway (paid)** | **E. Hybrid: Pi + cloud backups and remote access** |
|---|---|---|---|---|---|
| Front-end | Served by the Pi | Served by the VPS | Served by the VPS | Served by the web service | Served by the Pi |
| Server | Pi 5 (8 GB) | 2 GB VPS, Mumbai/Bangalore | 2 GB VPS, Mumbai/Bangalore | Paid web service | Pi 5 |
| Database | PostgreSQL on the Pi | Supabase (must be **Mumbai**) | PostgreSQL on the VPS | Managed Postgres add-on | PostgreSQL on the Pi |
| **Billing with the internet down** | **Keeps working** (LAN) | **Stops** | **Stops** | **Stops** | **Keeps working** |
| Owner sees dashboard from home | Via Cloudflare Tunnel **behind Cloudflare Access** (email PIN) | Yes | Yes | Yes | Via Cloudflare Tunnel **behind Cloudflare Access** |
| One-time cost (est.) | Pi 5 8 GB ≈ ₹7,800; NVMe SSD + adapter, case, power ≈ ₹5,000–7,000 (unverified); small UPS ≈ ₹3,000–5,000 (unverified) | None | None | None | Same as A |
| **Monthly cost (est.)** | **≈ ₹0–200** (electricity; tunnel free) | **≈ ₹1,100–3,800**: VPS ₹600–1,400 (Hostinger KVM 1 ₹599 promo / ₹999 renewal + GST; DigitalOcean 2 GB $12 ≈ ₹1,130; Lightsail 2 GB $12 ≈ ₹1,130) + Supabase Free ₹0 or Pro $25 ≈ ₹2,350 | **≈ ₹600–1,400** (VPS only; + ≈ ₹225 for DigitalOcean weekly backups) | **≈ ₹1,250–1,900** (Render: $7 service + $6 Postgres + disk at $0.25/GB) — region outside India likely; verify | **≈ ₹150–350** (A + off-site backup storage, e.g. a cloud drive) |
| Backup internet line (4G router/dongle) | Not needed for billing | **Needed** (≈ ₹300–600/month data, unverified) | **Needed** | **Needed** | Not needed for billing |
| Free tier | n/a | Supabase Free: 500 MB, **no backups**, pauses after 7 idle days | No | No (free tiers sleep) | n/a |
| Deployment complexity | Medium (hardware, Linux, tunnel); guide exists | Medium; plan exists, partly verified | Low–medium; guide steps apply unchanged | Low for the app; disk + region need care | Medium |
| Scalability | One restaurant, comfortably (30-till load test on a PC; never on a Pi) | Resize VPS; Supabase tiers | Resize VPS | Resize service | One restaurant |
| Security | Staff traffic plain HTTP on LAN (separate Wi-Fi needed); tunnel gives HTTPS outside | HTTPS (Caddy); TLS to DB; 005 lockdown; **sign-in page public** | HTTPS (Caddy); DB not exposed; **sign-in page public** | Provider HTTPS | As A |
| Backups | Nightly `pg_dump` script exists; **must be copied off the Pi** | Supabase Pro: daily, 7 days; Free: none | Nightly dump + VPS snapshots | Provider DB backups (check plan) | Nightly dump pushed off-site automatically |
| Monitoring | `/api/health`; add an external uptime check via tunnel | `/api/health` + uptime check; Supabase dashboard | `/api/health` + uptime check | Provider metrics | As A |
| SSL / custom domain | Cloudflare Tunnel + Access (free under 50 users) | Caddy, automatic | Caddy, automatic | Provider, automatic | Cloudflare Tunnel + Access (free under 50 users) |
| Maintenance | OS updates, SD/SSD health, UPS | OS updates; two providers | OS updates; one provider | Least | As A |
| Cold start / downtime risks | Power cuts (UPS), hardware failure (spare SD/SSD image) | Internet outage at the restaurant; provider incidents | Internet outage at the restaurant | Internet outage; restarts on deploy | Power cuts, hardware failure |
| **Verified?** | Never run on a Pi (risk R-1) | Supabase + VPS not yet tested end to end | Same software as A, on Ubuntu | Not tested | Never run on a Pi |

## Restaurant-specific requirements

| Requirement | A / E (on-site) | B / C / D (cloud) |
|---|---|---|
| Stable during service hours | Yes, if UPS + spare image | Yes, if the internet is up |
| Fast billing | Fastest (same LAN) | Good in Mumbai/Bangalore; slow if the DB is far away |
| Many tills at once | Yes | Yes |
| Receipt printer | Works the same in every option: printed from the till's browser to its own printer. **Never yet tested on the real printer** | Same |
| Kitchen printer | Not used: the kitchen has a screen (KDS) | Same |
| Local network | Tills must reach the Pi; staff Wi-Fi separate from guests | Tills need internet |
| Internet outage | **Billing continues**; QR ordering continues only if guests reach the Pi on the LAN (network design N2 in the plan); remote access and the website stop | **Billing stops** unless a backup line takes over |
| Backup & recovery | Restore script exists (`pos/scripts/restore_db.ps1`, guide §9); off-site copy required | Provider backups + own dump |
| Payment integration | Card/UPI are recorded, not integrated with a terminal. Razorpay is for website orders only and is switched off | Same |
| Future branches | One Pi per branch; no cross-branch reports | One server per branch, or new multi-branch work (not supported by the schema today) |

## Recommendation

**Option E — the Pi in the restaurant, with automatic off-site backups and a
Cloudflare Tunnel for the owner.** Reasons:

1. **Billing must not stop when the broadband does.** Only the on-site options
   keep the tills working through an outage, and the software was designed for
   exactly that.
2. **Cheapest to run**: roughly ₹150–350 a month after about ₹16,000–20,000 of
   hardware, against ₹1,100–3,800 a month for the cloud options plus a backup
   internet line.
3. The off-site backup and the tunnel cover the cloud's two real advantages:
   the owner sees the dashboard from home (through Cloudflare Access, never an
   open tunnel to staff routes), and a dead Pi does not lose the records.

**If management does not want hardware on site**, choose **C (one VPS in
Mumbai/Bangalore with PostgreSQL on the same machine)** over B: same software,
one provider instead of two, no database round trips across the internet, and
about half the monthly cost. Choose **B** only if Supabase's managed daily
backups are worth about ₹2,350 a month to the owner. Either cloud option
**requires a 4G backup line**, and S-3 (fake QR orders from outside) settled
first, because the sign-in page and QR endpoints become public. S-1 (lockout)
and S-2 (QR privacy) were fixed on 21 Nov 2026.

**Do not deploy until** the conditions in [DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md)
are met.

## Sources

- DigitalOcean: [vpsproof.com](https://vpsproof.com/blog/digitalocean-pricing), [zapro.ai](https://zapro.ai/vendor/digitalocean-pricing/), [webfin.org](https://webfin.org/digitalocean-pricing/)
- AWS Lightsail: [dev.to/veloxadev](https://dev.to/veloxadev/aws-lightsail-pricing-in-2026-what-each-bundle-gets-you-and-the-catches-576o), [cloudburn.io](https://cloudburn.io/blog/amazon-lightsail-pricing)
- Hostinger India: [hostinger.com/in/vps-hosting](https://www.hostinger.com/in/vps-hosting), [mohitkoli.in](https://mohitkoli.in/blog/hostinger-kvm-vps-plans-india-2026), [zoutons.com](https://zoutons.com/news/hostinger-india-vps-hosting-deals-june-2026-plans-from-599mo)
- Supabase: [fastero.com](https://fastero.com/blog/supabase-pricing), [superapp.dev](https://superapp.dev/blog/supabase-pricing), [uibakery.io](https://uibakery.io/blog/supabase-pricing)
- Render / Railway: [temps.sh](https://temps.sh/blog/render-pricing-2026), [actualdatabase.com](https://actualdatabase.com/render-disk-and-bandwidth-cost/), [costbench.com](https://costbench.com/software/developer-tools/railway/), [budgetforge.dev](https://www.budgetforge.dev/tools/railway-pricing-2026)
- Cloudflare Access free tier: [cloudflare.com/plans](https://www.cloudflare.com/plans/sase-zero-trust.md)
- Raspberry Pi 5 India: [thinkrobotics.com](https://thinkrobotics.com/products/raspberry-pi-5), [robu.in](https://robu.in/product/raspberry-pi-5-model-8gb/)
- USD/INR: [hdfcsky.com, 18 Nov 2026](https://hdfcsky.com/news/rupee-rises-24-paise-to-93-27-against-us-dollar-in-early-trade-november-18-2026)

---

## Update, 23 Nov 2026

Cloud sizing and remaining blockers after the performance fixes are in
[cloud capacity §0](CLOUD_CAPACITY_AND_DEPLOYMENT.md). Prices were not rechecked.
