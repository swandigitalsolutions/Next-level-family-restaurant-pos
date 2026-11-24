# Verification tools

Checks that drive a **local** POS server and database the way staff and guests
do. They were used for the November 2026 audit and should be run again before
every release and after every deployment change. They write test orders,
bills and staff accounts, so they refuse non-local addresses unless
`POS_ALLOW_REMOTE=1` is set for a disposable test server. Never run them
against the restaurant's live system.

| Tool | What it proves |
|---|---|
| `workflow.mjs` | 64 end-to-end checks over the API: sign-in, roles, billing, tables, QR ordering, kitchen, cancellations, dashboard and CSV totals, sessions |
| `live-security.mjs` | Sign-in lockout hits only the person guessing; unknown user and wrong password look the same; QR guests see only their own orders |
| `cancel.mjs` | Cancelling a QR order clears the kitchen ticket; food already handed over cannot be cancelled unbilled |
| `db-integrity.cjs` | As `pos_app`: bills and the audit log cannot be changed; gap-free bill numbers; every bill adds up; no taxed food or cafe bills; no negative stock |
| `reconnect-live.mjs` | Real browser: kitchen and reception recover after a network outage, a server restart, flapping, and (optionally) PostgreSQL going down, with one alert per missed order and no duplicates |
| `install-check.mjs` | A fresh install on a throwaway database: migrations, rollbacks, re-runs, menu load, first admin, startup, sign-in, live connection |
| `../security/history-scan.cjs` | Before publishing history: secrets, sensitive files, known secrets and forbidden terms in every file version and commit message |

Load and capacity tools are in [`docs/audit/load-test`](../../../docs/audit/load-test/README.md).

## Setup

1. Copy `dev-logins.example.json` to `dev-logins.json` (git-ignored) and fill in
   the passwords of the six local test accounts (`admin`, `manager`, `owner`,
   `cashier`, `cook`, `cafe`). Or set `POS_DEV_LOGINS` to the same JSON.
2. Build: `npm run build` in `pos/aws/backend` and in `pos/web`.
3. For the API tools, start a server on `POS_BASE_URL` (default
   `http://127.0.0.1:8080`) against a local development database that has those
   accounts, a few bar items, tables `T5`, `T7` and `T8`, and no open kitchen
   ticket for `T5`.

| Variable | Used by | Example |
|---|---|---|
| `POS_BASE_URL` | API tools, reconnect | `http://127.0.0.1:8080` |
| `POS_APP_DATABASE_URL` | db-integrity, reconnect | `postgres://pos_app:<password>@127.0.0.1:<port>/posdb` |
| `POS_ADMIN_DATABASE_URL` | reconnect | `postgres://postgres@127.0.0.1:<port>/posdb` |
| `POS_ADMIN_SERVER_URL`, `POS_APP_PASSWORD` | install-check | `postgres://postgres@127.0.0.1:<port>/postgres`, the `pos_app` password |
| `POS_PG_CTL`, `POS_PG_DATA`, `POS_PG_LOG` | reconnect (optional database-down section) | path to `pg_ctl`, the cluster's data folder, a log file |
| `POS_BROWSER_CHANNEL` | reconnect | `msedge` to use the installed Edge instead of Playwright's Chromium |

Sign-in lockouts persist in `auth_throttle`; clear it between tools that sign in
repeatedly (`DELETE FROM auth_throttle;` as the database owner, on the test
database only).

## Running

From the repository root:

```bash
node pos/tools/verify/workflow.mjs
node pos/tools/verify/live-security.mjs
node pos/tools/verify/cancel.mjs
node pos/tools/verify/db-integrity.cjs
node pos/tools/verify/install-check.mjs          # no server needed; uses its own port 8082
node pos/tools/verify/reconnect-live.mjs         # stop the API server first: it runs its own
POS_SCAN_FORBIDDEN="term one,term two" node pos/tools/security/history-scan.cjs . "HEAD ^origin/main"
```

Each prints `PASS`/`FAIL` lines and exits non-zero on a failure. Set `OUT=<file>`
to also save JSON results (workflow, live-security).
