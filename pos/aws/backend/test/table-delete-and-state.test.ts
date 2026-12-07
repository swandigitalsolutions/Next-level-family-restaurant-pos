/**
 * Delete table (tablesAdmin.deleteTable, migration 016) and table state that
 * must not get stuck.
 *
 *  - A table nothing ever referred to is deleted; one with history is archived:
 *    gone from the tills, the waiter tablet, Tables & QR and the QR menu, with
 *    its history intact. A table with an open bill or a pending order is refused.
 *  - A rejected or cancelled waiter order, or one whose bill was settled, does
 *    not hold the table on the waiter tablet or on Tables & QR.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { handler as qrApi } from "../src/handlers/http/qrApi";

type Pool = Awaited<ReturnType<typeof getPool>>;
type Who = { role: string; uid: string };
let pool: Pool;
let manager: Who; let cashier: Who; let waiter: Who;
let tikka: string;

async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}
const qrGet = async (path: string) => {
  const res: any = await qrApi({ rawPath: path, requestContext: { http: { method: "GET" } }, headers: {} } as any);
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
};
const order = (tableId: string) => ({ tableId, clientRef: randomBytes(18).toString("base64url"), items: [{ id: tikka, qty: 1 }] });

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  await pool.query("UPDATE counters SET value=0");
  manager = { role: "manager", uid: await seedUser(pool, "manager", "mgr") };
  cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  waiter = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1") };
  const cat = await seedCategory(pool, "food", "Starters");
  tikka = await seedItem(pool, { kind: "food", categoryId: cat, name: "Chicken Tikka", price: 200 });
  setBroadcastSink(() => {});
});
afterEach(() => setBroadcastSink(null));

const tillIds = async () => (await call("queries", "listTables", cashier)).body.map((t: any) => t.id);
const qrAdminIds = async () => (await call("queries", "qrAdminTables", manager)).body.map((t: any) => t.id);
const waiterTables = async () => (await call("waiter", "listTables", waiter)).body.tables;

/* ── delete table ─────────────────────────────────────────────────────── */

test("delete: a table never used is deleted outright, and audited", async () => {
  const id = await seedTable(pool, "T9");
  const r = await call("tablesAdmin", "deleteTable", manager, { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.archived, false);
  assert.equal((await pool.query("SELECT 1 FROM restaurant_tables WHERE id=$1", [id])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='table.delete' AND entity_id=$1", [id])).rowCount, 1);
});

test("delete: a used table is archived, hidden everywhere, history kept, and its name is free again", async () => {
  const id = await seedTable(pool, "T7");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [id])).rows[0].qr_token;
  const opened = await call("billing", "openTable", cashier, { table_id: id });
  await call("billing", "releaseTable", cashier, { session_id: opened.body.session.id });
  // A rejected waiter order is history too.
  const o = await call("waiter", "createOrder", waiter, order(id));
  assert.equal((await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "out of stock" })).status, 200);

  const r = await call("tablesAdmin", "deleteTable", manager, { id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.archived, true);
  assert.equal((await pool.query("SELECT archived FROM restaurant_tables WHERE id=$1", [id])).rows[0].archived, true);
  assert.equal((await pool.query("SELECT 1 FROM qr_orders WHERE table_id=$1", [id])).rowCount, 1, "history intact");
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='table.archive' AND entity_id=$1", [id])).rowCount, 1);

  assert.ok(!(await tillIds()).includes(id), "not on the till");
  assert.ok(!(await qrAdminIds()).includes(id), "not on Tables & QR");
  assert.ok(!(await waiterTables()).some((t: any) => t.id === id), "not on the waiter tablet");
  const menu = await qrGet(`/api/qr/menu/${token}`);
  assert.equal(menu.status, 410);
  assert.match(menu.body.error, /no longer in use/);
  assert.equal((await call("waiter", "createOrder", waiter, order(id))).status, 422, "no new waiter order on it");
  // The name can be reused by a new table.
  assert.equal((await call("tablesAdmin", "createTable", manager, { table_no: "T7", seats: 4 })).status, 200);
  // Deleting it again: it is gone.
  assert.equal((await call("tablesAdmin", "deleteTable", manager, { id })).status, 404);
});

test("delete: refused while the table has an open bill or a pending order", async () => {
  const id = await seedTable(pool, "T3");
  await call("billing", "openTable", cashier, { table_id: id });
  const r = await call("tablesAdmin", "deleteTable", manager, { id });
  assert.equal(r.status, 409);
  assert.equal((await pool.query("SELECT archived FROM restaurant_tables WHERE id=$1", [id])).rows[0].archived, false);

  const t4 = await seedTable(pool, "T4");
  await call("waiter", "createOrder", waiter, order(t4));
  assert.equal((await call("tablesAdmin", "deleteTable", manager, { id: t4 })).status, 409);
});

/* #51: an order the kitchen has taken but that is not on a bill yet still
   holds the table; deleting it would leave cooked food with no bill to go on. */
test("#51 delete: refused while an accepted, cooking or ready order is not yet on a bill", async () => {
  const id = await seedTable(pool, "T5");
  await call("waiter", "createOrder", waiter, order(id));
  for (const status of ["ACCEPTED", "PREPARING", "READY"]) {
    await pool.query("UPDATE qr_orders SET status=$2 WHERE table_id=$1", [id, status]);
    assert.equal((await call("tablesAdmin", "deleteTable", manager, { id })).status, 409, status);
  }
  await pool.query("UPDATE qr_orders SET pushed_to_bill=true WHERE table_id=$1", [id]);
  assert.equal((await call("tablesAdmin", "deleteTable", manager, { id })).status, 200, "on a (settled) bill it no longer holds the table");
});

test("#51 an order placed while the table is being deleted is refused, not left on a gone table", async () => {
  const id = await seedTable(pool, "T6");
  const del = await pool.connect();
  try {
    await del.query("BEGIN");
    await del.query("SELECT 1 FROM restaurant_tables WHERE id=$1 FOR UPDATE", [id]);
    await del.query("UPDATE restaurant_tables SET archived=true WHERE id=$1", [id]);
    const placing = call("waiter", "createOrder", waiter, order(id));
    await new Promise((r) => setTimeout(r, 300));
    await del.query("COMMIT");
    const r = await placing;
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error.message, /no longer in use/);
  } finally {
    del.release();
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders WHERE table_id=$1", [id])).rows[0].n, 0);
});

test("#51 a guest QR order racing a delete is refused the same way", async () => {
  const id = await seedTable(pool, "T7");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [id])).rows[0].qr_token;
  const del = await pool.connect();
  try {
    await del.query("BEGIN");
    await del.query("UPDATE restaurant_tables SET archived=true WHERE id=$1", [id]);
    const placing = qrApi({
      rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
      headers: { "content-type": "application/json" }, isBase64Encoded: false,
      body: JSON.stringify({ token, customer_name: "Guest", items: [{ id: tikka, kind: "food", qty: 1 }] }),
    } as any) as Promise<any>;
    await new Promise((r) => setTimeout(r, 300));
    await del.query("COMMIT");
    assert.equal((await placing).statusCode, 410);
  } finally {
    del.release();
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders WHERE table_id=$1", [id])).rows[0].n, 0);
});

test("delete: admin and manager only", async () => {
  const id = await seedTable(pool, "T2");
  for (const role of ["billing", "waiter", "kitchen", "cafe_billing", "owner"]) {
    const who = { role, uid: await seedUser(pool, role) };
    assert.equal((await call("tablesAdmin", "deleteTable", who, { id })).status, 403, role);
  }
  const admin = { role: "admin", uid: await seedUser(pool, "admin") };
  assert.equal((await call("tablesAdmin", "deleteTable", admin, { id })).status, 200);
});

/* ── state that must not stick ────────────────────────────────────────── */

test("a rejected waiter order does not hold the table: free, nothing listed on the tile, a new order goes through", async () => {
  const id = await seedTable(pool, "T5");
  const o = await call("waiter", "createOrder", waiter, order(id));
  assert.equal((await waiterTables())[0].state, "pending");
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "kitchen closed" });
  const t = (await waiterTables())[0];
  assert.equal(t.state, "free");
  assert.deepEqual(t.my_orders, [], "the rejected order lives in My orders only");
  const mine = (await call("waiter", "listMyOrders", waiter)).body.orders;
  assert.equal(mine[0].display_status, "REJECTED");
  assert.equal(mine[0].reject_reason, "kitchen closed");
  assert.equal((await call("waiter", "createOrder", waiter, order(id))).status, 200);
  const qa = (await call("queries", "qrAdminTables", manager)).body[0];
  assert.equal(qa.new_orders, 1);
  assert.equal(qa.open_orders, 1, "only the new order is open, not the rejected one");
});

test("a cancelled waiter order does not hold the table", async () => {
  const id = await seedTable(pool, "T6");
  const o = await call("waiter", "createOrder", waiter, order(id));
  await call("waiter", "cancelOrder", waiter, { ref: o.body.ref });
  const t = (await waiterTables())[0];
  assert.equal(t.state, "free");
  assert.deepEqual(t.my_orders, []);
  assert.equal((await call("queries", "qrAdminTables", manager)).body[0].open_orders, 0);
});

test("once the table's bill is settled, the table is free everywhere and its orders no longer sit on it", async () => {
  const id = await seedTable(pool, "T8");
  const o = await call("waiter", "createOrder", waiter, order(id));
  assert.equal((await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: o.body.ref })).status, 200);
  let t = (await waiterTables())[0];
  assert.equal(t.state, "occupied");
  assert.equal(t.my_orders.length, 1, "accepted, on the open bill");
  const sess = (await call("queries", "listTables", cashier)).body[0];
  assert.equal(sess.status, "open");
  const settled = await call("billing", "settleTable", cashier, { session_id: sess.session_id, payment_method: "cash" });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  t = (await waiterTables())[0];
  assert.equal(t.state, "free");
  assert.deepEqual(t.my_orders, [], "a settled table does not keep showing the order");
  assert.equal((await call("queries", "listTables", cashier)).body[0].status, "available");
  assert.equal((await call("queries", "qrAdminTables", manager)).body[0].open_orders, 0);
});

test("#23: Tables & QR shows each table's running bill: free = null, on a bill = its total, settled = null again", async () => {
  const id = await seedTable(pool, "T23");
  const bill = async () => (await call("queries", "qrAdminTables", manager)).body[0].bill;
  assert.equal(await bill(), null);
  const o = await call("waiter", "createOrder", waiter, order(id));
  assert.equal(await bill(), null, "a pending order is not a bill yet");
  await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: o.body.ref });
  const sess = (await pool.query("SELECT id, grand_total FROM table_sessions WHERE table_id=$1 AND status='open'", [id])).rows[0];
  assert.equal(await bill(), Number(sess.grand_total));
  assert.ok(Number(sess.grand_total) > 0);
  await call("billing", "settleTable", cashier, { session_id: sess.id, payment_method: "cash" });
  assert.equal(await bill(), null);
});

/* R1-18: a table with an order nobody has accepted yet shows it on the till. */
test("R1-18: the till's table list counts each table's orders waiting to be accepted", async () => {
  const t1 = await seedTable(pool, "T1");
  await seedTable(pool, "T2");
  await call("waiter", "createOrder", waiter, order(t1));
  await call("waiter", "createOrder", waiter, order(t1));
  const pending = async () => Object.fromEntries((await call("queries", "listTables", cashier)).body.map((t: any) => [t.table_no, t.pending]));
  assert.deepEqual(await pending(), { T1: 2, T2: 0 });
  await pool.query("UPDATE qr_orders SET status='ACCEPTED' WHERE table_id=$1", [t1]);
  assert.deepEqual(await pending(), { T1: 0, T2: 0 });
});
