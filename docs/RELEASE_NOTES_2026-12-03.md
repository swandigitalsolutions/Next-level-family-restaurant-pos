# Release notes — 3 Dec 2026

## What's in this release

**New: waiter tablet ordering.** Waiters sign in on a tablet (role `waiter`),
pick a table, order from the live menu and send it to the billing counter.
Billing accepts it (the KOT and the table's running bill are created together,
exactly once) or rejects it with a reason; the waiter can edit and resubmit.
Waiters may cancel their own order while it is still pending. The kitchen and
the waiter's tablet update live. Admin, owner and manager get a Waiter
activity view. Database migration **013** (additive, with a tested rollback).
Design and acceptance tests: `docs/features/`.

**Fixes from the QA pass**
- Bar GST is charged on the post-discount value, to the paisa (T-06).
- Cash short of the total can't be saved (T-05); guest cart shows alcohol tax (T-12).
- Admin navigation works at 360 px (T-09); password field labelling (T-10).
- A burst of QR orders is no longer refused (QA-D3).
- Opening, settling and releasing tables use one lock order at READ COMMITTED,
  so simultaneous tills no longer hit serialization retries (QA-C9).
- The reception alarm stops as soon as nothing is waiting.

**Security hardening**
- CloudFront → load balancer is HTTPS-only; prod refuses to deploy without a domain.
- Rate limits and WAF rules match the decoded URL path.
- WebSocket frames capped at 4 KiB; dependency advisories fixed; the container
  ships without npm/yarn and with current Debian security updates.
- Full reports: `docs/aws-migration/SECURITY_AUDIT_REPORT.md`,
  `docs/aws-migration/QA_RELEASE_TEST_REPORT_2026-12-02.md`.

## Before the first production deploy

- **SEC-04-M1 (Medium):** on GitHub, set the `prod` environment to require
  reviewers and allow deployments from `main` only. Never add `pull_request`
  triggers to the deploy workflow.
- Change every development password (see `pos/README-POS.md`).
- Apply migrations 001–013 (005 only on Supabase) and run the verify scripts.

## Known open items (backlog, not blocking)

- SEC-M2: the WebSocket token travels in the URL (redacted in logs).
- SEC-M3: internet-facing QR ordering on AWS is a product decision.
- SEC-M4: no limit or approval on discounts.
- SEC-04-L1…L7 and SEC-05-L1/L2: AWS and image hardening listed in the security report.
- Two rare lock-order clashes that the database retries automatically
  (table release vs order cancel; kitchen status vs cancel).
- Show a waiter's cancel reason under the board's Closed filter.
- T-04 split payments, T-13 bar routing, T-15 kitchen tickets for till table orders.
