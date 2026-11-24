# Load testing

Tools behind the measurements in
[`CLOUD_CAPACITY_AND_DEPLOYMENT.md`](../CLOUD_CAPACITY_AND_DEPLOYMENT.md).
Raw results are in [`results/`](results/).

**Use a disposable test cluster only.** These scripts create a database of
synthetic bills and sign in with local test accounts. Never point them at the
restaurant's database or a live server. The results in this folder were
measured on one Windows laptop (app, database and load generator together);
they are not a substitute for the cloud acceptance test.

## Rebuilding the synthetic database (`posdb_load`)

About 3.2 GB per year of history at 5,000 orders/day; 2 years (3.66 million
bills) took 6.4 GB. Generation runs for hours.

1. A local PostgreSQL 16 test cluster with the `pos_app` role (see
   `DEPLOYMENT_GUIDE.md` §3), `pg_trgm` available, and ideally the same settings
   as a small managed database: `shared_buffers` 1GB, `effective_cache_size`
   3GB, `random_page_cost` 1.1, `work_mem` 16MB, and `pg_stat_statements` in
   `shared_preload_libraries` (the load runs read it).
2. Create the database and schema (migrations 001–004, 006–010; 005 is
   Supabase-only), copy the six local test accounts from the cluster's `posdb`
   if it has them, and add 40 tables:

   ```bash
   export POS_LOAD_SERVER_URL=postgres://postgres@127.0.0.1:<port>/
   node docs/audit/load-test/setup-loaddb.cjs pos/aws/backend pos/aws/db/migrations
   ```

3. Load the menu into `posdb_load` as `pos_app`
   (`DATABASE_URL=postgres://pos_app:<password>@127.0.0.1:<port>/posdb_load`):
   `node pos/aws/db/scripts/seed-menu.mjs` and `node pos/aws/db/scripts/seed-cafe.mjs`.
   The seeds have no bar list, so add a few bar items (Menu → Bar on a server
   pointed at this database) or the history will contain no bar bills.
4. Generate history, oldest day first. Days already present are skipped, so it
   can be resumed:

   ```bash
   node docs/audit/load-test/gen-history.cjs pos/aws/backend docs/audit/load-test/loadgen.sql 2024-11-23 730 5000
   ```

   It stops by itself when drive C: falls below 12 GB free.
5. Check it: `POS_LOAD_DATABASE_URL=postgres://postgres@127.0.0.1:<port>/posdb_load node docs/audit/load-test/load-integrity.cjs`

## Running a load test

1. Build and start the server against `posdb_load` on port 8081 (`DB_POOL_MAX=20`,
   `NODE_ENV=production`). For capacity runs raise the `RATE_*` limits, since
   every virtual user comes from one address; test the limits themselves at
   their defaults.
2. `bash docs/audit/load-test/run-scenario.sh <sessions> <seconds> <label> <thinkScale>`
   (thinkScale 1 = realistic pace, 0.1 = ten times faster). It samples CPU and
   memory with `sampler.ps1` (Windows) and records `pg_stat_statements`.
   Run `heartbeat.cjs` alongside it to detect pauses of the machine itself;
   `gaps.cjs` lists pauses in the sampler output.
3. Single-request timings: `node docs/audit/load-test/bench-reads.mjs <label>`.
4. Accuracy against reference SQL: `verify-search.ts`, `verify-dashboard.ts`,
   `verify-rare-phone.ts` (see each file's header).
5. After the runs, `load-integrity.cjs` again: no duplicate or missing bill
   numbers, no arithmetic errors.

`run-scenario.sh`, `setup-loaddb.cjs` and `gen-history.cjs` default to the
audit's local cluster on `127.0.0.1:55432`; set `POS_LOAD_SERVER_URL` (and edit
the URL at the top of `run-scenario.sh`) for another local cluster.
