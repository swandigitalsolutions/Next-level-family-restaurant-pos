# Project task tracker

_Single source of truth, maintained by the Manager agent. Statuses: NOT STARTED · IN PROGRESS · BLOCKED · REVIEW REQUIRED · TESTING · COMPLETED. "Approved" means the Manager independently re-checked the evidence._

Agents: **MGR** Manager · **MIG** AWS Migration Engineer (branch `feat/aws-migration`) · **QA** QA Engineer (branch `qa/regression`) · **SEC** Cybersecurity Engineer (branch `sec/audit`).

| ID | Description | Owner | Pri | Depends | Status | % | Tests | Blockers | Approved |
|---|---|---|---|---|---|---|---|---|---|
| M-01 | Repository discovery, git baseline | MGR | P0 | — | COMPLETED | 100 | n/a | — | ✅ |
| M-02 | Architecture decisions (AWS_MIGRATION_PLAN.md) | MGR | P0 | M-01 | COMPLETED | 100 | n/a | — | ✅ |
| M-03 | PROJECT_DISCOVERY / CURRENT_ARCHITECTURE docs | MGR | P1 | M-01 | COMPLETED | 100 | n/a | — | |
| MIG-01 | Production Dockerfile (arm64+amd64), entrypoint, .dockerignore | MIG | P0 | M-02 | IN PROGRESS | 5 | | — | |
| MIG-02 | Cross-task realtime fan-out (Postgres LISTEN/NOTIFY) + tests | MIG | P0 | M-02 | IN PROGRESS | 5 | | — | |
| MIG-03 | CDK app: network, data, app, edge, monitoring, ci stacks + cdk-nag | MIG | P0 | M-02 | IN PROGRESS | 5 | | — | |
| MIG-04 | Migration task: migrations, pos_app role, seeds, EFS asset seeding | MIG | P0 | MIG-01 | IN PROGRESS | 5 | | — | |
| MIG-05 | Dump/restore/verify tooling, tested between two local PG16 containers | MIG | P0 | MIG-04 | IN PROGRESS | 5 | | — | |
| MIG-06 | GitHub Actions CI/CD with OIDC | MIG | P1 | MIG-01,03 | IN PROGRESS | 5 | | No GitHub remote | |
| MIG-07 | Local production-like run of the exact image + Postgres (compose) | MIG | P0 | MIG-01,04 | IN PROGRESS | 5 | | — | |
| MIG-08 | AWS docs: architecture, deployment guide, infrastructure, rollback, env template, ops guide, DB migration report, schema audit, API inventory, cost estimate | MIG | P1 | MIG-03 | IN PROGRESS | 5 | n/a | — | |
| MIG-09 | `cdk deploy` to AWS, live verification | MIG | P0 | all | BLOCKED | 0 | | **No AWS credentials / CLI** | |
| QA-01 | Baseline: run every existing suite (backend, web, e2e) on untouched code | QA | P0 | M-01 | IN PROGRESS | 5 | | — | |
| QA-02 | FEATURE_INVENTORY.md + TESTING_STRATEGY.md from source | QA | P0 | M-01 | IN PROGRESS | 5 | n/a | — | |
| QA-03 | Gap tests: financial exactness, concurrency/duplicates, role matrix | QA | P1 | QA-02 | IN PROGRESS | 5 | | — | |
| QA-04 | Regression + e2e against the container image (post-integration) | QA | P0 | MIG-07, integration | NOT STARTED | 0 | | — | |
| QA-05 | QA_TEST_REPORT.md, PERFORMANCE_REPORT.md | QA | P1 | QA-04 | NOT STARTED | 0 | n/a | — | |
| SEC-01 | SECURITY_AUDIT_PLAN.md; tool scans (npm audit, semgrep, gitleaks-equivalent, trivy if available) | SEC | P0 | M-01 | IN PROGRESS | 5 | | — | |
| SEC-02 | Manual review: authz/IDOR, money/discount/price manipulation, webhooks, sessions, uploads | SEC | P0 | SEC-01 | IN PROGRESS | 5 | | — | |
| SEC-03 | Fix Critical/High findings with tests that fail before the fix | SEC | P0 | SEC-02 | IN PROGRESS | 5 | | — | |
| SEC-04 | AWS infra review (IAM, SG, S3, RDS, WAF, secrets) of MIG's CDK | SEC | P0 | MIG-03 | NOT STARTED | 0 | | — | |
| SEC-05 | Container image scan + SECURITY_AUDIT_REPORT.md | SEC | P1 | MIG-01 | NOT STARTED | 0 | n/a | — | |
| M-04 | Review + merge branches, resolve conflicts | MGR | P0 | agents | NOT STARTED | 0 | | — | |
| M-05 | Full regression on integrated main | MGR+QA | P0 | M-04 | NOT STARTED | 0 | | — | |
| M-06 | FEATURE_MIGRATION_REPORT, FINAL_PROJECT_REPORT, release decision | MGR | P0 | all | NOT STARTED | 0 | n/a | — | |
| TST-01 | Exploratory browser pass of staff and guest flows at 360/768/1024/1440 px (separate tester session, read-only, reports to the Manager) | Tester | P1 | — | COMPLETED | 100 | | — | |

## Log
- 30 Nov: baseline commit; plan D1–D16 decided; worktrees `wt/mig`, `wt/qa`, `wt/sec` created; the MIG, QA and SEC agents launched in parallel; an external tester session assigned TST-01.
- 30 Nov ~15:40: all 3 agents stopped on the account usage limit; resumed at 16:06 after the reset.
- 30 Nov 16:06: **conflict resolved.** MIG (`ad0edf4`) and SEC (`3958c6b`) both changed the trusted-proxy handling. SEC's version is kept (owner of security code, superset behaviour); MIG reverts its own and configures `TRUST_PROXY=<VPC CIDR>`, `TRUST_PROXY_HOPS=2`, with the ALB locked to CloudFront.
- 30 Nov: TST-01 report 1/2 received; findings are routed below.

## Defects from the browser tester (TST-01)

| ID | Sev | Finding | Decision | Owner | Status |
|---|---|---|---|---|---|
| T-01 | Medium | Dish price 0 is accepted and sells at ₹0.00 | Prices must be > 0; complimentary items use a discount | SEC | IN PROGRESS |
| T-02 | Low | Price "123.456" silently rounded; "1e3" accepted | Plain decimal, ≤ 2 dp, sane max, 422 otherwise | SEC | IN PROGRESS |
| T-03 | Medium | Any `payment_method` string stored on immutable bills | Server allow-list, 422 | SEC | IN PROGRESS |
| T-04 | — | No split/mixed payment | The feature never existed, so not a regression. Backlog enhancement | — | BACKLOG |
| T-05 | Low–Med | Cash short of the total can still be saved | Disable save until received ≥ total (Cash) | QA | IN PROGRESS |
| T-06 | **High** | Alcohol GST charged on the pre-discount value | GST on post-discount value (CGST Act s.15(3)(a)) for new bills; flag for the accountant | QA | IN PROGRESS |
| T-07 | Low | README dev passwords shorter than the 8-char rule | Fixed in `e15e260` (README, load-test); e2e by QA | MGR/QA | COMPLETED (MGR part) |
| T-08 | Low | Table/category creation not audited | Audit create/update/delete | SEC | IN PROGRESS |
| T-09 | Low | Admin nav unusable at 360 px | Scroll affordance or "More" menu, ≥ 44 px targets | QA | IN PROGRESS |
| T-10 | Nit | Password field accessible name includes the toggle | Move the toggle out of the label | QA | IN PROGRESS |
| T-11 | Medium | The reception (billing) QR board doesn't update live after accept/kitchen status changes (broadcast on `kitchen` only) | Also broadcast the status update on `live_orders`/`website_orders`, without a ring | MIG | IN PROGRESS |
| T-12 | Medium | The guest cart total omits the 18% alcohol tax (₹730 shown, ₹775 stored) | Show the tax line; the total equals the server's, via a shared helper | QA | IN PROGRESS |
| T-13 | — | Alcohol ordered by QR lands on the cook's kitchen ticket | Keep the existing behaviour; backlog: label as BAR or route to the bar; owner decision | — | BACKLOG |
| T-14 | Low | The kitchen role receives catalog prices via `queries.listCatalogItems` | 403, or strip money fields for kitchen; check the other queries | SEC | IN PROGRESS |
| T-15 | — | Table orders entered on the food till create no kitchen ticket | Existing design (the kitchen display is for QR/website orders); backlog; owner to confirm | — | BACKLOG |
| T-16 | Low | The dashboard shows junk payment methods from T-03 | Closed by the T-03 fix; no production data to clean | SEC | COMPLETED (via T-03) |

TST-01 passed areas (report 2/2): QR guest→reception ring→kitchen ring→status back to the guest; kitchen never shows money on screen; cafe till; manager void (audit, 409 on repeat, 403 for others); dashboard equals the DB exactly after voids; owner read-only (7 write calls → 403).
