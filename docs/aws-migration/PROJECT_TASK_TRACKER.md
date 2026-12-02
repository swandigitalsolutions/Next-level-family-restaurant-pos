# Project task tracker

_Single source of truth, maintained by the Manager agent. Statuses: NOT STARTED · IN PROGRESS · BLOCKED · REVIEW REQUIRED · TESTING · COMPLETED. "Approved" means the Manager independently re-checked the evidence._

Agents: **MGR** Manager · **MIG** AWS Migration Engineer (branch `feat/aws-migration`) · **QA** QA Engineer (branch `qa/regression`) · **SEC** Cybersecurity Engineer (branch `sec/audit`).

| ID | Description | Owner | Pri | Depends | Status | % | Tests | Blockers | Approved |
|---|---|---|---|---|---|---|---|---|---|
| M-01 | Repository discovery, git baseline | MGR | P0 | — | COMPLETED | 100 | n/a | — | ✅ |
| M-02 | Architecture decisions (AWS_MIGRATION_PLAN.md) | MGR | P0 | M-01 | COMPLETED | 100 | n/a | — | ✅ |
| M-03 | PROJECT_DISCOVERY / CURRENT_ARCHITECTURE docs | MGR | P1 | M-01 | COMPLETED | 100 | n/a | — | |
| MIG-01 | Production Dockerfile (arm64+amd64), entrypoint, .dockerignore | MIG | P0 | M-02 | COMPLETED | 100 | see MIG report | — | ✅ merged ff3044c |
| MIG-02 | Cross-task realtime fan-out (Postgres LISTEN/NOTIFY) + tests | MIG | P0 | M-02 | COMPLETED | 100 | MGR re-run 28/28 | — | ✅ merged ff3044c |
| MIG-03 | CDK app: network, data, app, edge, monitoring, ci stacks + cdk-nag | MIG | P0 | M-02 | COMPLETED | 100 | MGR: infra 39/39, synth staging+prod OK | — | ✅ merged ff3044c |
| MIG-04 | Migration task: migrations, pos_app role, seeds, EFS asset seeding | MIG | P0 | MIG-01 | COMPLETED | 100 | see MIG report | — | ✅ merged ff3044c |
| MIG-05 | Dump/restore/verify tooling, tested between two local PG16 containers | MIG | P0 | MIG-04 | COMPLETED | 100 | see MIG report | — | ✅ merged ff3044c |
| MIG-06 | GitHub Actions CI/CD with OIDC | MIG | P1 | MIG-01,03 | COMPLETED | 100 | actionlint/shellcheck clean; never run on GitHub | No GitHub remote | ✅ (no remote) |
| MIG-07 | Local production-like run of the exact image + Postgres (compose) | MIG | P0 | MIG-01,04 | COMPLETED | 100 | see MIG report | — | ✅ merged ff3044c |
| MIG-08 | AWS docs: architecture, deployment guide, infrastructure, rollback, env template, ops guide, DB migration report, schema audit, API inventory, cost estimate | MIG | P1 | MIG-03 | COMPLETED | 100 | see MIG report | — | ✅ merged ff3044c |
| MIG-09 | `cdk deploy` to AWS, live verification | MIG | P0 | all | BLOCKED | 0 | | **No AWS credentials / CLI** | |
| QA-01 | Baseline: run every existing suite (backend, web, e2e) on untouched code | QA | P0 | M-01 | COMPLETED | 100 | main e91e46a: backend 333/334 (D-01 stale fixture), web 251/251, e2e 49/61 harness-only (D-02/03/05) | — | ✅ |
| QA-02 | FEATURE_INVENTORY.md + TESTING_STRATEGY.md from source | QA | P0 | M-01 | COMPLETED | 100 | n/a | — | ✅ merged cff05a7 |
| QA-03 | Gap tests: financial exactness, concurrency/duplicates, role matrix | QA | P1 | QA-02 | COMPLETED | 100 | qa/regression: backend 367/368 (1 load flake, 11/11 alone), web 266/266 | — | ✅ merged cff05a7 |
| QA-04 | Regression + e2e against the container image (post-integration) | QA | P0 | MIG-07, integration | COMPLETED | 100 | main cff05a7, prod image ×2 replicas: e2e 62/62, smoke 21/21, browser 360/1440 0 console errors | — | ✅ |
| QA-05 | QA_TEST_REPORT.md, PERFORMANCE_REPORT.md | QA | P1 | QA-04 | COMPLETED | 100 | n/a | — | ✅ QA_RELEASE_TEST_REPORT_2026-12-02.md (f3538c7) |
| SEC-01 | SECURITY_AUDIT_PLAN.md; tool scans (npm audit, semgrep, gitleaks-equivalent, trivy if available) | SEC | P0 | M-01 | COMPLETED | 100 | MGR re-run 54/54; SEC full suite 319/319 | — | ✅ merged 0e008c2/aa099c7 |
| SEC-02 | Manual review: authz/IDOR, money/discount/price manipulation, webhooks, sessions, uploads | SEC | P0 | SEC-01 | COMPLETED | 100 | MGR re-run 54/54; SEC full suite 319/319 | — | ✅ merged 0e008c2/aa099c7 |
| SEC-03 | Fix Critical/High findings with tests that fail before the fix | SEC | P0 | SEC-02 | COMPLETED | 100 | MGR re-run 54/54; SEC full suite 319/319 | — | ✅ merged 0e008c2/aa099c7 |
| SEC-04 | AWS infra review (IAM, SG, S3, RDS, WAF, secrets) of MIG's CDK | SEC | P0 | MIG-03 | REVIEW REQUIRED | 90 | H1 HTTPS-only origin, H2 decoded-path WAF/rate rules (sec/audit) | — |  |
| SEC-05 | Container image scan + SECURITY_AUDIT_REPORT.md | SEC | P1 | MIG-01 | REVIEW REQUIRED | 90 | H1 WS 4 KiB frame cap, M1 Debian updates + no runtime package managers, react-router advisories (sec/audit) | — |  |
| M-04 | Review + merge branches, resolve conflicts | MGR | P0 | agents | IN PROGRESS | 85 | qa/regression merged cff05a7; sec/audit pending | — |  |
| M-05 | Full regression on integrated main | MGR+QA | P0 | M-04 | NOT STARTED | 0 | | — | |
| M-06 | FEATURE_MIGRATION_REPORT, FINAL_PROJECT_REPORT, release decision | MGR | P0 | all | NOT STARTED | 0 | n/a | — | |
| FEAT-W | Waiter tablet ordering module (waiter role, tablet UI, billing approve/reject, KOT on accept, auto-bill, realtime) | DEV | P0 | M-04 | IN PROGRESS | 30 | plan + 98-case acceptance doc; migration 013 tested fresh + seeded | — |  |
| D-01..05 | Tester baseline harness defects (stale INR fixtures, e2e passwords/selectors/QR ticket, smoke counters) | DEV | P1 | QA-01 | COMPLETED | 100 | verified e2e 62/62 | — | ✅ merged cff05a7 |
| TST-01 | Exploratory browser pass of staff and guest flows at 360/768/1024/1440 px (separate tester session, read-only, reports to the Manager) | Tester | P1 | — | COMPLETED | 100 | | — | |

## Log
- 30 Nov: baseline commit; plan D1–D16 decided; worktrees `wt/mig`, `wt/qa`, `wt/sec` created; the MIG, QA and SEC agents launched in parallel; an external tester session assigned TST-01.
- 30 Nov ~15:40: all 3 agents stopped on the account usage limit; resumed at 16:06 after the reset.
- 30 Nov 16:06: **conflict resolved.** MIG (`ad0edf4`) and SEC (`3958c6b`) both changed the trusted-proxy handling. SEC's version is kept (owner of security code, superset behaviour); MIG reverts its own and configures `TRUST_PROXY=<VPC CIDR>`, `TRUST_PROXY_HOPS=2`, with the ALB locked to CloudFront.
- 30 Nov: TST-01 report 1/2 received; findings are routed below.

## Defects from the browser tester (TST-01)

| ID | Sev | Finding | Decision | Owner | Status |
|---|---|---|---|---|---|
| T-01 | Medium | Dish price 0 is accepted and sells at ₹0.00 | Prices must be > 0; complimentary items use a discount | SEC | COMPLETED (merged) |
| T-02 | Low | Price "123.456" silently rounded; "1e3" accepted | Plain decimal, ≤ 2 dp, sane max, 422 otherwise | SEC | COMPLETED (merged) |
| T-03 | Medium | Any `payment_method` string stored on immutable bills | Server allow-list, 422 | SEC | COMPLETED (merged) |
| T-04 | — | No split/mixed payment | The feature never existed, so not a regression. Backlog enhancement | — | BACKLOG |
| T-05 | Low–Med | Cash short of the total can still be saved | Disable save until received ≥ total (Cash) | QA | REVIEW REQUIRED (on qa/regression) |
| T-06 | **High** | Alcohol GST charged on the pre-discount value | GST on post-discount value (CGST Act s.15(3)(a)) for new bills; flag for the accountant | QA | REVIEW REQUIRED (on qa/regression) |
| T-07 | Low | README dev passwords shorter than the 8-char rule | Fixed in `e15e260` (README, load-test); e2e by QA | MGR/QA | COMPLETED (MGR part) |
| T-08 | Low | Table/category creation not audited | Audit create/update/delete | SEC | COMPLETED (merged) |
| T-09 | Low | Admin nav unusable at 360 px | Scroll affordance or "More" menu, ≥ 44 px targets | QA | REVIEW REQUIRED (on qa/regression) |
| T-10 | Nit | Password field accessible name includes the toggle | Move the toggle out of the label | QA | REVIEW REQUIRED (on qa/regression) |
| T-11 | Medium | The reception (billing) QR board doesn't update live after accept/kitchen status changes (broadcast on `kitchen` only) | Also broadcast the status update on `live_orders`/`website_orders`, without a ring | MIG | COMPLETED (merged) |
| T-12 | Medium | The guest cart total omits the 18% alcohol tax (₹730 shown, ₹775 stored) | Show the tax line; the total equals the server's, via a shared helper | QA | REVIEW REQUIRED (on qa/regression) |
| T-13 | — | Alcohol ordered by QR lands on the cook's kitchen ticket | Keep the existing behaviour; backlog: label as BAR or route to the bar; owner decision | — | BACKLOG |
| T-14 | Low | The kitchen role receives catalog prices via `queries.listCatalogItems` | 403, or strip money fields for kitchen; check the other queries | SEC | COMPLETED (merged) |
| T-15 | — | Table orders entered on the food till create no kitchen ticket | Existing design (the kitchen display is for QR/website orders); backlog; owner to confirm | — | BACKLOG |
| T-16 | Low | The dashboard shows junk payment methods from T-03 | Closed by the T-03 fix; no production data to clean | SEC | COMPLETED (via T-03) |

TST-01 passed areas (report 2/2): QR guest→reception ring→kitchen ring→status back to the guest; kitchen never shows money on screen; cafe till; manager void (audit, 409 on repeat, 403 for others); dashboard equals the DB exactly after voids; owner read-only (7 write calls → 403).

- 1 Dec 15:37: agents resumed after a second usage-limit stop. sec/audit merged after a MGR re-run (54/54).
- 1 Dec: QA's T-06 change reviewed by MGR: largest-remainder paise discount allocation, per-line half-up tax, the tester's example gives ₹78.46. Approved in principle; it merges with the QA branch.
- 1 Dec: feat/aws-migration merged (ff3044c) after a MGR re-run: infra 39/39, cdk synth staging+prod OK, realtime/kitchen/flags 28/28. sec/audit Lows + SEC-M5 merged (aa099c7). **Conflict resolved:** /api/health stays minimal (SEC); the fan-out status moved to the admin-only /api/realtime/stats; the fan-out test and both smoke scripts were updated.
- 1 Dec: migration 012 (revokes pos_app on schema_migrations) merged (5eed23a); the VPS + AWS verify checks expect 11 migrations + the privilege check (a79d72b).

## Log (2 Dec)
- Team re-formed: Manager, Developer, Tester, Security, each in its own session.
- Tester baseline on main e91e46a: no product defects; D-01..D-05 (test harness) routed to the Developer and fixed on qa/regression.
- qa/regression reviewed and merged (cff05a7); MGR re-check: backend tsc, web tsc clean, web 266/266. Tester re-ran on cff05a7: e2e 62/62, smoke 21/21, T-05/06/09/10/12 + QA-D3 verified (f3538c7).
- Security: SEC-04-H1 (plain-HTTP CloudFront→ALB without a domain), SEC-04-H2 (encoded paths skipped WAF/rate rules), SEC-05-H1 (100 MiB WS frames) fixed on sec/audit, MGR-reviewed; merge pending the final report.
- FEAT-W (waiter tablet ordering) started on feat/waiter-ordering. Decisions (real-POS practice): a waiter order is a qr_orders row with origin='waiter'; billing accept creates the KOT and appends lines to the table's running bill in one transaction; the waiter may cancel own order only while PENDING; rejection needs a reason, then edit and resubmit.
- Release rule: nothing is pushed until all work is done; then fast-forward GitHub main, authored as Swan Digital Solutions.
