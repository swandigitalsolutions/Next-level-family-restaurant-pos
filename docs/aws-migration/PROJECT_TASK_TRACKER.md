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
| T-01 | Exploratory browser pass of staff and guest flows at 360/768/1024/1440 px (separate tester session, read-only, reports to the Manager) | Tester | P1 | — | IN PROGRESS | 5 | | — | |

## Log
- 30 Nov: baseline commit; plan D1–D16 decided; worktrees `wt/mig`, `wt/qa`, `wt/sec` created; the MIG, QA and SEC agents launched in parallel; an external tester session assigned T-01.
