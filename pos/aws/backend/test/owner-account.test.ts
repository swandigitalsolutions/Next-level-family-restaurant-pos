import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { gstFor, monthReport, billsTotal, salesFor } from "../src/lib/monthReport";
import { ownerDashboard } from "../src/lib/ownerDashboard";
import { today } from "../src/lib/days";

/**
 * #76 Owner's account: a table or direct-sale bill a manager or admin
 * settles as "not charged". A normal numbered bill with its items at full price (the value),
 * paid ₹0 with no GST; out of every sales figure and shown on its own line;
 * the items still count as made. Audited; the owner gets a badge and a list.
 */
const uids: Record<string, string> = {};
async function call(module: string, action: string, role: string, body: unknown) {
  uids[role] ??= await seedUser(await getPool(), role, `${role}1`);
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role, uid: uids[role], username: `${role}1`, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}
let dosa: string;
beforeEach(async () => {
  await resetDb();
  for (const k of Object.keys(uids)) delete uids[k];
  const pool = await getPool();
  dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Dosa", price: 200, stockQty: 10 });
});
async function tableWithDosa(qty = 2) {
  const tbl = await seedTable(await getPool(), `T${Math.random().toString(36).slice(2, 7)}`);
  const s = (await call("billing", "openTable", "billing", { table_id: tbl })).body.session;
  assert.equal((await call("queries", "saveTableSession", "billing", { id: s.id, version: 0, items: [{ item_kind: "food", item_id: dosa, qty }] })).status, 200);
  return s.id as string;
}
const settleOwner = async (role: string, note?: string) =>
  call("billing", "settleTable", role, { session_id: await tableWithDosa(), payment_method: "OWNER", gst_percent: 5, discount: 30, note });

test("only a manager or admin may settle to the owner's account; billing and cafe get 403", async () => {
  assert.equal((await settleOwner("billing")).status, 403);
  assert.equal((await call("billing", "createBill", "billing", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }], payment_method: "OWNER" })).status, 403);
  assert.equal((await (await getPool()).query("SELECT 1 FROM bills")).rowCount, 0);
  assert.equal((await call("billing", "createBill", "cafe_billing", { type: "CAFE", items: [], payment_method: "OWNER" })).status, 403);
  assert.equal((await call("billing", "createBill", "manager", { type: "CAFE", items: [], payment_method: "OWNER" })).status, 422);
  for (const role of ["manager", "admin"]) assert.equal((await settleOwner(role)).status, 200, role);
});

test("a direct sale to the owner's account: full value, paid ₹0, audited, listed, and still cooked", async () => {
  const pool = await getPool();
  const r = await call("billing", "createBill", "manager", { type: "FOOD", items: [{ item_id: dosa, qty: 2 }], payment_method: "OWNER", discount: 30, gst_percent: 5, note: "Parcel for owner" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [b] = (await pool.query("SELECT * FROM bills")).rows;
  assert.deepEqual([b.payment_method, Number(b.subtotal), Number(b.discount), Number(b.tax), Number(b.round_off), Number(b.grand_total), b.note], ["OWNER", 400, 0, 0, 0, 0, "Parcel for owner"]);
  assert.equal((await pool.query("SELECT details FROM audit_log WHERE action='owner_account.settle'")).rows[0].details.value, 400);
  assert.equal((await pool.query("SELECT 1 FROM kitchen_tickets WHERE source_id=$1", [b.id])).rowCount, 1);
  assert.deepEqual((await call("reports", "ownerAccount", "owner", { month: today().slice(0, 7) })).body.total, { bills: 1, value: 400 });
});

test("a numbered bill: full item value, paid ₹0, no GST or discount; who and the note recorded; audited; stock taken", async () => {
  const pool = await getPool();
  const res = await settleOwner("manager", "  Owner's family dinner  ");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.grand_total, 0);
  const [b] = (await pool.query("SELECT * FROM bills")).rows;
  assert.match(b.bill_no, /^FOOD-\d+$/);
  assert.deepEqual([b.payment_method, Number(b.subtotal), Number(b.discount), Number(b.tax), Number(b.grand_total)], ["OWNER", 400, 0, 0, 0]);
  assert.equal(b.note, "Owner's family dinner");
  assert.equal(b.created_by_uid, uids.manager);
  const [a] = (await pool.query("SELECT * FROM audit_log WHERE action = 'owner_account.settle'")).rows;
  assert.deepEqual([a.actor_username, a.details.bill_nos, a.details.value, a.details.note], ["manager1", [b.bill_no], 400, "Owner's family dinner"]);
  assert.equal(Number((await pool.query("SELECT stock_qty FROM catalog WHERE id=$1", [dosa])).rows[0].stock_qty), 8);
  // A note past 200 characters is refused, not cut.
  assert.equal((await settleOwner("manager", "x".repeat(201))).status, 422);
});

test("out of every sales figure, on its own line; items still count as made", async () => {
  const pool = await getPool();
  await settleOwner("manager");
  assert.equal((await call("billing", "settleTable", "billing", { session_id: await tableWithDosa(1), payment_method: "Cash", gst_percent: 0 })).status, 200);
  const day = today(), month = day.slice(0, 7);
  const s = await salesFor(pool, day, day);
  assert.deepEqual([s.totals.bills, s.totals.gross, s.totals.net], [1, 200, 200]);
  assert.deepEqual(s.by_payment.map((p) => p.key), ["Cash"]);
  assert.equal((await gstFor(pool, day, day)).bills, 1);
  const r = await monthReport(pool, month);
  assert.deepEqual(r.owner_account, { bills: 1, value: 400 });
  assert.equal(billsTotal(r.owner_account), "1 bill, Rs 400.00"); // the PDF's line: "1 bill", not "1 bills"
  assert.equal(r.bills.length, 1);
  assert.deepEqual(r.top_items.map((i) => [i.name, i.qty]), [["Dosa", 3]]);
  const d = await ownerDashboard(pool, "today", day);
  assert.deepEqual([d.kpis.now.bills, d.kpis.now.net], [1, 200]);
  assert.deepEqual(d.owner_account, { bills: 1, value: 400 });
  assert.deepEqual(d.top_items.map((i) => [i.name, i.qty]), [["Dosa", 3]]);
});

test("the owner's list and unread badge; a void follows the normal rules", async () => {
  const pool = await getPool();
  await settleOwner("admin", "Tasting");
  await pool.query("UPDATE users SET full_name = 'Admin Demo' WHERE username = 'admin1'"); // #4: the staff's name, not the login
  const unread = async () => (await call("reports", "ownerAccountUnread", "owner", {})).body.unread;
  assert.equal(await unread(), 1);
  assert.equal((await call("reports", "ownerAccountUnread", "manager", {})).status, 403);
  const month = today().slice(0, 7);
  const list = await call("reports", "ownerAccount", "owner", { month });
  assert.equal(list.status, 200);
  const [row] = list.body.bills;
  assert.deepEqual([row.value, row.settled_by, row.note, row.items[0].itemName, row.items[0].qty, row.cancelled], [400, "Admin Demo", "Tasting", "Dosa", 2, null]);
  assert.deepEqual(list.body.total, { bills: 1, value: 400 });
  assert.equal(await unread(), 0); // the owner has now seen it
  assert.equal((await call("reports", "ownerAccount", "billing", {})).status, 403);

  // I1: "seen" is the newest bill the owner was shown, not the time they looked:
  // a bill created (its transaction begun) before the look but not yet listed stays unread.
  const id = (await pool.query("SELECT id FROM bills")).rows[0].id;
  await pool.query("UPDATE bills SET created_at = created_at - interval '1 minute'");
  await call("reports", "ownerAccount", "owner", { month });
  await settleOwner("manager");
  await pool.query("UPDATE bills SET created_at = (SELECT owner_account_seen_at FROM users WHERE username = 'owner1') + interval '1 second' WHERE id <> $1", [id]);
  assert.equal(await unread(), 1);
  await call("reports", "ownerAccount", "owner", { month });

  await pool.query("UPDATE users SET full_name = 'Manager Demo' WHERE username = 'manager1'");
  // L1: a cancelled one stays on the owner's list, marked, with the reason and who; out of the total.
  assert.equal((await call("billing", "voidBill", "manager", { bill_id: id, reason: "Wrong table" })).status, 200);
  const after = (await call("reports", "ownerAccount", "owner", { month })).body;
  assert.deepEqual(after.total, { bills: 1, value: 400 });
  const gone = after.bills.find((b: any) => b.id === id);
  assert.deepEqual([gone.cancelled.reason, gone.cancelled.by], ["Wrong table", "Manager Demo"]);
});

// I2: the total is counted in SQL, not from the (capped) list.
test("the month total does not depend on the list", async () => {
  await settleOwner("manager");
  const pool = await getPool();
  await pool.query("INSERT INTO bills SELECT (jsonb_populate_record(NULL::bills, to_jsonb(b) || jsonb_build_object('id', b.id || '-' || g, 'bill_no', b.bill_no || '-' || g))).* FROM bills b, generate_series(1, 1000) g");
  const r = (await call("reports", "ownerAccount", "owner", { month: today().slice(0, 7) })).body;
  assert.equal(r.bills.length, 1000); // the list is capped
  assert.deepEqual(r.total, { bills: 1001, value: 400400 });
});
