/**
 * Delete a staff account (staffAdmin.deleteStaff). One with no history is
 * deleted; one with any (bills, orders, table sessions, audit entries...) can
 * only be deactivated, so tax and audit records stay intact. Never yourself,
 * never the last active admin. Admin only, audited.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setIdentityProvider } from "../src/lib/cognitoAuth";
import { localIdentityProvider } from "../src/server/localIdentity";

setIdentityProvider(localIdentityProvider); // as the server installs it

let pool: Awaited<ReturnType<typeof getPool>>;
let admin: { role: string; uid: string };
async function del(who: { role: string; uid: string }, uid: string) {
  const res: any = await (CALLABLE_MODULES as any).staffAdmin(fakeEvent({ role: who.role, uid: who.uid, action: "deleteStaff", body: { uid } }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  admin = { role: "admin", uid: await seedUser(pool, "admin", "boss") };
});

test("a staff account with no history is deleted, with its login, and audited", async () => {
  const uid = await seedUser(pool, "waiter", "newbie");
  const r = await del(admin, uid);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await pool.query("SELECT 1 FROM users WHERE uid=$1", [uid])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM user_credentials WHERE uid=$1", [uid])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='staff.delete' AND entity_id=$1", [uid])).rowCount, 1);
});

test("a staff account with history is refused: deactivate instead", async () => {
  const uid = await seedUser(pool, "billing", "cashier");
  const t = await seedTable(pool, "T1");
  await pool.query("INSERT INTO table_sessions (id, table_id, table_no, opened_by_uid) VALUES ('s1',$1,'T1',$2)", [t, uid]);
  const r = await del(admin, uid);
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /history.*deactivate/i);
  assert.equal((await pool.query("SELECT 1 FROM users WHERE uid=$1", [uid])).rowCount, 1);

  const auditor = await seedUser(pool, "manager", "mgr");
  await pool.query("INSERT INTO audit_log (actor_uid, action, entity_type, entity_id) VALUES ($1,'x','y','z')", [auditor]);
  assert.equal((await del(admin, auditor)).status, 409);
});

/* #55: bill_voids.voided_by_uid has no foreign key, so it is checked by name. */
test("a manager whose only history is voiding a bill is refused too", async () => {
  const mgr = await seedUser(pool, "manager", "voider");
  const item = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Dosa", price: 100 });
  const cashier = await seedUser(pool, "billing", "till");
  const bill: any = await (CALLABLE_MODULES as any).billing(fakeEvent({ role: "billing", uid: cashier, action: "createBill", body: { type: "FOOD", items: [{ item_id: item, qty: 1 }], payment_method: "Cash" } }));
  const b = JSON.parse(bill.body);
  await pool.query("INSERT INTO bill_voids (bill_id, bill_no, grand_total, date_key, reason, voided_by_uid) VALUES ($1,$2,100,'2026-12-06','wrong item',$3)", [b.id, b.bill_no, mgr]);
  const r = await del(admin, mgr);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(r.body.error.message, /history.*deactivate/i);
  assert.equal((await pool.query("SELECT 1 FROM users WHERE uid=$1", [mgr])).rowCount, 1);
});

test("never yourself, never the last active admin, and admins only", async () => {
  assert.equal((await del(admin, admin.uid)).status, 409);
  const other = await seedUser(pool, "admin", "boss2");
  await pool.query("UPDATE users SET status='inactive' WHERE uid=$1", [admin.uid]);
  assert.equal((await del({ role: "admin", uid: other }, admin.uid)).status, 200, "an inactive admin can go");
  const third = await seedUser(pool, "admin", "boss3");
  const victim = await seedUser(pool, "waiter", "w");
  for (const role of ["manager", "owner", "billing"]) {
    assert.equal((await del({ role, uid: await seedUser(pool, role) }, victim)).status, 403, role);
  }
  // With other signed out of service, third is the last active admin.
  await pool.query("UPDATE users SET status='inactive' WHERE uid=$1", [other]);
  const last = await del({ role: "admin", uid: other }, third);
  assert.equal(last.status, 409);
  assert.match(last.body.error.message, /admin/i);
});
