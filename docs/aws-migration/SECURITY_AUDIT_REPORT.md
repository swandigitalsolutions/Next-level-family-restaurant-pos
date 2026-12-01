# Security audit report: Next Level Family Restaurant POS (AWS migration)

_Agent 4 (Cybersecurity Engineer), branch `sec/audit`, 30 Nov 2026. Plan and
method: [SECURITY_AUDIT_PLAN.md](SECURITY_AUDIT_PLAN.md). All testing was
local: PostgreSQL 16 in container `sec-pg`, the server on `127.0.0.1:18434`,
the app connected as `pos_app`. No external system was touched._

## 1. Summary

| Severity | Found | Fixed on this branch | Open (with owner) |
|---|---|---|---|
| Critical | 0 | – | – |
| High | 1 | 1 (SEC-H1) | 0 |
| Medium | 7 | 4 (T-03, T-01, SEC-M1, SEC-M5) | 3 (SEC-M2 scheduled after the realtime merge; SEC-M3 infra; SEC-M4 business backlog) |
| Low | 16 | 9 (T-02, T-08, T-14, SEC-L1, SEC-L2, SEC-L4, SEC-L10, SEC-L11, SEC-L13) | 7 (accepted or recommended, see the table) |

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
message): assigned to the Security agent, to start after the Migration agent's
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

## 7. SEC-04 AWS infrastructure review

Pending: assigned separately.

## 8. Container image scan

Pending: assigned separately.
