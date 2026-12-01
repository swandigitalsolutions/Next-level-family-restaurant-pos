# Security audit plan: Next Level Family Restaurant POS (AWS migration)

_Owner: Agent 4 (Cybersecurity Engineer). Branch `sec/audit`. Started 30 Nov 2026._
_Results are in [SECURITY_AUDIT_REPORT.md](SECURITY_AUDIT_REPORT.md)._

## 1. Scope

| In scope | Out of scope (this pass) |
|---|---|
| `pos/aws/backend/src/**` (Fastify server, handlers, libs) | The CDK infrastructure (SEC-04, assigned separately) |
| `pos/web/src/**` (React staff app and guest QR menu) | The container image scan (assigned separately) |
| `pos/aws/db/migrations/**` (privileges, append-only rules) | Any external target: production, Razorpay, AWS, Cloudflare |
| `deploy/**` scripts, for secrets and DB-role handling | Load and availability testing beyond what a finding needs |
| Git history and working tree, for secrets | |
| The request chain planned for AWS: CloudFront → ALB → container | |

The prior audit (`docs/audit/SECURITY_AUDIT.md`, 21–23 Nov 2026) is treated as a
list of claims to verify, not as evidence.

## 2. Method

1. **Automated scans** (SEC-01): dependencies, SAST, secrets. Every result is
   triaged as a true positive or a false positive, with the reason.
2. **Manual review** (SEC-02): the POS-specific checklist in section 4, reading
   every route in `src/server/index.ts` through to the SQL it runs.
3. **Reproduce before reporting**: a suspected issue is a finding only once it
   is reproduced in a test or against a locally running server. Anything not
   reproduced is reported as "not verified".
4. **Fix** (SEC-03): every Critical and High, and cheap Mediums. Each fix has a
   test that fails before the fix and passes after it. The affected backend
   tests, `tsc` and `eslint` run after each fix.
5. **Report** (SEC-05).

## 3. Tooling and exact commands

All scans run locally. Nothing is sent to a third party except the public
rule-pack downloads for semgrep.

| Tool | Command | Notes |
|---|---|---|
| npm audit | `npm audit --omit=dev --json` and `npm audit --json` in `pos/aws/backend`, `pos/aws/db`, `pos/web` | Production and development dependencies reported separately |
| semgrep 1.x | `docker run --rm -v <export>:/src:ro semgrep/semgrep semgrep scan --config <pack> --metrics=off /src` for `p/default`, `p/javascript`, `p/typescript`, `p/nodejsscan`, `p/secrets`, `p/react`, `p/sql-injection`, `p/jwt`, `p/xss`, `p/dockerfile`, `p/bash` | The native `semgrep.exe` is blocked by Windows Application Control, so the official image is used. `--config auto` refuses to run with metrics off; the explicit packs replace it (decision: do not send project metadata to the registry). `<export>` is `git archive HEAD` of this branch, because the worktree's `.git` pointer file breaks semgrep's git handling inside the container |
| gitleaks 8.30 | `docker run --rm -v <main repo>:/repo:ro zricethezav/gitleaks git /repo --redact` and `... dir /src --redact` on the worktree | History scan of every commit, plus the working tree |
| repo history scanner | `node pos/tools/security/history-scan.cjs . HEAD` | The project's own scanner, as a second opinion |
| PostgreSQL 16 | container `sec-pg` on `127.0.0.1:55434` | Migrations applied as the superuser, the app connects as `pos_app`, exactly as in production |
| Backend tests | `TEST_DATABASE_URL=<pos_app> TEST_ADMIN_DATABASE_URL=<superuser> npm test` | The whole suite runs as `pos_app`, so the append-only GRANTs are in force |

## 4. Manual review checklist (POS-specific, mandatory)

| # | Area | What is checked | How |
|---|---|---|---|
| 1 | Cashier → admin endpoints | Every callable action asserts a role inside the handler; unknown modules and prototype names are 404 | Read all 9 callable modules; role-matrix tests |
| 2 | Role-matrix bypasses | Owner is view-only, kitchen never sees money, cafe till sees only CAFE bills | Per-action role list vs `lib/config.ts` |
| 3 | IDOR | QR guest sessions vs orders, website orders by ref, bills by id, table sessions | Read queries; QR privacy tests |
| 4 | Discounts | Limits, who may apply them, server-side validation | `lib/money.ts`, billing handler, web Billing screen |
| 5 | Price, tax, quantity tampering | Negative, NaN, Infinity, huge, fractional values; client price ignored | `lib/catalogPrices.ts`, `lib/pricing.ts`, QR route |
| 6 | Void / cancel / refund | Who may void; voids are append-only facts | `billing.voidBill`, QR and website cancel |
| 7 | Deleting or modifying transactions | `pos_app` cannot UPDATE/DELETE/TRUNCATE bills, voids, payments, audit log; cannot ALTER, GRANT, disable triggers | Live SQL as `pos_app` against `sec-pg` |
| 8 | Double billing | Retry key (`client_ref`) unique index, settle locking, QR retry key | Code; existing retry tests |
| 9 | Razorpay webhook | HMAC over raw bytes, constant-time compare, replay and duplicate markers, amount, currency, order binding | `paymentWebhook.ts`, `razorpay.ts`, raw-body parser in `server/index.ts` |
| 10 | Website API key | Storage, comparison, minimum length, what a key unlocks | `websiteApi.ts`, `websiteMenu.ts`, `configProblems` |
| 11 | JWT | Algorithm pinning, expiry, secret length, revocation on sign-out, reset and deactivation | `server/jwt.ts`, `server/auth.ts` |
| 12 | Password hashing | Werkzeug parameters, legacy hashes, upgrade path, cost of unknown users | `lib/werkzeugHash.ts` |
| 13 | Login rate limiting | Lockout counters, enumeration, race, which address is used | `lib/loginGuard.ts`, `server/security.ts` |
| 14 | Uploads | Signature sniffing, size, path traversal in the name, decompression bombs, SVG | `catalogAdmin.uploadItemImage`, `server/thumbnails.ts` |
| 15 | Static files | Traversal through `/assets/*`, the SPA fallback, encoded dots | Live requests |
| 16 | CSP and headers | Every HTML response, HSTS, cache control on `/api` | `server/security.ts`; live headers |
| 17 | CORS | No `Access-Control-*` headers; preflight behaviour | Live requests |
| 18 | Error leakage | No SQL or stack in 4xx/5xx bodies | `installErrorHandler`, handler catch blocks |
| 19 | WebSocket | Handshake auth, sign-out sweep, per-role channels, token in logs | `/ws` route, `wsHub.ts` (review only, owned by the Migration agent) |
| 20 | `TRUST_PROXY` behind CloudFront + ALB | Which hop becomes `req.ip`; X-Forwarded-For spoofing against the rate limits and the login guard | `trustProxySetting`, Fastify `trustProxy` semantics, tests that simulate the AWS chain |
| 21 | Logs | Injection, tokens and PII in logs | `logSafeRequest`, `console.*` calls |
| 22 | SQL | Any query built by string concatenation with input | grep for template literals in `query(` |
| 23 | Dormant AWS code | Is any Cognito / Secrets Manager / API Gateway path reachable from the server, and is it dangerous | Imports and route table of `server/index.ts` |

## 5. Severity scale

| Severity | Meaning here |
|---|---|
| Critical | Money or bills can be changed, or staff access gained, by someone outside, with no special position |
| High | The same by an insider without the right role, or a planned deployment that would let an outsider deny service to the tills or bypass a control |
| Medium | Needs an unusual position (a leaked key, a misconfiguration the docs do not prevent) or has limited impact |
| Low | Defence in depth, hygiene, or a documented, accepted trade-off |

## 6. Rules of engagement

- Local only: `sec-pg` (port 55434) and, when needed, a server on port 18434.
  No other container or port is touched. Both are removed at the end.
- No real secret is printed. Test secrets are random and kept in the
  scratchpad, outside the repository.
- Files changed only within this agent's ownership (see the task brief).
  `src/server/wsHub.ts` and `src/lib/broadcastClient.ts` are reported on, not
  edited.
