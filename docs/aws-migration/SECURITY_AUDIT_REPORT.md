# Security audit report: Next Level Family Restaurant POS (AWS migration)

_Security engineer, branch `sec/audit`, 30 Nov 2026. Plan and
method: [SECURITY_AUDIT_PLAN.md](SECURITY_AUDIT_PLAN.md). All testing was
local: PostgreSQL 16 in container `sec-pg`, the server on `127.0.0.1:18434`,
the app connected as `pos_app`. No external system was touched._

## 1. Summary

| Severity | Found | Fixed on this branch | Open (with owner) |
|---|---|---|---|
| Critical | 0 | – | – |
| High | 4 | 4 (SEC-H1; 2 Dec: SEC-04-H1, SEC-04-H2, SEC-05-H1) | 0 |
| Medium | 9 | 5 (T-03, T-01, SEC-M1, SEC-M5; 2 Dec: SEC-05-M1) | 4 (SEC-M2 scheduled after the realtime merge; SEC-M3 infra rules in place, product part open; SEC-M4 business backlog; SEC-04-M1 GitHub environment protection) |
| Low | 32 | 9 (T-02, T-08, T-14, SEC-L1, SEC-L2, SEC-L4, SEC-L10, SEC-L11, SEC-L13) | 23 (accepted or recommended: section 2 table incl. SEC-L14, SEC-04-L1…L7, SEC-05-L1, L2; 3 Dec: FEAT-W-L1…L6, with the Developer) |

**3 Dec (FEAT-W):** the waiter tablet ordering branch was reviewed against
the twelve security requirements set before it was built: all met, no
Critical/High/Medium, six Lows being fixed (section 9).

**2 Dec (SEC-04/SEC-05):** three new Highs, all fixed with tests that fail
before the fix. (1) CloudFront → ALB was plain HTTP unless a custom domain was
given, which was the default (section 7). (2) Percent-encoded paths such as
`/api/qr/%6frders` reached the handlers but skipped every server and WAF rate
limit (section 7). (3) Token-less WebSocket clients could push up to 100 MiB
frames into server memory, enough to stop the tills (section 8). The infra
otherwise meets every section 6 requirement.

**The one High finding is specific to the AWS move.** Behind
CloudFront → ALB → container, the server could not be configured to see the
real client address, so a single outsider could lock every member of staff
out of sign-in and use up the per-address rate limits for everybody. It is
fixed and tested here, and the infrastructure must set two variables (section 6).

The prior audit's central claims were re-verified independently and hold:
server-side pricing, the role matrix, JWT handling, append-only bills (checked
live as `pos_app`), QR guest privacy, the webhook signature, upload signature
sniffing, static-file traversal, error bodies and security headers.

## 2. Findings, Critical and High first

### SEC-H1 (High, fixed): behind CloudFront and an ALB every client shares one address

| | |
|---|---|
| Where | `pos/aws/backend/src/server/security.ts` `trustProxySetting`, used by `server/index.ts`; affects `lib/loginGuard.ts` and every rate limit |
| Risk | On AWS the TCP peer is the ALB and the hop before it is a CloudFront edge. The only setting available was an address list. Left at the default (`loopback`), every request had the ALB's address; with `TRUST_PROXY=<VPC CIDR>`, every viewer routed through one edge had the edge's address. Either way the sign-in address lock (30 failures in 15 min, a 15 min lock) and the per-address rate limits were shared by everyone, so one person on the internet could keep all staff locked out, indefinitely and without credentials. Fastify 5.12's own numeric hop count no longer validates the peer (it trusts nothing), so it could not be used instead |
| Reproduction | `test/sec-audit-2026-11-30.test.ts`: "SEC-H1 reproduction" shows `req.ip` is the edge or the ALB address. End to end: through the same edge and ALB, 30 wrong passwords from viewer A, then the owner (viewer B) with the right password got **429** with the pre-fix behaviour (`actual: 429, expected: 200`) |
| Fix | `TRUST_PROXY_HOPS` (1–5, default 1 = unchanged Pi/VPS behaviour). With hops = 2, the address CloudFront appended is used, but only when the TCP peer itself matches `TRUST_PROXY`, so a caller reaching the container directly still cannot pick its own address. `configProblems` refuses to start with an invalid hop count, an invalid `TRUST_PROXY` entry, or on ECS (`ECS_CONTAINER_METADATA_URI_V4` present) with `TRUST_PROXY` unset |
| Retest | 5/5 new tests pass; viewer B signs in (200) while viewer A stays locked whatever it writes in `X-Forwarded-For`; `security-server` + `login-guard` 26/26 |
| Commit | `3958c6b` |

### T-03 (Medium, fixed): any payment method string stored on append-only bills

| | |
|---|---|
| Where | `billing.createBill` (food, bar, cafe), `billing.settleTable`, `websiteOrdersAdmin.settleWebsiteOrder` |
| Risk | `String(body.payment_method)` was stored as is on a bill that can never be corrected: "Bitcoin", 5,000 characters, anything. That spoils the day's cash/card/UPI reconciliation for good |
| Reproduction | Independent browser tester; reproduced live here (`payment_method` of 10,000 characters → 200, stored) and in `test/sec-tester-findings.test.ts` |
| Fix | `paymentMethodOf` in `lib/money.ts`: Cash, Card or UPI, the values the Billing, Cafe and Website-orders screens offer, case- and space-insensitive (the website screen sends lowercase), stored in the tills' spelling; missing still means Cash. Anything else is a 422 before any write |
| Retest | 3 tests pass (refused on counter, cafe and table settle with nothing written; accepted spellings stored as `Cash`/`Card`/`UPI`) |
| Commit | `a5aff55` |

### T-01 (Medium, fixed): a dish could be priced at ₹0

| | |
|---|---|
| Where | `catalogAdmin.upsertCatalogItem` (create and edit), food, bar and cafe |
| Risk | A ₹0 item sells for nothing and looks like a normal sale. Decision (Manager): prices must be above zero; complimentary food is a discount |
| Fix | `priceOf` refuses ≤ 0 with "The price must be more than ₹0. Give a free item as a discount on the bill." The menu editor shows the same sentence before sending |
| Retest | Server test (3 kinds × create and edit) and 5 web tests pass; red before |
| Commits | `a5aff55`, `3bc17d7` |

### SEC-M1 (Medium, fixed by T-03): free-text payment method (prior audit S-6)

Closed by T-03 for the payment method. Customer name and phone remain free
text (see SEC-L7).

### SEC-M2 (Medium, open, scheduled): the WebSocket session token travels in the URL

`/ws?token=<12-hour bearer token>`. The server redacts it from its own logs
(verified), but **CloudFront standard logs and ALB access logs record the
query string**, so live staff tokens would land in S3. Browsers cannot set an
`Authorization` header on a WebSocket. Required now (section 6): do not log
query strings for `/ws` (CloudFront logging v2 without `cs-uri-query`, or no
access logging on that behaviour; ALB access logs either off or treated as
secret, short retention). App change (pass the token in `Sec-WebSocket-Protocol` or as the first
message): assigned to the security review, to start after the migration work's
realtime changes are merged (Manager decision, 30 Nov). Until then the
infrastructure keeps query strings out of the CloudFront and ALB logs.

### SEC-M3 (Medium, open, product): QR ordering becomes internet-facing on AWS (prior S-3)

The prior audit rated this "only if QR is internet-facing". On AWS it is.
Anyone with a photo of a table code can place orders from anywhere that ring
reception (10 per table per minute, 300 per address per minute). Reception
must still accept before the kitchen sees them, so no food or money moves.
Recommended: a WAF rate rule on `POST /api/qr/orders`, rotating codes when
misuse is seen, and optionally a code that changes per sitting.

### SEC-M4 (Medium, open, business backlog): no limit or approval on discounts

Any cashier may discount a bill up to 100 % of its pre-tax amount (validated
server-side: no negative, NaN, Infinity, or above the subtotal; verified
live). The discount is recorded on the immutable bill but needs no manager.
Recommended business decision: a percentage above which a manager PIN is
required.

### SEC-M5 (Medium, FIXED 1 Dec): website order lookup by sequential reference

`GET /api/website/orders/WEB-000123` returns the customer's name, phone and
email to any holder of a website API key, and references are sequential.
**Fixed** (`websiteApi.ts`, no migration): each order has an unguessable
`accessToken` (HMAC-SHA256 of its reference under a key derived from
`JWT_SECRET` for this purpose only, 43 base64url characters), returned by
`POST /api/website/orders`. `GET /api/website/orders/<ref>` now requires it in
the `X-Order-Token` header, compared in constant time; a missing, wrong or
other order's token answers exactly like a non-existent order (404), so
references cannot be probed. **Contract change for the Website team:** keep
`accessToken` from the POST response and send it as `X-Order-Token` when
polling. Rotating `JWT_SECRET` invalidates outstanding order tokens (and staff
sessions). Test: `test/sec-lows-2026-12-01.test.ts` (red without the fix:
no `accessToken`). Website ordering stays off in production (Manager decision);
the key must still stay server-side.

### Low findings

| ID | Finding | Status |
|---|---|---|
| T-02 | Prices such as "123.456" were rounded silently and "1e3" read as 1000 | **Fixed** (`a5aff55`, `3bc17d7`): plain amount, ≤ 2 decimals, ≤ ₹1,00,000, clear 422; NaN/negative messages kept |
| T-08 | Creating/editing tables and categories was not audited | **Fixed** (`a5aff55`): `table.create/update` (`restaurant_table`), `category.create/update/delete` (`category`), the Audit screen's filters |
| SEC-L1 | QR guest order key fell back to `Math.random` over plain http (LAN); the key seeds the server-issued guest session | **Fixed** (`5955304`): `crypto.getRandomValues` |
| T-14 | The kitchen role received every catalog item's price and tax rate from `queries.listCatalogItems`, against "the kitchen never receives money" | **Fixed** (`a8cf847`): the kitchen screen reads only `listKitchenTickets`, so catalog item reads are limited to admin, manager, billing and cafe_billing (kitchen 403). A sweep test calls all 17 `queries.*` actions as the kitchen: only `listCategories` and `listKitchenTickets` answer, with no money field. The kitchen's other surfaces (`kitchen.setKitchenTicketStatus`, the `kitchen` WebSocket channel) carry ticket rows without prices (code review) |
| SEC-L2 | Legacy Werkzeug hashes (older pbkdf2 defaults, even sha1) were never upgraded | **Fixed** (`e7e67d7`): after a fully successful sign-in a weaker hash is replaced with the current default (scrypt N=2^15, r=8, p=1, Werkzeug's default; OWASP suggests 2^17, a memory trade-off on a Pi). Wrong password or deactivated account never rewrites it |
| SEC-L3 | Password hashing is synchronous (`scryptSync`/`pbkdf2Sync`), ~50–150 ms of blocked event loop per sign-in attempt | Open; mitigated by the lockout (30 attempts / 15 min / address) and the WAF rate rule |
| SEC-L4 | `GET /api/health` is public and reported WebSocket connection counts | **Fixed** (1 Dec): the body is now `{ok, db, time}` (200/503 unchanged for the ALB and `monitor.sh`, which only greps `"ok":true`); counts moved to `GET /api/realtime/stats`, admin/manager only (401/403 otherwise). `server-e2e.test.ts` updated; no tool or e2e script read the counts |
| SEC-L5 | `DB_TLS_INSECURE=true` is honoured in production | Open; infra must never set it (section 6) |
| SEC-L6 | CSP allows `style-src 'unsafe-inline'` and `img-src https:` | Accepted (inline SVG QR codes; dish photos by https link, set by managers only) |
| SEC-L7 | Customer name/phone are free text, length capped only by the 2 MB body (staff only) | Open (prior S-6, part) |
| SEC-L8 | Staff token in `localStorage` (prior S-7) | Accepted; strict CSP, no `dangerouslySetInnerHTML` with data (the only one renders library-generated QR SVG) |
| SEC-L9 | "Keep one active admin" is not transactional (prior S-4); token minted in the sign-out second stays valid (prior S-5) | Accepted |
| SEC-L10 | Website API key compared with `Set.has` (not constant-time) | **Fixed** (1 Dec): `lib/websiteKeys.ts` compares SHA-256 digests with `timingSafeEqual` against every configured key, no early exit; used by `websiteApi` and `websiteMenu` |
| SEC-L11 | Webhook did not check `currency` | **Fixed** (1 Dec): a capture or `order.paid` must be in INR (and still the exact advance); another currency or none is recorded as `currency-mismatch` and never confirms the order. 13 existing test payloads gained `currency: "INR"`, as real Razorpay payloads always carry it |
| SEC-L12 | `console.error` of `pg` errors can put row values (PII) in logs as multi-line text | Open; recommend structured logging of `code` only |
| SEC-L13 | `.gitignore` covered `.env*` but not key material | **Fixed** (1 Dec): `*.pem`, `*.key`, `*.p12`, `*.pfx` ignored (no such file is tracked) |
| SEC-L14 | `billing.createBill` (`billing.ts:98-103`) validates `type` before `assertRole` (the required role depends on the type), so an anonymous direct handler call gets 422 instead of 401/403. Not reachable over HTTP: `callableGate` answers 401 first. Swept every callable: all others assert the role (`assertRole`/`assertManager`/`assertAdmin`) before reading the body | Open, defence in depth (developer, FEAT-W branch): `assertRole` with the union of till roles first, then the type-specific check |

## 3. Verified controls (independent re-test)

| Area | Result | Evidence |
|---|---|---|
| Role matrix (6 roles × 12 privileged actions, live) | Every forbidden call 403; owner view-only; kitchen never sees money; cafe till cannot create FOOD bills or read other series | live probe |
| Price, tax, quantity tampering (live) | Client price/name/tax ignored (₹1 sent, catalog price billed); beer on a FOOD bill refused; qty −2, 1.5, "NaN", 1e9 refused; discount negative, NaN, Infinity, > subtotal refused | live probe + DB check of stored bills |
| Double billing | Same `client_ref` twice → same bill, `deduplicated`; 8 parallel requests with one key → 1 bill; settle twice → `already_settled`, no new bill; save after settle → 409 | live probe |
| Void | billing 403, manager 200, second void 409 | live probe |
| Append-only (live, as `pos_app`) | UPDATE/DELETE/TRUNCATE/`FOR UPDATE`/`FOR SHARE`/`ON CONFLICT DO UPDATE` on `bills`, `bill_voids`, `website_payments`, `audit_log` all refused; ALTER, DROP, CREATE TRIGGER/RULE, GRANT to self, CREATE TABLE in `public`, `session_replication_role`, `COPY FROM PROGRAM` refused; deleting or re-keying a user referenced by a bill refused; role is not superuser/bypassrls. 23 refusals, rows unchanged | `appendonly.sql` run as `pos_app` |
| JWT | `alg:none`, HS512 garbage, no `exp` → 401; sign-out → 401; deactivation → 403 on next request | live probe |
| Static files | `..`, `%2e%2e`, `%2f`, `%5c` traversal under `/assets/` and `/` → 403/404 | live curl |
| Uploads | SVG (as PNG and as SVG), HTML with JPEG magic bytes → 422; a 16000×16000 PNG (776 KB, 256 MP) decoded in 3.9 s with +10 MB RSS (libvips streaming) | live probe |
| CORS | No `Access-Control-*` headers, preflight 404 | live curl |
| Headers | CSP on HTML, `nosniff`, `DENY`, `no-referrer`, COOP, Permissions-Policy, `no-store` on `/api` | live curl |
| Errors | 5xx bodies generic; `constructor`/`__proto__` modules 404 | live curl |
| Webhook | HMAC-SHA256 over the exact bytes (Fastify decodes once as UTF-8; invalid UTF-8 fails closed), `timingSafeEqual`, duplicate marker, amount and provider-order binding, never reverts a confirmed order | code + `payment-webhook`, `app-role` tests |
| QR privacy | Session HMAC-bound to the table, only its hash stored, other sessions 404 | code + `qr-privacy` tests |
| SQL | Every query parameterised; the only interpolations are internal constants (`SEARCH_WINDOWS_DAYS`, column names chosen in code) | code review |
| Dormant AWS code | `loginWithPassword`, `exportReport` (Cognito JWT verify) and `preTokenGeneration` are not routed by `server/index.ts`; `cognitoAuth` admin calls are unreachable because the server installs the local identity provider at boot; `broadcastClient`'s API Gateway path is unreachable because the hub installs its sink. The Secrets Manager path in `lib/db.ts` runs only without `DATABASE_URL` and verifies TLS. No server-side fetch of a user-supplied URL exists (no SSRF to the ECS metadata endpoint) | code review |

## 4. Tool scans

| Tool | Command | Result | Triage |
|---|---|---|---|
| npm audit | `npm audit --omit=dev` / `npm audit` in `pos/aws/backend`, `pos/aws/db`, `pos/web` | Production: **0** in all three. Dev: backend 7 moderate (esbuild GHSA-67mh-4wv8-2f99, minimatch GHSA-g3hv-75wg-m249 via `@typescript-eslint` 7); db 0; web 0 | Dev-only lint/build tooling, never in the image; esbuild's dev server is not used. Upgrade with the next lint-tooling bump (semver-major) |
| semgrep (Docker, `--metrics=off`) | packs `p/default`, `p/javascript`, `p/typescript`, `p/nodejsscan`, `p/secrets`, `p/react`, `p/sql-injection`, `p/jwt`, `p/xss`, `p/dockerfile` on a `git archive` of the branch | 14 + 3 + 1 + 38 results; secrets, react, sql-injection, jwt, xss, dockerfile: 0. Timeouts on large generated/test files. `p/bash` does not exist in the registry (404) | **1 true positive** (low): `nodejsscan` insecure random in `GuestMenu.tsx` → SEC-L1, fixed. `bypass-tls-verification` `lib/db.ts:123` = explicit `DB_TLS_INSECURE` opt-in → SEC-L5. All others false positives: `design/mockups/support.js` (generated mock-up runtime, not served); `docs/audit/load-test` (load generator); `detected-jwt-token` in `e2e/audit.e2e.mjs:311` and `tools/verify/workflow.mjs:84` (deliberately invalid test tokens); `regex_dos` ×10 (anchored, linear patterns on bounded input); `node_timing_attack` (comparing request hashes / client-side token equality, not secrets); `express_xss` `index.ts:213` (JSON reply); other `Math.random` (DB retry jitter, a dummy password, client-side ids); `node_secret` `history-scan.cjs:22` (a variable name) |
| gitleaks 8.30.1 (Docker) | `gitleaks git /repo --redact` (main repo, all 4 commits) and `gitleaks dir /src --redact` (worktree) | 1 hit in each: `pos/web/e2e/audit.e2e.mjs:311` | False positive: a deliberately invalid token (`…eyJ1aWQiOiJ4IiwiZXhwIjoxfQ.bad`) used to test the redirect to sign-in |
| repo scanner | `node pos/tools/security/history-scan.cjs . HEAD` | 4 "db_url_with_password" | False positives: shell variables (`${app_pw}`) and placeholders (`<user>`, `CHANGE-ME`) in scripts and archived docs. `.env.example` and `dev-logins.example.json` hold placeholders only |
| Native semgrep | `semgrep scan --config auto` | Blocked by Windows Application Control; `--config auto` also refuses to run with metrics off | Replaced by the Docker image and explicit packs (decision: no project metadata sent to the registry) |
| **2 Dec** npm audit | same, plus `infra` | Production: backend **1 High** `ws` 8.21.3 (GHSA-37g9-w4hg-h9qr); web **2 High** `react-router` 7.18.4 (GHSA-2rq8-3rm6-2w8f, GHSA-qhgm-jj2j-75wj); db 0; infra 2 moderate (`aws-cdk-lib`'s bundled `minimatch`, synth-time only). Dev: backend +1 Critical `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, via eslint) | `ws` → 8.23.1 with SEC-05-H1 (`e7b81e5`); `react-router` → 7.18.7 (`27dc8a6`; SSR/data-loader advisories, not reachable in this SPA); `cross-spawn` → 7.1.2. **After: production 0 in backend, db, web.** Remaining: backend dev 7 moderate (as before), infra 2 moderate (next CDK bump) |
| **2 Dec** semgrep (Docker, `--metrics=off`) | same packs on a `git archive` of `8d44d8a` (backend/web src, db scripts and migrations, Dockerfile, infra lib/bin, deploy) | 340 rules, 217 files, 26 results, 1 rule timeout (`node_ssrf` on `app-stack.ts`) | **0 true positives.** New since 30 Nov, all false positives: `node_secret` ×3 `app-stack.ts:252-254` (Secrets Manager references, not values), `node_username` `database-url.mjs:13` (the role name), `Math.random` `pgFanout.ts:255` (reconnect jitter), `regex_dos` `security.ts:239` (constant anchored rules) and `thumbnails.ts:46` (anchored, bounded). The rest as triaged on 30 Nov |
| **2 Dec** Trivy (Docker) | `trivy image --scanners vuln,secret,misconfig nlpos:sec` | See SEC-05-M1 (section 8) | Before: 26 Node.js (all in the base image's npm) + 11 fixable OS. After `7bda2a2`: 0 + 0; 0 secrets, 0 misconfigurations |
| **2 Dec** cdk-nag | `npm run synth` (staging + prod, AwsSolutions) and `npm test` | Pass; 43/43 | Every acknowledgment re-read (section 7) |

## 5. Fixes and tests

| Fix | Files | Test (red before, green after) |
|---|---|---|
| SEC-H1 | `src/server/security.ts`, `src/server/index.ts` | `test/sec-audit-2026-11-30.test.ts` (5) |
| T-03, T-01, T-02, T-08 | `src/lib/money.ts`, `src/handlers/callable/{billing,websiteOrdersAdmin,catalogAdmin,tablesAdmin}.ts` | `test/sec-tester-findings.test.ts` (6) |
| T-01/T-02 in the editor | `pos/web/src/screens/Catalog.tsx` | `src/screens/PreprodFixes.test.tsx` (+5) |
| SEC-L1 | `pos/web/src/lib/guestOrderKey.ts`, `src/screens/GuestMenu.tsx` | `src/lib/guestOrderKey.test.ts` (2) |
| T-14 | `src/lib/config.ts` (`CATALOG_READ_ROLES`), `src/handlers/callable/queries.ts` | `test/sec-tester-findings.test.ts` (+2); `test/catalog-editor.test.ts` updated (kitchen now refused) |
| SEC-L2 | `src/lib/werkzeugHash.ts` (`needsRehash`), `src/server/auth.ts` | `test/sec-password-rehash.test.ts` (3) |
| SEC-M5, SEC-L10, SEC-L11, SEC-L13, SEC-L4 (1 Dec) | `src/handlers/http/{websiteApi,websiteMenu,paymentWebhook}.ts`, `src/lib/websiteKeys.ts`, `src/server/index.ts`, `.gitignore` | `test/sec-lows-2026-12-01.test.ts` (6); `test/server-e2e.test.ts` health test updated; 13 webhook payloads in 7 test files gained `currency: "INR"` |
| SEC-04-H2 (2 Dec) | `src/server/security.ts`, `infra/lib/edge-stack.ts` | `test/sec-ratelimit-encoding.test.ts` (4); infra `SEC-04-H2` (2) |
| SEC-04-H1 (2 Dec) | `infra/lib/config.ts`, `edge-stack.ts`, `.github/workflows/ci.yml`, `infra/package.json`, `AWS_DEPLOYMENT_GUIDE.md` | infra `SEC-04-H1` (2); per-env suites now build with a domain |
| SEC-05-H1 (2 Dec) | `src/server/index.ts`, `package-lock.json` (`ws`, `cross-spawn`) | `test/sec-ws-limits.test.ts` (3) |
| SEC-05-M1 (2 Dec) | `Dockerfile` | Trivy rescan + `smoke.mjs` PASS on the rebuilt image |
| T-11 × SEC-L11 (2 Dec) | `test/reception-board-updates.test.ts` (test data: `currency: "INR"`) | Was failing on `main` (409 `PAYMENT_FAILED`): the T-11 test predates the INR-only webhook |

**2 Dec, full backend run on `8d44d8a`** (sec-pg `posdb_t3`, run while the developer's and tester's suites were loading the same machine): **341 tests, 330 pass, 3 fail, 8 skip** (`app-role`, needs `TEST_APP_DATABASE_URL`). The 3 failures were timeouts or serialization errors under load (`Query read timeout`, `canceling statement due to statement timeout`, `could not serialize access due to concurrent update`) in `counters-concurrency` (`nextNumber` concurrent) and `qr-and-export` (QR menu, QR order tax), none touched by this branch. Isolated re-run (`posdb_t4`): `qr-and-export` all pass; `counters-concurrency` 2/2 in one run, `nextNumber` concurrent failed again in another (serialization error under load): pre-existing flaky test, owner Developer. `npm run lint`, `tsc` clean. Web: `tsc` clean, vitest **251/251**. Infra: **43/43**, synth + cdk-nag pass.

**Re-run after the 1 Dec fixes:** backend **319/319** (shards 76 + 53 + 96 + 90, plus `app-role` 4/4 with `TEST_APP_DATABASE_URL`), 0 fail; `tsc` and eslint clean.

**Full regression run, after all fixes (HEAD `e7e67d7`):**

- Backend: **313/313 pass**, connected as `pos_app` (append-only GRANTs in force), run as 4 shards on separate
  databases cloned from the migrated test database (`node --require ts-node/register --test --test-concurrency=1 <files>`
  per shard): 79 + 51 + 88 + 91 pass, 0 fail. The 4 `app-role` tests skip unless `TEST_APP_DATABASE_URL` is set;
  run with it, 4/4 pass.
- Web: `npx vitest run`: **251/251 pass** (20 files).
- `npx tsc --noEmit` (backend, web) clean; `npm run lint` clean for the backend; web `oxlint` shows only
  pre-existing warnings in files this audit did not change.

## 6. What the AWS infrastructure must do

1. **Container env:** `TRUST_PROXY=<the VPC CIDR>` (or the ALB subnets' CIDRs) and
   `TRUST_PROXY_HOPS=2`. Without `TRUST_PROXY` the container now refuses to
   start on ECS. Never `TRUST_PROXY=true`.
2. **ALB reachable only from CloudFront:** security group from the
   `com.amazonaws.global.cloudfront.origin-facing` prefix list **and** an ALB
   listener rule that forwards only when the secret origin header matches
   (default action 403). The prefix list alone admits every CloudFront
   distribution, and anyone reaching the ALB directly could add one forged hop.
   Rotate the header value from Secrets Manager.
3. **ALB `routing.http.xff_header_processing.mode = append`** (the default). Do
   not set `preserve` or `remove` with `TRUST_PROXY_HOPS=2`.
4. **CloudFront → origin:** do not forward or cache `Authorization`-bearing API
   responses (`/api/*`, `/ws` with CachingDisabled; forward all query strings,
   `Authorization`, `X-Guest-Session`, `Idempotency-Key`, `X-Api-Key`,
   `X-Order-Token`, `X-Razorpay-Signature`, `Content-Type`). WebSocket upgrade on `/ws`.
   The ALB health check uses `GET /api/health` (200 when the database answers).
5. **HSTS at CloudFront** (response headers policy, `max-age` ≥ 15552000):
   the app sends HSTS only when `X-Forwarded-Proto` is `https`, which the ALB
   sets from the CloudFront→ALB hop. Redirect HTTP to HTTPS at the viewer.
6. **No tokens in logs:** CloudFront and ALB logs must not keep query strings
   for `/ws` (SEC-M2); log buckets encrypted, private, short retention.
7. **Secrets:** `JWT_SECRET` ≥ 32 random characters (`openssl rand -base64 48`),
   `WEBSITE_API_KEYS` ≥ 24 characters each, Razorpay keys, the `pos_app`
   password: Secrets Manager → ECS `secrets`, never plain `environment`, never
   in the image, task definition JSON or logs. Only the task execution role may
   read them.
8. **Database:** the app connects as `pos_app` (the server exits on a superuser
   or `rolbypassrls` role); migrations as the master user in the one-off task
   (keeps tables owned by the master, so `pos_app` cannot ALTER or re-GRANT).
   `DATABASE_URL` with `?sslmode=verify-full` plus `DB_CA_BUNDLE` pointing at the
   RDS global CA bundle baked into the image; `rds.force_ssl=1`. Never set
   `DB_TLS_INSECURE`, `ALLOW_DB_SUPERUSER` or `ALLOW_MOCK_PAYMENTS` in production.
9. **WAF on CloudFront:** rate-based rules on `POST /api/auth/login` and
   `POST /api/qr/orders` (SEC-M3, SEC-L3), AWS managed common + known-bad-inputs.
   Exclude the body-size rule (`SizeRestrictions_BODY`) only for
   `/api/callable/catalogAdmin/uploadItemImage` (photos up to ~16 MB base64).
10. **Two tasks:** sign-in lockout counters are in Postgres (shared); the
    request rate limits are per task (effectively doubled with 2 tasks), so the
    WAF rate rules are the real ceiling.
11. **`NODE_ENV=production`** so `configProblems` enforces key lengths and DB TLS.

## 7. SEC-04 AWS infrastructure review (2 Dec 2026)

_Scope: `infra/` (CDK 2.276, cdk-nag 3.0.2) at `e91e46a`: the network, data,
CI, app, edge (+ us-east-1 WAF) and monitoring stacks, plus the CI synth step.
Method: line-by-line review against section 6 and AWS Foundational Security
Best Practices, then `npm test` (assertions on the synthesized templates) and
`npm run synth` (both environments, cdk-nag AwsSolutions fails the synth on any
unacknowledged finding). No AWS account was used; nothing was deployed._

### SEC-04-H1 (High, fixed): CloudFront reached the ALB over plain HTTP by default

| | |
|---|---|
| Where | `infra/lib/config.ts` (no domain check), `app-stack.ts` (`listenerPort = https ? 443 : 80`), `edge-stack.ts` (`OriginProtocolPolicy.HTTP_ONLY` without a domain) |
| Risk | `domainName` was optional and unset by default, also for prod. Without it the ALB has no certificate, so the CloudFront → ALB hop is HTTP across the public internet (the ALB is internet-facing). Every staff password, staff/guest session token, the `/ws?token=` upgrade and the `X-Origin-Verify` secret would travel in clear text. With the origin secret, an on-path observer also defeats ALB lock 2 and can forge `X-Forwarded-For` (undoing SEC-H1). The cdk-nag CFR5 acknowledgment said "inside AWS's network", which is not guaranteed for a public ALB |
| Reproduction | `npx cdk synth -c env=prod` succeeded with `OriginProtocolPolicy: http-only` and an HTTP:80 listener. Test `SEC-04-H1: prod never synthesizes without a custom domain` failed before the fix |
| Fix | `loadConfig` refuses prod without `domainName` (+ zone). Staging also refuses unless `-c allowHttpOrigin=true` (an explicit, staging-only opt-out for throwaway stacks; prod ignores it). CI and `npm run synth` pass a placeholder domain (synth does no lookup). `AWS_DEPLOYMENT_GUIDE.md` lists the domain as required |
| Retest | infra 43/43 (4 new); `npm run synth` for both environments passes cdk-nag |
| Commit | `a0360d5` |

### SEC-04-H2 (High, fixed): percent-encoded paths skipped every rate limit (server and WAF)

| | |
|---|---|
| Where | `pos/aws/backend/src/server/security.ts` (`installRateLimits` matched `req.url` raw); `infra/lib/edge-stack.ts` `rateRule` (uriPath match with only `LOWERCASE`) |
| Risk | Fastify routes on the decoded path, so `POST /api/qr/%6frders` is the QR order handler and `POST /api/auth/%6cogin` the sign-in handler, but neither the server's rules nor the WAF rules counted them. One address could place unlimited QR orders (each rings reception; SEC-M3's only throttles were these rules) and skip the sign-in rate limits (the Postgres sign-in lockout still applies) |
| Reproduction | Probe with the real `installRateLimits`: plain path `200,200,429,429,429`; `/api/auth/%6cogin` and `/api/qr/%6frders` `200,200,200,200,200`. Test file `test/sec-ratelimit-encoding.test.ts` (3 of 4 red before) |
| Fix | `ratePath()` decodes the path once (a malformed escape stays raw; Fastify answers it 400). Rules match, and `qr-read-key` keys, on the decoded path. WAF: `URL_DECODE` then `LOWERCASE` before the path match |
| Retest | 4/4 new + `security-server`, `login-guard`, `sec-audit-2026-11-30`, `scalability`, `qr-privacy` 60/60; infra `SEC-04-H2` (staging, prod). Independent retest (Tester M-05 on integrated `main` `0edc6e9`): an encoded QR path such as `/api/qr/%6frders` now answers 404 at the handler **and still counts against the rate budget**, so it can neither place orders nor be used to probe without limit |
| Commit | `c4be51d` |

### Medium and Low findings (infrastructure)

| ID | Severity | Finding | Recommendation / status |
|---|---|---|---|
| SEC-04-M1 | Medium | The GitHub deploy role can `ecs:RegisterTaskDefinition` (`*`, no resource-level permission exists), `iam:PassRole` the migrate execution role and `ecs:RunTask` the migrate family. So whoever can run a workflow in the `prod` GitHub environment can read the RDS master secret and every app secret. Inherent to image-based CD, but the trust boundary is the GitHub environment, whose protection rules are not in code | Open (Manager/MIG): require reviewers and `main`-only deployment on the `prod` environment; record it in `AWS_DEPLOYMENT_GUIDE.md`; never add `pull_request` triggers to `deploy.yml` |
| SEC-04-L1 | Low | `X-Origin-Verify` is readable by any principal with `cloudfront:GetDistributionConfig` or `elasticloadbalancing:DescribeRules`; rotation needs a deploy of both stacks | Accepted (documented in PRODUCTION_OPERATIONS_GUIDE.md); keep read-only console access narrow |
| SEC-04-L2 | Low | The alarm topic key lets `cloudwatch.amazonaws.com` decrypt with no `aws:SourceAccount` / `aws:SourceArn` condition (confused deputy) | Add `StringEquals aws:SourceAccount = <account>` |
| SEC-04-L3 | Low | The access-log bucket keeps ACLs on (`BUCKET_OWNER_PREFERRED`) for CloudFront standard logs, which are off | `BUCKET_OWNER_ENFORCED` |
| SEC-04-L4 | Low | App/migrate tasks may reach any address on 443 via NAT; no interface endpoints | Accepted for cost; interface endpoints (ECR, Secrets Manager, Logs) plus a narrower egress list if website payments go live |
| SEC-04-L5 | Low | VPC flow logs record `REJECT` only | Prod: `ALL` for forensics (cost is small at this traffic) |
| SEC-04-L6 | Low | No WAF rule for `/api/website/*` (server: 600/min/address; `rate-all` 6000/5 min) | Website calls come from the website's server (one address), so an IP-keyed rule would throttle the whole site. When ordering goes live, a rate rule keyed on the `X-Api-Key` header |
| SEC-04-L7 | Low | `log_min_duration_statement=500` logs slow statements **with bind parameters** (customer names, phones) to CloudWatch (see SEC-L12) | Add `log_parameter_max_length: "0"` to the parameter group |

### Verified (section 6 requirements and baseline controls)

| Requirement | Result |
|---|---|
| 1. `TRUST_PROXY=<VPC CIDR>`, `TRUST_PROXY_HOPS=2` | Set; the app SG admits only the ALB SG on 8080, so nothing else in the VPC reaches a task |
| 2. ALB CloudFront-only | Ingress only from the `com.amazonaws.global.cloudfront.origin-facing` prefix list on the listener port; default action fixed 403; one forward rule on the `X-Origin-Verify` value by Secrets Manager dynamic reference (not in the template); CloudFront overwrites a viewer-sent header of that name |
| 3. XFF `append` | Set explicitly |
| 4. CloudFront behaviours | `/api/*`, `/ws`, default: CachingDisabled + AllViewerExceptHostHeader, all methods. `/assets/*`, `/fonts/*` cached (public files only) |
| 5. HSTS, HTTPS | HSTS 365 days at the edge; viewer redirect-to-https; TLSv1.2_2021 with the domain; **origin HTTPS-only (SEC-04-H1)** |
| 6. No tokens in logs | CloudFront and ALB access logs off; WAF logs redact the query string, `authorization`, `x-guest-session`, `x-api-key`, `cookie` (SEC-M2 infra part done; the app change stays scheduled) |
| 7. Secrets | Generated in Secrets Manager (KMS CMK), injected via ECS `secrets`; `JWT_SECRET` 64, website keys 48 characters; only the execution roles read them, `kms:Decrypt` limited by `kms:ViaService`; the app task role has only EFS mount/write |
| 8. Database | `pos_app` for the server, master only in the migrate task; `DB_SSL` + RDS CA bundle (verify-full), `rds.force_ssl=1`, `scram-sha-256`, `log_statement=none`; no `DB_TLS_INSECURE`/`ALLOW_*` in any task (asserted) |
| 9. WAF | IP reputation, Common (body size only counted, then blocked except the upload route), KnownBadInputs, `rate-login` 300, `rate-qr-orders` 500, `rate-all` 6000 per 5 min; **paths URL-decoded (SEC-04-H2)** |
| 10, 11 | Two tasks with pg fan-out; `NODE_ENV=production` |
| RDS | Isolated subnets, not public, encrypted (CMK), deletion protection, snapshot on removal, 7/14-day PITR + AWS Backup daily (+ monthly 400 days in prod), Multi-AZ in prod, Performance Insights encrypted |
| S3 | Every bucket: Block Public Access, `enforceSSL`, encryption, versioning, lifecycle, retained |
| EFS | Encrypted (CMK), TLS-only resource policy, IAM-authorised access point as uid/gid 1000, no anonymous access |
| ECS | ARM64 Fargate, private subnets, no public IP, non-root `1000:1000`, read-only root filesystem, ECS Exec off, circuit breaker with rollback |
| ECR / CI | Immutable tags, scan on push, KMS; GitHub OIDC trust bound to `repo:<owner>/<repo>:environment:<env>`, 1 h sessions, `iam:PassRole` limited to the four task roles and `ecs-tasks` |
| Audit | Multi-region CloudTrail, log-file validation, KMS, CloudWatch Logs; alarms to an encrypted SNS topic (`enforceSSL`) |
| cdk-nag | Every acknowledgment read; each has a specific, still-true reason (CFR5 reworded by SEC-04-H1) |

## 8. SEC-05 container image and dependency scan (2 Dec 2026)

### SEC-05-H1 (High, fixed): unauthenticated WebSocket clients could exhaust server memory

| | |
|---|---|
| Where | `pos/aws/backend/src/server/index.ts` (`scope.register(fastifyWebsocket)` with no options); dependency `ws` 8.21.3 |
| Risk | `/ws` completes the upgrade, then checks the token. ws's default `maxPayload` is 100 MiB and ws keeps assembling frames during the 30 s closing handshake after `close(4401)`. The tills never send on the socket. Separately, ws < 8.23.0 has GHSA-37g9-w4hg-h9qr (memory exhaustion via unbounded automatic pongs, High) |
| Reproduction | Server in one process, client in another, 4 connections **without a token** each sending one 90 MiB frame: server RSS 208 → 440 MB (**+232 MB**). A 2 GiB task falls over at a few dozen sockets, i.e. the tills stop, with no credentials. `test/sec-ws-limits.test.ts`: before the fix a 1 MiB frame left the socket open |
| Fix | `maxPayload: 4096`; `ws` 8.23.1 (lockfile, within `@fastify/websocket`'s range). Dev-only `cross-spawn` 7.1.2 in the same lockfile change |
| Retest | Same probe: **+0 MB**; 3/3 new (a silent signed-in socket stays open); `realtime-fanout` passes |
| Commit | `e7b81e5` |

### Dockerfile and image review

| Check | Result |
|---|---|
| Non-root | `USER node:node` (1000); ECS also sets `1000:1000` and a read-only root filesystem; only `/data/assets` (EFS) and `/tmp` writable |
| Minimal base | `node:22-bookworm-slim`, multi-stage: compilers, dev dependencies, sources, tests, e2e, docs and infra never reach the runtime stage (`.dockerignore` also drops `.env*`, `*.pem`, `*.key`, `.git`) |
| Secrets in layers | None: no `ARG`/`ENV` carries a secret (`VITE_RESTAURANT_GSTIN` is printed on every bill); `history --no-trunc` and Trivy's secret scanner (below) |
| Integrity | RDS CA bundle by `ADD --checksum=sha256`; PGDG apt repo `signed-by` its key; `curl`/`gnupg` purged; `tini` as PID 1; HEALTHCHECK without a shell |
| SEC-05-L1 (Low) | Base image by tag, not digest: pin `node:22-bookworm-slim@sha256:…` and let Renovate/Dependabot bump it |
| SEC-05-L2 (Low) | The PGDG signing key is fetched over TLS without a fingerprint check: compare against the published fingerprint in the build |

### SEC-05-M1 (Medium, fixed): image packages with available fixes; npm shipped at runtime

Trivy (`aquasec/trivy:latest`, vuln + secret + misconfig scanners) on `nlpos:sec`
(Debian 12.15, `node:22-bookworm-slim`):

| | Before (`e7b81e5`) | After (`7bda2a2`) |
|---|---|---|
| Node.js packages | 26 (1 Critical `cross-spawn`, 11 High: `brace-expansion`, `ip-address`, `pacote`, `picomatch`, `sigstore`, `tar`), **all inside the base image's bundled npm**; the app's own `node_modules`: **0** | **0** |
| OS packages with a Debian fix | 11 (6 High: `libpam*` CVE-2025-6020, `libzstd1`, `zlib1g` CVE-2026-85091) | **0** |
| OS packages without a fix | 375 (1 Critical: `zlib1g` CVE-2023-45853, minizip, which nothing here uses; Debian: will not fix) | 375, unchanged (no fix published; rebuilding the image picks fixes up via `apt-get upgrade`; recommended: a scheduled rebuild + Trivy in CI) |
| Secrets / misconfigurations | 0 / 0 | 0 / 0 |

Rated Medium, not High: the container runs as uid 1000 with a read-only root
filesystem and no shell entry point, npm is never executed, and none of the
affected OS libraries parses attacker input in this service. Fix (`7bda2a2`):
`apt-get upgrade` in the runtime stage; npm, npx, corepack and yarn removed
from it (only the build stages use npm). Verified: production-like run of the
rebuilt image (`compose.aws-local.yml` under a separate project, migrate job +
two replicas): `smoke.mjs` **RESULT: PASS** (sign-in, staff, a real bill,
idempotent retry across replicas, QR order → reception ring → accept → kitchen
ring exactly once over `/ws` with the 4 KiB cap, no money in the kitchen alarm).
`docker history --no-trunc`: no secret in any layer command.

Scope of "no package managers at runtime" (Tester M-05): it means Node's
(npm, npx, corepack, yarn). Debian's `apt`/`dpkg` stay in the image, as in
every Debian base. That is harmless here: the process runs as uid 1000, which
cannot install packages, on a read-only root filesystem, with no shell entry
point.

## 9. FEAT-W waiter tablet ordering: code review (3 Dec 2026)

Scope: `feat/waiter-ordering`, `git diff 0edc6e9..310806d` (backend `c1acfc4`,
web up to `310806d`), reviewed against the security design requirements R1–R12
given before coding. Read-only review; fixes are the Developer's.

**Verdict: no Critical, High or Medium finding.** Every requirement is met in
code. Six Lows, none blocking.

| Req | Result |
|---|---|
| R1 accept allow-lists status | Waiter order: `NEW` only; guest: `NEW/ACCEPTED/PREPARING/READY`. A `REJECTED` order can never reach the kitchen |
| R2 bill allow-lists status | `pushQrOrderToBill` refuses every waiter order (it reaches the bill only at accept, in the KOT transaction); guest orders use an allow-list |
| R3 one way into `REJECTED` | Not in `QR_STATUSES` / `legalQrTransition`; `rejectQrOrder` is one conditional `UPDATE … WHERE status='NEW' AND kitchen_ticket_id IS NULL`, so it loses cleanly to a racing accept; nothing leaves `REJECTED` |
| R4 retry key not an IDOR | Keys stored as `w:<uid>:<key>` (a guest key cannot contain `:`), plus an origin/uid/hash re-check; a mismatch is 409 with no order data |
| R5 tables projection | Table id, number, seats, state, and the caller's own order refs/statuses; no `qr_token`, money or customer data |
| R6 default deny | A waiter is in no existing role list; the 403 sweep is generated from `CALLABLE_MODULES` × `actionNames`. HTTP routes are allow-listed but not in the sweep (FEAT-W-L3) |
| R7 ownership | `waiter_uid = caller` in the SQL for list, resubmit and cancel (another waiter's order is a 404); resubmit under `FOR UPDATE` + `UNIQUE(resubmitted_from)`, re-priced on the server |
| R8 pricing and bounds | Shared `priceQrLines`: catalog price and tax, integer qty 1..50, ≤ 40 lines, notes ≤ 140/300, reason ≤ 300, control characters stripped, cafe items refused |
| R9 realtime | Per-user delivery: the hub sends `{type, ref}` only to sockets of the named uid (across pg fan-out); the legacy API Gateway path fails closed; the tablet refetches through the ownership-checked `listMyOrders`, so a forged ref yields nothing |
| R10 audit | `waiter_order.create/resubmit/cancel`, `qr_order.reject`, `qr_order.cancel` (reason, lines and amount removed), `kitchen.accept` |
| R11 abuse limits | 30 orders/min per waiter uid (after authentication, on the decoded path); waiter sessions last 8 h, with no refresh to the long TTL |
| R12 migration 013 | CHECKs tie `origin='waiter'` to `waiter_uid` and `REJECTED` to reason/by/at; rollback refuses while waiter data exists; the `pos_app` append-only/lockdown probe re-run |

The design change that puts a waiter order on the table bill at accept was
reviewed too. Lines are tagged with their order. The till keeps a tag only for
a waiter order on that same bill, so forged or foreign tags are dropped. A
cancel removes the lines only while they are still exactly as added; otherwise
it returns 409, and a settled bill must be voided. Web: notes and reasons render
as text (no `innerHTML`/`dangerouslySetInnerHTML`); `/waiter` and
`/waiter-activity` are backed by server role checks.

| ID | Severity | Finding | Recommendation / status |
|---|---|---|---|
| FEAT-W-L1 | Low | Note/reason cleaning keeps bidi and zero-width characters (U+200B–200F, U+202A–202E, U+2060–2069, U+FEFF), so a KOT note or reason can render reversed or hidden | Strip them in `cleanText`, `cleanLineNote` and the web `cleanNote`; test. Open (Developer) |
| FEAT-W-L2 | Low | `waiterActivity` accepts any date range, and an impossible date (`2026-13-45`) passes the format check | Real date validation, range ≤ 92 days, 422. Open (Developer) |
| FEAT-W-L3 | Low | The waiter 403 sweep covers callables, not the HTTP routes or the socket | Add `/api/reports/export`, `/api/realtime/stats` and the WS channel assertion. Open (Developer) |
| FEAT-W-L4 | Low | Waiter cart drafts (no PII or secrets; the retry key is useless to another uid) stay on a shared tablet after sign-out | Clear `nlfr:waiter-draft:*` in `logout()`. Open (Developer) |
| FEAT-W-L5 | Low | An accept that opens a table session names the waiter as the customer, so a staff name prints on the guest bill | Open the session as "Walk-in"; keep the waiter in `ordered_by`. Open (Developer) |
| FEAT-W-L6 | Low | The tables screen's "pending" query has no date filter: a stale `NEW` order marks a table pending forever and scans history | Filter on today's `date_key`. Open (Developer) |

Info: the stock check runs outside the transaction (the same as the guest QR
path); a till save re-prices tagged lines, so a later cancel can return 409
(a safe failure).

Tools on the branch: semgrep (`p/typescript`, `p/javascript`, `p/react`,
`p/nodejsscan`, `p/sql-injection`, `p/secrets`, `p/owasp-top-ten`; 181 files)
24 results, **0 in FEAT-W code** (one `regex_dos` on an anchored fixed-length
date regex is a false positive; the rest are the section 4 false positives).
`npm audit` production 0 in backend, web and db; backend dev-only 7 moderate
(esbuild, minimatch), unchanged from `main`. The branch changes no lockfile.

## 10. SEC-06 release candidate review: release/2026-12-05 (6 Dec 2026)

Scope: `release/2026-12-05` at `60ed896` plus its uncommitted changes
(including the untracked migration 016), against `main` `9fe99e6`: migrations
014 (round-off), 015 (counter KOT) and 016 (table archive); Reports (GST,
day-end); the owner's read-only screens; table and item moves; GST on food and
cafe bills; counter KOT; receipts. Read-only review. Changes the developer
made after the snapshot (staff delete, cancel after accept, auto-release, KOT
with prices) are not covered here.

**Verdict: no Critical or High finding.** One Medium, three Lows.

| ID | Severity | Where | Finding | Fix |
|---|---|---|---|---|
| S6-M1 | Medium | `billing.ts` `lockMove` (moveTable, moveItems); `lib/tableSession.ts` `lockTableAndOpenSession` | A bill can be moved, or an order's lines added, onto an **archived** table: it is still status `available`, and only existence is checked. Every screen hides archived tables, so the open bill disappears from the tills while the food is served and never settled. That's a cash-skimming path for anyone with the billing role; only `table.move` in the audit log records it | Lock the table row with `archived` and refuse an archived table with 409 in both helpers; test move/push onto an archived table → 409, nothing changed |
| S6-L1 | Low | `billing.ts` moveItems, `items[p?.index]` | `index` is not validated. Reproduced with the exact code: `"constructor"` with `item_id:"undefined"` passes and appends a nameless line (`lineTotal` null, settles at ₹0) to the target table; `"length"` or `"__proto__"` → 500. No money moves | `Number.isInteger(index)`, `0 ≤ index < items.length`, no duplicate indexes; test |
| S6-L2 | Low | `pos/aws/backend/package-lock.json` | Production `minimatch` 11.0.6–11.0.9 under `@fastify/static` (GHSA-3924-r96c-gp9w, a new advisory; the branch did not change the lockfile) | `npm audit fix` (lockfile only) and re-run the tests |
| S6-L3 | Low | web `nav.ts` vs `config.ts` `WAITER_ACTIVITY_ROLES` | The nav no longer shows Waiter activity to the owner, but the server still allows it (read-only). Harmless | Make the two agree |

Status at release: all four fixed. S6-M1 (#18): archived tables are refused on open, move, accept, push and new orders. S6-L1: indexes must be distinct integers in range. S6-L2 (#19): lockfile updated, production `npm audit` 0. S6-L3: `WAITER_ACTIVITY_ROLES` is admin and manager, matching the nav.

Info: Receipt.tsx defaults to the restaurant's real GSTIN and FSSAI numbers
(public identifiers, not secrets), so dev and e2e builds print real-looking
tax invoices; use a TEST value there. Migration 014's CHECK scans `bills`
under an exclusive lock; that's fine at this size, but run it outside service
hours or use `NOT VALID` + `VALIDATE`.

Verified:

| Area | Result |
|---|---|
| Migrations 014–016 | Additive. Round-off `numeric(4,2)`, CHECK −0.50…0.50, computed only on the server. `bills` stay UPDATE/DELETE-revoked for `pos_app`; its table-level INSERT grant covers the new column. Each rollback refuses while data depends on it |
| Authorization | `reports.*`: admin, manager, owner. `listStaff`: admin and owner (no password hash in the projection). Audit log: admin and owner. `getBill`: the existing role set, and the cafe till sees CAFE bills only. Cashier, waiter and kitchen get 403 on all of these |
| Money | GST is an allow-list of slabs; food rates are set at settle, never taken from stored lines; tax per line in paise after discount; non-finite totals refused; payment mode allow-list (T-03) unchanged |
| Counter KOT | Quantities sent come from the stored lines, never the client; waiter-order tags are capped by what the order put on the bill; tickets carry no money |
| Concurrency | moveTable and moveItems lock orders → tables (by id) → sessions, consistent with the one lock order |
| Output | Receipts and reports render as text; no new HTML sink |
| Live table sync | A content-free `tables.changed` frame to every waiter socket is **accepted** (no ref, id or money; tablets refetch through ownership-checked reads). Debouncing the refetch is suggested |

Tools: semgrep (7 rule packs, 196 files) found 19 results, none new and real.
The `days.ts` `regex_dos` hit is an anchored-regex false positive; the rest are
the known false positives (section 4). `npm audit` production: web 0, db 0,
backend 1 Low (S6-L2).

## 11. Money, table-lifecycle and kitchen changes: review (6 Dec 2026)

Scope: the uncommitted work in `wt/integrate` on top of `release/2026-12-05`.
It covers:
- discounts (#35, #36, #50);
- CGST/SGST rounding per half (#44);
- table archive (#18) and table delete (#7);
- idle-table release (#11, #29, #46, #53);
- business-day close (#27, #34, #52);
- KOT numbers (#39, migration 018) and KOT print (#13);
- live menu and table signals (#21, #41, #47, #48);
- config validation (#54).

### Owner decision: prices on the printed KOT (#13, #60)

The owner asked for rates and amounts on the printed kitchen ticket.
`KOT_SHOW_PRICES` therefore defaults to on. README rule 4 now reads: the
kitchen never sees money on screen, and the printed KOT carries prices only
when `KOT_SHOW_PRICES` is on.

Verified:
- `rate` is stored in `kitchen_tickets.items`. Only `kitchen.printKot`
  (kitchen, manager, admin) reads it.
- Every screen read and every WebSocket frame goes through
  `kitchenTicketRow`, which drops it: listKitchenTickets, accept,
  status change, move, day close and counter KOT.
- On the KDS the slip renders only inside the hidden print area.
- No waiter, till-board or guest frame carries ticket items.

**Accepted risk:** a kitchen login can read the prices of any ticket it can
print.

### Findings

| ID | Severity | Location | Issue | Status |
|---|---|---|---|---|
| S7-M1 | Medium | `billing.ts` `assertDiscountAllowed` | A till could bypass the full-discount rule (#36) with subtotal − ₹0.01 | Fixed: a till cap, `MAX_TILL_DISCOUNT_PCT` (default 20%), compared in paise, on createBill and settleTable; manager/admin above it |
| S7-M2 | Medium | `tablesAdmin.ts` deleteTable | A table with a guest order that was accepted but not pushed could be archived, so the cooked order could not be billed. An unlocked `archived` read let a new order land on a deleted table | Fixed: "busy" covers live unpushed orders; order inserts re-check `NOT archived FOR SHARE` |
| S7-M3 | Medium | `lib/dayClose.ts` | Day close at calendar midnight removed tickets cooking mid-service and silently cancelled late orders | Fixed: `DAY_CLOSE_HOUR` (04:00), never younger than 6 h; kitchen, board and waiter are told |
| S7-L1 | Low | `lib/tableSession.ts` | Idle release counted from `opened_at`, and other devices were not told | Fixed: migration 019 `updated_at` trigger, `tablesChanged`, and the till turns a 404 into "reopen" |
| S7-L2 | Low | `lib/config.ts` | A bad env value disabled the discount cap (NaN) or broke day close | Fixed: `envNumber`/`envFlag` validate and fall back to the default |
| S7-L3 | Low | `staffAdmin.ts` deleteStaff | `bill_voids.voided_by_uid` has no FK, so an account whose only history is voids could be deleted | Fixed: explicit check in the delete transaction |
| S6-L4 | Low | `qrOrdersAdmin.ts` takeOffTheBill | A partial move dead-ended the cancel | Fixed: the cancel removes the tagged lines that remain |
| S7-L4 | Low | `kitchen.printKot` | Reprints are unlimited, not audited and not marked REPRINT (a duplicate KOT can get food cooked off the bill) | Fixed: the server records the first print (`kot_printed_at`); every later print is marked REPRINT and audited (`kot.reprint`) |
| S7-L5 | Low | `Kitchen.tsx` KotSlip | "Waiter:" prints the guest's name | Fixed: the slip names the waiter, or the source (Guest QR, Counter, Website) |
| S7-L6 | Low | `kitchen.printKot` | Tickets from before #13 reprint with ₹0 rates and a ₹0 total | Fixed: a ticket with no stored rate prints without money |

Verified, no finding:
- #35: a % discount comes off the pre-tax subtotal; the server re-checks
  the amount.
- #44: server and web share the same formula; CGST = SGST.
- #18: refusals on open, move, push, accept, waiter tablet and QR (410).
- #39: the `kot` counter lock is taken last; `UNIQUE (date_key, kot_no)`;
  the migration can be rerun.
- #41: tills reprice from the catalog; order lines keep their accepted
  price.
- #47/#48: move frames carry no money.
- #7: history is FK-protected; a deleted account's tokens fail on the next
  request.
- Lock order is still order → ticket → table → session.

## 12. Final release review (10 Dec 2026)

Scope: the remaining changes in `wt/integrate` before release. Covered:
- the whole-app pass;
- item voids (#71/#77);
- the owner Reports tab (#70) and dashboard (#80);
- QR escalation (#75);
- guest menus without bar items (#78);
- role feeds (#79);
- website ordering switched off (#74);
- the saved till cart (A6);
- smaller UI batches.

### Whole-app pass

**Authorization.** Every callable action checks the role first. The role
sets match the design:
- the owner is read-only;
- the kitchen gets no money (except the printed KOT, section 11);
- waiters use only `waiter.*`;
- staff management is admin-only.

The live feed channels are set on the server from the role at the
handshake. A client cannot subscribe to more.

**Tools.**
- `npm audit` production: 0 in backend, web and db.
- semgrep (7 packs): 22 results, all known false-positive classes; no new
  finding.
- No secrets, local paths or session names in the tree.
- `.gitignore` covers `.env*`, `*.pem` and `*.key`, verified by the
  sec-lows test (c) in a real worktree.

### Findings

| ID | Severity | Location | Issue | Status |
|---|---|---|---|---|
| S8-M1 | Medium | `queries.saveTableSession` | A till could take kitchen-sent or bar items off an open bill with no reason or trace | Fixed (#71, #77): a reduction needs a reason and is audited as `table.item_void`; served quantities (tracked per item, carried by moves) can't be removed |
| S8-M2 | Medium | `websiteOrdersAdmin.setWebsiteOrderStatus` | A paid website order could be cancelled without a reason or audit | Closed by #74: website ordering is off by default (`WEBSITE_ORDERS_ENABLED`), its routes and webhook return 503, and its admin actions are refused. **Reopens if the flag is turned on** |
| S8-L1 | Low | `qrOrdersAdmin.pushQrOrderToBill` | Not audited | Fixed (#73): `qr_order.push` |
| A6-a | Medium | web `Billing.tsx` saved cart | A cart kept after sign-out could be restored onto a new party's bill at the same table | Fixed: it is restored only onto the same open bill; otherwise it is shown as "not restored" and dropped |
| A6-b | Low | web `draftCart.ts` | Saved carts never expired; the login notice showed to any user | Fixed: dropped after the business day; Keep/Discard on sign-out; notice only to the owner of the cart |
| R70-a | Low | `billing.voidBill` | A bill in a month already saved as a PDF could be voided, so the saved report went stale | Fixed: 409 "Month closed". Void and archive share an advisory lock under SERIALIZABLE, tested in both orders |
| R70-b | Low | `lib/monthReport.ts` | Building a big PDF in the server process could slow the tills | Fixed: one build at a time, 5-minute cache for the open month, 10,000-bill cap, "Generated" stamp |
| R75-a | Low | `config.ts` `ORDER_ESCALATE_MIN` | The env value is not validated (Infinity → 500; negative → no delay; decimal → the sweep fails) | Fixed: `escalateMin()` accepts only an integer from 1 to 120 and otherwise falls back to 5 (logged); covered by `config-env.test.ts` |
| R75-b | Info | `qrAdminTables`, `waiter.listTables` | A manager sees a table's pending flag and count before the 5-minute escalation | **Accepted** (manager decision): the till needs it before settling; it carries no items or reference |

### Verified, no finding

- **#70 owner Reports.**
  - Owner-only on every route; month validated on the server and in the
    database.
  - The PDF shows bill number, time, table/source, payment and amount only
    (no customer data).
  - Saved months are insert-only for the app user.
  - `pdfkit` has no production advisories.
- **#75 escalation.**
  - The manager gets a QR order only after `ORDER_ESCALATE_MIN` minutes, in
    SQL and on the feed (a fresh `qr_order.created` is never mirrored); admin
    gets none.
  - The sweep escalates an order once, never an accepted one.
- **#78 guest menus.** No bar items on the QR menu. A bar item ID is refused
  (422) even when sent labelled as food, because the server uses the catalog
  row's kind.
- **#79 feeds.** `user.channels` and `alarms` are display only; the hub
  enforces the channels.
- **#80 owner dashboard.**
  - Today: report roles; 7 days, 30 days and month: owner only.
  - Trend and item analysis are stripped server-side for other roles.
  - Queries are parameterised; chart labels render as text.
- **UI batches** (V17–V20, B3–B10, the self-hosted fonts): no new HTML sink;
  the only one is the QR SVG generated by the app. CSP `font-src 'self'`
  holds.

## 13. Owner's account, escalation and billing fixes: review (14 Dec 2026)

- **Tools.** `npm audit` production: 0 in backend, web and db. semgrep (7
  packs): no new result since section 12.
- **#76 Owner's account.** Only a manager or admin can settle to it, on table
  and direct-sale bills; cashier and cafe get 403. Each settle is audited with its value
  and note. A cancelled one stays in the owner's list.
- **Migrations 021 and 022.** Additive, with rollbacks.

| ID | Severity | Location | Issue | Status |
|---|---|---|---|---|
| E-1 | Low | migration 022 | Every old waiting order would alert the manager at once after the update | Fixed: orders already overdue are marked handled; newer ones still alert |
| M-1 | High | web `Billing.tsx` | A live refresh added the open bill's lines again, so quantities grew (never released) | Fixed: only unsaved additions go back on top |
| M-2 | Low | web `Billing.tsx` | With repeated rounds and a discount, the total on screen could be Rs 1 off the saved bill | Fixed: the screen merges lines as the server does |
