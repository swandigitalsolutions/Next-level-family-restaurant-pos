const { Client } = require(process.argv[2] + "/node_modules/pg");
const fs = require("fs"), path = require("path");
const mig = process.argv[3], root = "postgres://postgres@127.0.0.1:55432/";
(async () => {
  let c = new Client(root + "postgres"); await c.connect();
  if (!(await c.query("select 1 from pg_database where datname='posdb_load'")).rowCount) await c.query("create database posdb_load");
  await c.end();
  const d = new Client(root + "posdb_load"); await d.connect();
  if (!(await d.query("select to_regclass('public.bills') t")).rows[0].t)
    for (const f of fs.readdirSync(mig).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort()) { await d.query(fs.readFileSync(path.join(mig, f), "utf8")); console.log("applied", f); }
  // copy the six local test accounts (same local passwords as posdb)
  const src = new Client(root + "posdb"); await src.connect();
  const users = (await src.query("select * from users where username in ('admin','manager','owner','cashier','cook','cafe')")).rows;
  const creds = (await src.query("select c.* from user_credentials c join users u on u.uid=c.uid where u.username in ('admin','manager','owner','cashier','cook','cafe')")).rows;
  await src.end();
  for (const u of users) await d.query("insert into users (uid,username,username_lower,full_name,role,status) values ($1,$2,$3,$4,$5,'active') on conflict (uid) do nothing", [u.uid, u.username, u.username_lower, u.full_name, u.role]);
  for (const x of creds) await d.query("insert into user_credentials (uid,username_lower,password_hash) values ($1,$2,$3) on conflict (uid) do nothing", [x.uid, x.username_lower, x.password_hash]);
  for (let i = 1; i <= 40; i++) await d.query("insert into restaurant_tables (id,table_no,seats,qr_token) select $1,$2,4,md5(random()::text) where not exists (select 1 from restaurant_tables where table_no=$2)", ["tbl_l" + i, "L" + i]);
  console.log("users", users.length, "tables", (await d.query("select count(*) from restaurant_tables")).rows[0].count);
  await d.end();
})().catch((e) => { console.error("FAILED", e.message); process.exit(1); });
