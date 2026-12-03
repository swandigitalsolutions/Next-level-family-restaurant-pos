import "./_env";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, before, after } from "node:test";
import { Pool } from "pg";
import { resetDb, seedUser, seedTable } from "./_helpers";

/**
 * Security R12 (FEAT-W): migration 013 keeps every lockdown that came before
 * it, enforces the waiter CHECKs, and rolls back cleanly - or refuses to while
 * waiter data exists. Runs against a test database at 013.
 */
const adminUrl = process.env.TEST_ADMIN_DATABASE_URL || process.env.DATABASE_URL!;
const appUrl = process.env.TEST_APP_DATABASE_URL || (() => {
  const u = new URL(adminUrl); u.username = "pos_app"; u.password = "dev"; return u.toString();
})();
const admin = new Pool({ connectionString: adminUrl, max: 1, allowExitOnIdle: true });
const app = new Pool({ connectionString: appUrl, max: 1, allowExitOnIdle: true });
const MIG = join(__dirname, "../../db/migrations");
const sql = (p: string) => readFileSync(join(MIG, p), "utf8");
let skip: string | false = false;

before(async () => {
  try {
    if ((await app.query("SELECT current_user AS u")).rows[0].u !== "pos_app") skip = "not pos_app";
  } catch (e: any) { skip = `cannot log in as pos_app (${e.message})`; }
});
after(async () => { await admin.end(); await app.end(); });

const code = async (pool: Pool, q: string, params: unknown[] = []) => {
  try { await pool.query(q, params); return "ok"; } catch (e: any) { return e.code as string; }
};

test("as pos_app, bills stay append-only and the schema stays out of reach after 013", async (t) => {
  if (skip) return t.skip(skip);
  await resetDb();
  assert.equal(await code(app, "UPDATE bills SET grand_total = 0"), "42501");
  assert.equal(await code(app, "DELETE FROM bills"), "42501");
  assert.equal(await code(app, "ALTER TABLE qr_orders ADD COLUMN x int"), "42501");
  assert.equal(await code(app, "ALTER TABLE qr_orders DROP CONSTRAINT qr_orders_waiter_origin_check"), "42501");
  assert.equal(await code(app, "UPDATE counters SET value=value WHERE name='waiterOrder'"), "ok", "the app advances counters as before");
  const ledger = (await admin.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS x")).rows[0].x;
  if (ledger) assert.equal(await code(app, "UPDATE schema_migrations SET name=name"), "42501");
});

test("as pos_app, the waiter columns can be written - the feature runs as the app role", async (t) => {
  if (skip) return t.skip(skip);
  await resetDb();
  const pool = admin;
  const w = await seedUser(pool as any, "waiter", "waiter1");
  const tbl = await seedTable(pool as any, "T1");
  const ins = `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, status, subtotal, tax, grand_total, date_key, items, origin, waiter_uid, waiter_username)
               VALUES ('ref1','WTR-000001',$1,'T1','NEW',0,0,0,'2026-12-02','[]','waiter',$2,'waiter1')`;
  assert.equal(await code(app, ins, [tbl, w]), "ok");
  assert.equal(await code(app, "UPDATE qr_orders SET status='REJECTED', reject_reason='x', rejected_by_uid=$1, rejected_at=now() WHERE public_ref='ref1'", [w]), "ok");
});

test("the 013 CHECKs: a waiter order names its waiter, a rejected order its reason; a role outside the list is refused", async () => {
  await resetDb();
  const w = await seedUser(admin as any, "waiter", "waiter1");
  const tbl = await seedTable(admin as any, "T1");
  const base = `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, status, subtotal, tax, grand_total, date_key, items, origin, waiter_uid)
                VALUES ($1,'N',$2,'T1',$3,0,0,0,'2026-12-02','[]',$4,$5)`;
  assert.equal(await code(admin, base, ["a", tbl, "NEW", "waiter", null]), "23514", "waiter order without a waiter");
  assert.equal(await code(admin, base, ["b", tbl, "NEW", "guest", w]), "23514", "guest order with a waiter");
  assert.equal(await code(admin, base, ["c", tbl, "REJECTED", "waiter", w]), "23514", "rejected without a reason");
  assert.equal(await code(admin, base, ["d", tbl, "NEW", "other", null]), "23514", "unknown origin");
  assert.equal(await code(admin, "INSERT INTO users (uid, username, username_lower, role) VALUES ('u_x','x','x','captain')"), "23514");
});

test("rollback restores the 012 schema, and 013 re-applies; with waiter data it refuses and changes nothing", async () => {
  await resetDb();
  const client = await admin.connect();
  const cols = async () => (await client.query("SELECT column_name FROM information_schema.columns WHERE table_name='qr_orders' AND column_name IN ('origin','waiter_uid','reject_reason','resubmitted_from') ORDER BY 1")).rows.map((r) => r.column_name);
  try {
    // DDL is transactional in Postgres: try it all, then put the test database back.
    await client.query("BEGIN");
    await client.query(sql("rollback/013_waiter_orders.down.sql"));
    assert.deepEqual(await cols(), []);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM counters WHERE name='waiterOrder'")).rows[0].n, 0);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='kitchen_tickets' AND column_name='ordered_by_username'")).rows[0].n, 0);
    await client.query(sql("013_waiter_orders.sql"));
    assert.deepEqual(await cols(), ["origin", "reject_reason", "resubmitted_from", "waiter_uid"]);
    await client.query("ROLLBACK");

    await client.query("INSERT INTO users (uid, username, username_lower, role) VALUES ('u_w','waiter1','waiter1','waiter')");
    await client.query("BEGIN");
    await assert.rejects(client.query(sql("rollback/013_waiter_orders.down.sql")), /waiter/);
    await client.query("ROLLBACK");
    assert.deepEqual(await cols(), ["origin", "reject_reason", "resubmitted_from", "waiter_uid"]);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
});
