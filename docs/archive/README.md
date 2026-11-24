# Archived documents

Kept for history. **None of these describe the current system or how to
install it.** They were written for earlier versions (Flask, Firebase, an AWS
Lambda design, a Supabase plan) or are dated snapshots whose verdicts have
been superseded. For anything current, start at the repository
[README](../../README.md).

| Document | What it was | Superseded by |
|---|---|---|
| [QA_PRODUCTION_AUDIT.md](QA_PRODUCTION_AUDIT.md) | QA and production audit, Sep–Nov 2026, with a "ready with conditions" verdict | `docs/audit/` (November 2026 audit). The system is **not** production-ready yet |
| [SUPABASE_VPS_DEPLOYMENT_PLAN.md](SUPABASE_VPS_DEPLOYMENT_PLAN.md) | Plan for Supabase plus a VPS, 12 Nov 2026 | `docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md` (cloud) and `docs/audit/DEPLOYMENT_PLAN.md` (on-site) |
| [PRD_THREE_TRACKS.md](PRD_THREE_TRACKS.md) | Product and handoff document when Flask, Firebase and AWS versions existed side by side | `README.md`, `pos/README-POS.md`, `docs/audit/PROJECT_ARCHITECTURE.md` |
| [HARDENING_SEPT_2026.md](HARDENING_SEPT_2026.md) | Hardening pass across the Flask, Firebase and AWS versions | `docs/audit/SECURITY_AUDIT.md` |
| [RUN_ON_PI.md](RUN_ON_PI.md) | Early Raspberry Pi notes, already marked superseded | `DEPLOYMENT_GUIDE.md` |
| [AWS_LAMBDA_DEPLOY.md](AWS_LAMBDA_DEPLOY.md) | Deploying the AWS Lambda/CDK design (never deployed; the CDK code was removed) | `DEPLOYMENT_GUIDE.md` |
| [AWS_MIGRATION_STATUS.md](AWS_MIGRATION_STATUS.md) | Status of the Firebase-to-AWS migration | Git history |

Removed from the code in the same change (still in Git history): the AWS CDK
stacks (`pos/aws/infra`), the Lambda WebSocket handlers, the old static pages
(`pos/aws/hosting/js`, `pos/aws/hosting/pages`), the Firestore import and AWS
secrets scripts, and the Python image-QA tools (`pos/qa`). The photo credits
from `pos/qa` moved to `pos/aws/hosting/assets/menu/replacement-photo-credits.json`.
