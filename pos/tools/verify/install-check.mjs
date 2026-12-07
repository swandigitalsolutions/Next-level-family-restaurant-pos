/**
 * A fresh install, end to end, on a throwaway database:
 *   1. apply migrations 001–004 and 006–019 the way DEPLOYMENT_GUIDE.md does
 *      (one statement at a time, as `psql -f` would), roll back 019..006,
 *      re-apply, re-run, and compare the schema each time;
 *   2. load the menu with the documented seed scripts, create the first admin
 *      with a random password nobody sees (guide §7.1), start the built server
 *      and use it once: app, photos, sign-in, menu, dashboard, live connection.
 * The database is dropped at the end (POS_KEEP_CHECK_DB=1 keeps it).
 *
 *   POS_ADMIN_SERVER_URL  superuser connection to the local cluster's
 *                         `postgres` database, e.g. postgres://postgres@127.0.0.1:5432/postgres
 *   POS_APP_PASSWORD      password of the existing pos_app role on that cluster
 *   POS_CHECK_PORT        optional, default 8082
 * Needs `npm run build` in pos/aws/backend and pos/web first.
 */
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { REPO, BACKEND, dbUrl, requireBackend } from "./config.mjs";

const { Client } = requireBackend("pg");
const { generatePasswordHash } = requireBackend(join(BACKEND, "dist/lib/werkzeugHash"));
const SERVER = dbUrl("POS_ADMIN_SERVER_URL");
const APP_PW = process.env.POS_APP_PASSWORD;
if (!APP_PW) throw new Error("Set POS_APP_PASSWORD (the pos_app role's password on the local cluster).");
const PORT = process.env.POS_CHECK_PORT || "8082";
const BASE = `http://127.0.0.1:${PORT}`;
const DB = "posdb_install_check";
const MIG = join(REPO, "pos/aws/db/migrations");
const APPLY = join(REPO, "docs/audit/load-test/apply-migration.cjs");
const ORDER = ["001_init", "002_privileges", "003_signout", "004_bill_voids", "006_kitchen_ticket_cancelled",
  "007_qr_guest_session", "008_fk_indexes", "009_phone_search_index", "010_stats_day_cache", "011_qr_order_retry_key",
  "012_revoke_schema_migrations", "013_waiter_orders", "014_bill_round_off", "015_counter_kot", "016_table_archive", "017_table_session_version", "018_kot_number", "019_session_updated_at"];

const serverUrl = new URL(SERVER);
const urlFor = (db, user, pw) => {
  const u = new URL(SERVER);
  u.pathname = "/" + db;
  if (user) { u.username = user; u.password = pw ? encodeURIComponent(pw) : ""; }
  return u.toString();
};
const ADMIN_DB = urlFor(DB);
const APP_DB = urlFor(DB, "pos_app", APP_PW);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
};
async function q(url, sql, params) {
  const c = new Client(url);
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
}
const apply = (file) => execFileSync(process.execPath, [APPLY, BACKEND, ADMIN_DB, file], { stdio: "pipe" });
const schema = async () => (await q(ADMIN_DB, `SELECT
  (SELECT count(*) FROM pg_tables WHERE schemaname='public')::int AS tables,
  (SELECT count(*) FROM pg_indexes WHERE schemaname='public')::int AS indexes,
  (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE NOT i.indisvalid)::int AS invalid`))[0];

console.log(`--- 1. migrations on ${DB} (${serverUrl.host})`);
const role = await q(SERVER, "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='pos_app'");
check("pos_app role exists and is not a superuser", role.length === 1 && !role[0].rolsuper && !role[0].rolbypassrls);
await q(SERVER, `DROP DATABASE IF EXISTS ${DB}`);
await q(SERVER, `CREATE DATABASE ${DB}`);
let server;
try {
  for (const m of ORDER) apply(join(MIG, `${m}.sql`));
  const first = await schema();
  check("all migrations apply; no invalid index", first.invalid === 0, JSON.stringify(first));
  // Every migration with a rollback (006 onwards), newest first.
  for (const m of ORDER.slice(4).reverse()) apply(join(MIG, "rollback", `${m}.down.sql`));
  const rolled = await schema();
  check("rollbacks 019..006 apply", rolled.tables < first.tables, JSON.stringify(rolled));
  for (const m of ORDER.slice(4)) apply(join(MIG, `${m}.sql`));
  for (const m of ORDER.slice(1)) apply(join(MIG, `${m}.sql`)); // 002–019 are safe to re-run; 001 is not, by design
  const again = await schema();
  check("re-applied and re-run: same schema as the first build", JSON.stringify(again) === JSON.stringify(first), JSON.stringify(again));
  const priv = (await q(ADMIN_DB, `SELECT has_table_privilege('pos_app','bills','UPDATE') u, has_table_privilege('pos_app','bills','DELETE') d`))[0];
  check("pos_app cannot update or delete bills", !priv.u && !priv.d);

  console.log("--- 2. documented install and first start");
  for (const script of ["seed-menu.mjs", "seed-cafe.mjs"]) {
    try {
      execFileSync(process.execPath, [`scripts/${script}`], { cwd: join(REPO, "pos/aws/db"), env: { ...process.env, DATABASE_URL: APP_DB }, stdio: "pipe" });
      check(`menu load: ${script}`, true);
    } catch (e) {
      check(`menu load: ${script}`, false, String(e.stderr || e.message).slice(0, 200));
    }
  }
  const adminPw = randomBytes(18).toString("base64url");
  await q(ADMIN_DB, `INSERT INTO users(uid,username,username_lower,full_name,role,status)
    VALUES ('u_'||gen_random_uuid(),'admin','admin','Owner','admin','active')`);
  await q(ADMIN_DB, `INSERT INTO user_credentials(uid,username_lower,password_hash)
    SELECT uid,username_lower,$1 FROM users WHERE username_lower='admin'`, [generatePasswordHash(adminPw)]);
  const counts = await q(ADMIN_DB, "SELECT kind, count(*)::int n FROM catalog GROUP BY kind ORDER BY kind");
  check("menu present", counts.some((r) => r.kind === "food" && r.n > 100), JSON.stringify(counts));

  server = spawn(process.execPath, ["dist/server/index.js"], {
    cwd: BACKEND,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", PORT, DB_POOL_MAX: "20", DATABASE_URL: APP_DB, JWT_SECRET: randomBytes(48).toString("base64"), STATIC_DIR: "../../web/dist" },
  });
  let stderr = "";
  server.stderr.on("data", (d) => (stderr += d));
  const t0 = Date.now();
  let up = false;
  for (let i = 0; i < 300 && !up; i++) {
    try { up = (await fetch(`${BASE}/api/health`)).ok; } catch { /* starting */ }
    if (!up) await sleep(100);
  }
  check("server starts and reports the database up (30 s allowed)", up, `${Date.now() - t0} ms`);
  const page = await fetch(`${BASE}/`);
  check("serves the React app", page.ok && (await page.text()).includes('<div id="root">'));
  const photo = (await q(ADMIN_DB, "SELECT image_path FROM catalog WHERE image_path IS NOT NULL LIMIT 1"))[0]?.image_path;
  check("serves dish photos", photo ? (await fetch(`${BASE}${photo}`)).ok : false, photo || "no photo path");
  const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: adminPw }) });
  const { token } = await login.json();
  check("first admin signs in", login.ok && Boolean(token));
  const callable = async (mod, action, body = {}) => {
    const r = await fetch(`${BASE}/api/callable/${mod}/${action}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return r.status;
  };
  check("menu reaches the till", (await callable("queries", "listCatalogItems", { kind: "food" })) === 200);
  check("dashboard loads", (await callable("queries", "dashboard")) === 200);
  const greeting = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => { ws.close(); resolve(null); }, 5000);
    ws.onmessage = (e) => { clearTimeout(timer); ws.close(); resolve(JSON.parse(e.data)); };
  });
  check("live connection greets with its channels", greeting?.type === "connected", JSON.stringify(greeting?.channels));
  const dead = new Promise((r) => server.once("exit", r));
  server.kill();
  await dead;
  server = null;
  check("no errors on the server's error stream", stderr.trim() === "", stderr.slice(0, 200));
} finally {
  if (server) server.kill();
  if (process.env.POS_KEEP_CHECK_DB !== "1") await q(SERVER, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
}
const failed = results.filter((r) => !r).length;
console.log(`TOTAL ${results.length}: PASS ${results.length - failed} FAIL ${failed}`);
process.exit(failed ? 1 : 0);
