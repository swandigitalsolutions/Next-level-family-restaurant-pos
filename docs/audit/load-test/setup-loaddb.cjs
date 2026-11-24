// Create the isolated synthetic load database (posdb_load) and its schema.
// node setup-loaddb.cjs <backendDir> <migrationsDir>
//   POS_LOAD_SERVER_URL  superuser URL of the LOCAL test cluster, without a
//                        database name; default postgres://postgres@127.0.0.1:55432/
// Applies migrations 001–004 and 006–010 one statement at a time (as `psql -f`
// does; 008 and 009 cannot run inside a transaction). 005 is Supabase-only.
// Copies the six local test accounts from that cluster's posdb, if present,
// and adds 40 tables L1..L40.
const { Client } = require(process.argv[2] + "/node_modules/pg");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const mig = process.argv[3];
const root = (process.env.POS_LOAD_SERVER_URL || "postgres://postgres@127.0.0.1:55432/").replace(/\/?$/, "/");
const APPLY = path.join(__dirname, "apply-migration.cjs");
const TEST_ACCOUNTS = ["admin", "manager", "owner", "cashier", "cook", "cafe"];

(async () => {
  const c = new Client(root + "postgres");
  await c.connect();
  if (!(await c.query("select 1 from pg_database where datname='posdb_load'")).rowCount) await c.query("create database posdb_load");
  await c.end();

  const d = new Client(root + "posdb_load");
  await d.connect();
  if (!(await d.query("select to_regclass('public.bills') t")).rows[0].t) {
    const files = fs.readdirSync(mig).filter((f) => /^\d{3}_.*\.sql$/.test(f) && !f.startsWith("005_")).sort();
    for (const f of files) {
      execFileSync(process.execPath, [APPLY, process.argv[2], root + "posdb_load", path.join(mig, f)], { stdio: "inherit" });
      console.log("applied", f);
    }
  }

  const src = new Client(root + "posdb");
  try {
    await src.connect();
    const users = (await src.query("select * from users where username = any($1)", [TEST_ACCOUNTS])).rows;
    const creds = (await src.query("select c.* from user_credentials c join users u on u.uid = c.uid where u.username = any($1)", [TEST_ACCOUNTS])).rows;
    for (const u of users) await d.query("insert into users (uid,username,username_lower,full_name,role,status) values ($1,$2,$3,$4,$5,'active') on conflict (uid) do nothing", [u.uid, u.username, u.username_lower, u.full_name, u.role]);
    for (const x of creds) await d.query("insert into user_credentials (uid,username_lower,password_hash) values ($1,$2,$3) on conflict (uid) do nothing", [x.uid, x.username_lower, x.password_hash]);
    console.log("test accounts copied:", users.length);
  } catch (e) {
    console.log("no posdb to copy test accounts from (" + e.message + "); create them before running loadtest.mjs");
  } finally {
    await src.end().catch(() => {});
  }
  for (let i = 1; i <= 40; i++) {
    await d.query("insert into restaurant_tables (id,table_no,seats,qr_token) select $1,$2,4,md5(random()::text) where not exists (select 1 from restaurant_tables where table_no=$2)", ["tbl_l" + i, "L" + i]);
  }
  console.log("tables", (await d.query("select count(*) from restaurant_tables")).rows[0].count);
  await d.end();
})().catch((e) => {
  console.error("FAILED", e.message);
  process.exit(1);
});
