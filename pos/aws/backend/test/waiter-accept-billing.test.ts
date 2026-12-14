import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem, sessionVersion } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { handler as exportReport } from "../src/handlers/http/exportReport";

/**
 * FEAT-W change 2: accepting a waiter order creates its KOT and puts its lines
 * on the table's running bill in ONE transaction, and the approved rules for
 * cancelling such an order (WAITER_ORDERING_PLAN.md; acceptance W-AB-04/05/
 * 07/20/21/22, W-CN, security R1-R3).
 */
type Pool = Awaited<ReturnType<typeof getPool>>;
type Who = { role: string; uid: string; username?: string };
const key = () => randomBytes(18).toString("base64url");
const frames: Array<{ channel: string; payload: any }> = [];

async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, username: who.username, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

let pool: Pool;
let w1: Who; let w2: Who; let cashier: Who; let cook: Who; let manager: Who;
let t8: string; let t9: string;
let tikka: string; let roll: string; let dal: string; let beer: string;

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  w1 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1"), username: "waiter1" };
  w2 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter2"), username: "waiter2" };
  cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier"), username: "cashier" };
  cook = { role: "kitchen", uid: await seedUser(pool, "kitchen", "cook"), username: "cook" };
  manager = { role: "manager", uid: await seedUser(pool, "manager", "boss"), username: "boss" };
  t8 = await seedTable(pool, "T08");
  t9 = await seedTable(pool, "T09");
  const food = await seedCategory(pool, "food", "Mains");
  const bar = await seedCategory(pool, "alcohol", "Beer");
  tikka = await seedItem(pool, { kind: "food", categoryId: food, name: "Chicken Tikka", price: 200 });
  roll = await seedItem(pool, { kind: "food", categoryId: food, name: "Veg Roll", price: 80 });
  dal = await seedItem(pool, { kind: "food", categoryId: food, name: "Dal Fry", price: 100 });
  beer = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Kingfisher Premium", price: 250, taxRate: 18, stockQty: 500 });
  frames.length = 0;
  setBroadcastSink((channel, payload) => { frames.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

async function place(who: Who, tableId: string, items: Array<{ id: string; qty: number }>) {
  const r = await call("waiter", "createOrder", who, { tableId, clientRef: key(), items });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.ref as string;
}
const accept = (ref: string, who: Who = cashier) => call("kitchen", "acceptOrderToKitchen", who, { source: "qr", id: ref });
const openSession = async (tableId: string) => (await pool.query("SELECT * FROM table_sessions WHERE table_id=$1 AND status='open'", [tableId])).rows;
const tickets = async (ref?: string) => (await pool.query(ref ? "SELECT * FROM kitchen_tickets WHERE source_id=$1" : "SELECT * FROM kitchen_tickets", ref ? [ref] : [])).rows;
const orderRow = async (ref: string) => (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref])).rows[0];
const ticketOf = async (ref: string) => (await tickets(ref))[0];
const kitchenTo = async (ref: string, status: string) => {
  const r = await call("kitchen", "setKitchenTicketStatus", cook, { id: (await ticketOf(ref)).id, status });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};

/* ── accept = KOT + table bill, together ─────────────────────────────── */

test("accepting a waiter order makes one KOT naming the waiter and puts its lines on a new table bill", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 2 }, { id: roll, qty: 1 }]);
  const r = await accept(ref);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const kt = await tickets(ref);
  assert.equal(kt.length, 1);
  assert.equal(kt[0].ordered_by_username, "waiter1");
  const [sess] = await openSession(t8);
  assert.ok(sess, "a session was opened");
  assert.deepEqual(sess.items.map((l: any) => [l.itemName, l.qty, l.src]), [
    ["Chicken Tikka", 2, { kind: "qr", ref }], ["Veg Roll", 1, { kind: "qr", ref }],
  ]);
  assert.equal(Number(sess.grand_total), 480);
  const o = await orderRow(ref);
  assert.deepEqual([o.status, o.pushed_to_bill, o.table_session_id], ["ACCEPTED", true, sess.id]);
  assert.equal((await pool.query("SELECT status FROM restaurant_tables WHERE id=$1", [t8])).rows[0].status, "occupied");
});

test("W-AB-04: 20 parallel accepts make exactly one KOT and add the lines exactly once", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }, { id: beer, qty: 2 }]);
  const rs = await Promise.all(Array.from({ length: 20 }, () => accept(ref)));
  assert.ok(rs.every((r) => r.status === 200), JSON.stringify(rs.map((r) => [r.status, r.body?.error?.message])));
  assert.equal((await tickets(ref)).length, 1);
  assert.equal(new Set(rs.map((r) => r.body.ticket?.id ?? r.body.id)).size, 1, "every answer names the same ticket");
  const sessions = await openSession(t8);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].items.length, 2);
  assert.equal(Number(sessions[0].grand_total), Number((await orderRow(ref)).grand_total));
  assert.equal(frames.filter((f) => f.channel === "kitchen" && f.payload.type === "ticket.created").length, 1, "the kitchen rang once");
});

test("W-AB-07: three orders on one table land on one session, which equals their sum to the paisa", async () => {
  const totals: number[] = [];
  for (const items of [[{ id: tikka, qty: 1 }], [{ id: roll, qty: 2 }], [{ id: dal, qty: 1 }]]) {
    const ref = await place(w1, t9, items);
    assert.equal((await accept(ref)).status, 200);
    totals.push(Number((await openSession(t9))[0].grand_total));
  }
  assert.deepEqual(totals, [200, 360, 460]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM table_sessions WHERE table_id=$1", [t9])).rows[0].n, 1);
});

test("W-AB-06: two waiters on the same table share one session", async () => {
  const a = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  const b = await place(w2, t8, [{ id: beer, qty: 1 }]);
  await Promise.all([accept(a), accept(b)]);
  const s = await openSession(t8);
  assert.equal(s.length, 1);
  assert.equal(Number(s[0].grand_total), 200 + 295);
});

test("W-AB-21: an order accepted after the table's bill was settled opens a new session", async () => {
  const a = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(a);
  const first = (await openSession(t8))[0];
  const settled = await call("billing", "settleTable", cashier, { session_id: first.id, payment_method: "UPI" });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  const b = await place(w1, t8, [{ id: roll, qty: 1 }]);
  assert.equal((await accept(b)).status, 200);
  const second = (await openSession(t8))[0];
  assert.notEqual(second.id, first.id);
  assert.equal(Number(second.grand_total), 80);
});

test("W-AB-22: accept is all or nothing - if the bill cannot be written, there is no KOT and the order stays NEW", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await pool.query(`CREATE OR REPLACE FUNCTION waiter_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'session write refused'; END $$`);
  await pool.query("CREATE TRIGGER waiter_test_fail BEFORE INSERT ON table_sessions FOR EACH ROW EXECUTE FUNCTION waiter_test_fail()");
  try {
    const r = await accept(ref);
    assert.equal(r.status, 500);
  } finally {
    await pool.query("DROP TRIGGER waiter_test_fail ON table_sessions");
    await pool.query("DROP FUNCTION waiter_test_fail()");
  }
  assert.equal((await tickets(ref)).length, 0);
  assert.equal((await openSession(t8)).length, 0);
  assert.deepEqual([(await orderRow(ref)).status, (await orderRow(ref)).pushed_to_bill], ["NEW", false]);
  assert.equal(frames.filter((f) => f.channel === "kitchen").length, 0, "the kitchen was never told");
});

test("a guest QR order goes on the table bill at accept, like a waiter order; a cancel with a reason takes it off", async () => {
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [t8])).rows[0].qr_token;
  const res: any = await qrApi({ rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, headers: {}, body: JSON.stringify({ token, customer_name: "Guest", items: [{ id: tikka, qty: 1 }] }), isBase64Encoded: false } as any);
  const ref = JSON.parse(res.body).data.public_ref;
  assert.equal((await accept(ref)).status, 200);
  const s = (await openSession(t8))[0];
  assert.deepEqual([s.items.length, s.items[0].src, s.customer_name], [1, { kind: "qr", ref }, "Guest"]);
  assert.deepEqual([(await orderRow(ref)).status, (await orderRow(ref)).pushed_to_bill], ["ACCEPTED", true]);
  assert.equal((await ticketOf(ref)).ordered_by_username, null);
  assert.equal((await call("queries", "listTables", cashier, {})).body.find((t: any) => t.id === t8).status, "open", "occupied on the till");
  assert.equal((await call("waiter", "listTables", w1, {})).body.tables.find((t: any) => t.id === t8).state, "occupied", "and on the waiter's tablet");
  assert.equal((await accept(ref)).status, 200);
  assert.equal((await openSession(t8))[0].items.length, 1, "a second accept adds nothing");
  assert.equal((await call("qrOrdersAdmin", "pushQrOrderToBill", cashier, { ref })).status, 409);
  assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref, status: "CANCELLED" })).status, 422);
  assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref, status: "CANCELLED", reason: "guest left" })).status, 200);
  assert.equal((await openSession(t8)).length, 0);
});

/* ── security R1-R3 ──────────────────────────────────────────────────── */

test("R2: a waiter order can never be pushed to the bill by hand", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  assert.equal((await call("qrOrdersAdmin", "pushQrOrderToBill", cashier, { ref })).status, 409, "NEW");
  await accept(ref);
  const r = await call("qrOrdersAdmin", "pushQrOrderToBill", cashier, { ref });
  assert.equal(r.status, 409, "ACCEPTED");
  assert.equal((await openSession(t8))[0].items.length, 1, "the lines are on the bill once");
});

test("R1: accept only from NEW - a CANCELLED waiter order gets 409, no ticket, no kitchen message", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  assert.equal((await call("waiter", "cancelOrder", w1, { ref })).status, 200);
  frames.length = 0;
  assert.equal((await accept(ref)).status, 409);
  assert.equal((await tickets(ref)).length, 0);
  assert.equal(frames.filter((f) => f.channel === "kitchen").length, 0);
});

test("R3: 20 parallel accept/reject pairs - exactly one wins each time, and a REJECTED order never has a ticket", async () => {
  for (let i = 0; i < 20; i++) {
    const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
    const [a, r] = await Promise.all([accept(ref), call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref, reason: "race" })]);
    const o = await orderRow(ref);
    const kt = await tickets(ref);
    if (o.status === "REJECTED") {
      assert.equal(r.status, 200); assert.equal(a.status, 409); assert.equal(kt.length, 0);
    } else {
      assert.equal(o.status, "ACCEPTED"); assert.equal(a.status, 200); assert.equal(r.status, 409); assert.equal(kt.length, 1);
    }
  }
});

test("W-CN race: 20 parallel waiter-cancel/accept pairs - one wins; a CANCELLED order has no ticket and nothing on the bill", async () => {
  for (let i = 0; i < 20; i++) {
    const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
    const [c, a] = await Promise.all([call("waiter", "cancelOrder", w1, { ref }), accept(ref)]);
    const o = await orderRow(ref);
    if (o.status === "CANCELLED") {
      assert.equal(c.status, 200); assert.equal(a.status, 409);
      assert.equal((await tickets(ref)).length, 0);
      assert.equal(o.pushed_to_bill, false);
    } else {
      assert.equal(a.status, 200); assert.equal(c.status, 409);
    }
  }
  const s = await openSession(t8);
  const accepted = (await pool.query("SELECT public_ref FROM qr_orders WHERE status='ACCEPTED'")).rows.map((r) => r.public_ref);
  const onBill = (s[0]?.items ?? []).map((l: any) => l.src.ref);
  assert.deepEqual([...onBill].sort(), [...accepted].sort());
});

/* ── cancelling an accepted, auto-billed order ───────────────────────── */

const cancelAccepted = (ref: string, reason?: string, who: Who = cashier) =>
  call("qrOrdersAdmin", "setQrOrderStatus", who, { ref, status: "CANCELLED", reason });

test("cancelling an ACCEPTED waiter order needs a reason", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(ref);
  for (const reason of [undefined, "", "   ", "r".repeat(301)]) assert.equal((await cancelAccepted(ref, reason)).status, 422);
  assert.equal((await orderRow(ref)).status, "ACCEPTED");
});

test("W-AB-20a: cancel removes exactly this order's lines; the other order stays; KOT closed; audited", async () => {
  const keep = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  const drop = await place(w2, t8, [{ id: beer, qty: 2 }]);
  await accept(keep); await accept(drop);
  const r = await cancelAccepted(drop, "guest left");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = (await openSession(t8))[0];
  assert.deepEqual(s.items.map((l: any) => l.src.ref), [keep]);
  assert.deepEqual([Number(s.subtotal), Number(s.tax), Number(s.grand_total)], [200, 0, 200]);
  assert.equal((await ticketOf(drop)).status, "CANCELLED");
  assert.equal((await ticketOf(keep)).status, "QUEUED");
  const a = (await pool.query("SELECT actor_role, details FROM audit_log WHERE action='qr_order.cancel' AND entity_id=$1", [drop])).rows[0];
  assert.equal(a.actor_role, "billing");
  assert.equal(a.details.reason, "guest left");
  assert.equal(a.details.lines_removed, 1);
  assert.equal(a.details.amount_removed, 590);
});

test("W-AB-20b: the kitchen has handed it over (DONE) - 409, nothing changes", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(ref);
  for (const st of ["PREPARING", "READY", "DONE"]) await kitchenTo(ref, st);
  assert.equal((await cancelAccepted(ref, "late")).status, 409);
  assert.equal((await openSession(t8))[0].items.length, 1);
});

test("W-AB-20c: the bill was already settled - 409 telling billing to void; nothing changes", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(ref);
  const sid = (await openSession(t8))[0].id;
  await call("billing", "settleTable", cashier, { session_id: sid, payment_method: "UPI" });
  const r = await cancelAccepted(ref, "too late");
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /void/i);
  assert.equal((await orderRow(ref)).status, "ACCEPTED");
});

test("W-AB-20d: none of its lines remain (the cashier took them off) - cancel succeeds, removes nothing, closes the KOT", async () => {
  const keep = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  const drop = await place(w1, t8, [{ id: roll, qty: 1 }]);
  await accept(keep); await accept(drop);
  const s = (await openSession(t8))[0];
  await pool.query("UPDATE table_sessions SET items=$2 WHERE id=$1", [s.id, JSON.stringify(s.items.filter((l: any) => l.src.ref !== drop))]);
  const r = await cancelAccepted(drop, "removed at the till");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await ticketOf(drop)).status, "CANCELLED");
  assert.equal((await openSession(t8))[0].items.length, 1);
});

test("W-AB-20d (#40): only some of its lines remain - the cancel takes off what still carries its tag", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }, { id: roll, qty: 1 }]);
  await accept(ref);
  const s = (await openSession(t8))[0];
  await pool.query("UPDATE table_sessions SET items=$2 WHERE id=$1", [s.id, JSON.stringify([s.items[0]])]);
  assert.equal((await cancelAccepted(ref, "x")).status, 200);
  assert.deepEqual(await openSession(t8), [], "nothing left on it: the table frees itself (#46)");
  assert.equal((await ticketOf(ref)).status, "CANCELLED");
});

test("W-AB-20e: a cancel racing the settle - exactly one wins", async () => {
  for (let i = 0; i < 10; i++) {
    const tbl = await seedTable(pool, `R${i}`);
    const ref = await place(w1, tbl, [{ id: tikka, qty: 1 }]);
    await accept(ref);
    const sid = (await openSession(tbl))[0].id;
    const [c, s] = await Promise.all([cancelAccepted(ref, "race"), call("billing", "settleTable", cashier, { session_id: sid, payment_method: "UPI" })]);
    const o = await orderRow(ref);
    if (o.status === "CANCELLED") {
      assert.equal(c.status, 200);
      assert.notEqual(s.status, 200, "a bill was settled with a cancelled order's lines on it");
    } else {
      assert.equal(s.status, 200); assert.equal(c.status, 409);
    }
  }
});

test("a manager may also cancel; the kitchen may not; the waiter needs a reason and only their own order", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(ref);
  assert.equal((await call("waiter", "cancelOrder", w1, { ref })).status, 409, "accepted, no reason");
  assert.equal((await call("waiter", "cancelOrder", w2, { ref, reason: "x" })).status, 404, "not their order");
  assert.equal((await cancelAccepted(ref, "x", cook)).status, 403);
  assert.equal((await cancelAccepted(ref, "x", manager)).status, 200);
});

/* ── the src tag stays inside the running bill ───────────────────────── */

test("the till's own save keeps a genuine order tag and drops a forged one", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(ref);
  const sid = (await openSession(t8))[0].id;
  const shown = await call("queries", "getTableSession", cashier, { id: sid });
  const lines = shown.body.items.map((l: any) => ({ ...l }));
  assert.deepEqual(lines.map((l: any) => l.order_ref), [ref], "the open bill names the order each line came from");
  // a forged tag, and a raw src naming a real order: neither may stick to this line
  lines.push({ item_kind: "food", item_id: roll, qty: 1, order_ref: "forged", src: { kind: "qr", ref } });
  const saved = await call("queries", "saveTableSession", cashier, { id: sid, version: await sessionVersion(sid), items: lines });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const items = (await openSession(t8))[0].items;
  assert.deepEqual(items.map((l: any) => l.src ?? null), [{ kind: "qr", ref }, null]);
  // and a cancel still finds the order's lines after the save
  assert.equal((await cancelAccepted(ref, "after a save")).status, 200);
  assert.deepEqual((await openSession(t8))[0].items.map((l: any) => l.itemName), ["Veg Roll"]);
});

test("W-AB-20f: the order tag never reaches a bill, bill history or the CSV export", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }, { id: beer, qty: 1 }]);
  await accept(ref);
  const sid = (await openSession(t8))[0].id;
  // The open bill carries it as order_ref (the till's save sends it back), never as raw src.
  assert.ok(!JSON.stringify((await call("queries", "getTableSession", cashier, { id: sid })).body).includes('"src"'));
  const tagged = (body: unknown) => /"src"|order_ref/.test(JSON.stringify(body));
  const settled = await call("billing", "settleTable", cashier, { session_id: sid, payment_method: "UPI" });
  assert.equal(settled.status, 200);
  const bills = (await pool.query("SELECT id, items FROM bills")).rows;
  assert.equal(bills.length, 2);
  for (const b of bills) {
    assert.ok(!tagged(b.items), JSON.stringify(b.items));
    const one = await call("queries", "getBill", cashier, { id: b.id });
    assert.ok(!tagged(one.body), JSON.stringify(one.body));
  }
  for (const kind of ["FOOD", "ALCOHOL"]) {
    const list = await call("queries", "listBills", cashier, { kind });
    assert.ok(!tagged(list.body));
  }
  const ev = fakeEvent({ role: "admin", uid: manager.uid });
  ev.queryStringParameters = {};
  const csv: any = await exportReport(ev);
  assert.equal(csv.statusCode, 200);
  assert.ok(!/\bsrc\b|order_ref|kind.*qr.*ref/.test(csv.body), csv.body.slice(0, 300));
});

/* ── what the waiter sees ────────────────────────────────────────────── */

test("the waiter's order follows the kitchen; COMPLETED once the kitchen hands it over", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  const status = async () => (await call("waiter", "listMyOrders", w1)).body.orders.find((o: any) => o.ref === ref).display_status;
  assert.equal(await status(), "PENDING");
  await accept(ref);
  assert.equal(await status(), "ACCEPTED");
  await kitchenTo(ref, "PREPARING"); assert.equal(await status(), "PREPARING");
  await kitchenTo(ref, "READY"); assert.equal(await status(), "READY");
  await kitchenTo(ref, "DONE"); assert.equal(await status(), "COMPLETED");
});

test("the table grid: pending while only NEW orders, occupied once a bill is open", async () => {
  const state = async () => (await call("waiter", "listTables", w1)).body.tables.find((t: any) => t.id === t8).state;
  assert.equal(await state(), "free");
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  assert.equal(await state(), "pending");
  await accept(ref);
  assert.equal(await state(), "occupied");
});

test("security L5: a table bill opened by a waiter order is for a Walk-in, never the waiter's name", async () => {
  await pool.query("UPDATE users SET full_name='Ravi Kumar' WHERE uid=$1", [w1.uid]);
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  assert.equal((await accept(ref)).status, 200);
  const [sess] = await openSession(t8);
  assert.equal(sess.customer_name, "Walk-in");
  // The order keeps the waiter's name: the board and the KOT show it as "Waiter: ...".
  assert.equal((await orderRow(ref)).customer_name, "Ravi Kumar");
});

test("W-AB-22: a failure AFTER the KOT is written (the bill append fails) undoes the KOT too; a retry then succeeds", async () => {
  // A bill is already open on the table, so accept writes the KOT first and then
  // UPDATEs the session; make that UPDATE fail.
  const first = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  assert.equal((await accept(first)).status, 200);
  const ref = await place(w1, t8, [{ id: roll, qty: 1 }]);
  await pool.query(`CREATE OR REPLACE FUNCTION waiter_test_fail_upd() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bill append refused'; END $$`);
  await pool.query("CREATE TRIGGER waiter_test_fail_upd BEFORE UPDATE ON table_sessions FOR EACH ROW EXECUTE FUNCTION waiter_test_fail_upd()");
  try {
    assert.equal((await accept(ref)).status, 500);
  } finally {
    await pool.query("DROP TRIGGER waiter_test_fail_upd ON table_sessions");
    await pool.query("DROP FUNCTION waiter_test_fail_upd()");
  }
  assert.equal((await tickets(ref)).length, 0, "the KOT written before the failure is gone");
  const o = await orderRow(ref);
  assert.deepEqual([o.status, o.pushed_to_bill, o.kitchen_ticket_id], ["NEW", false, null]);
  assert.deepEqual((await openSession(t8))[0].items.map((l: any) => l.src.ref), [first], "the bill is untouched");
  assert.equal((await accept(ref)).status, 200, "a retry succeeds");
  assert.equal((await tickets(ref)).length, 1);
  assert.deepEqual((await openSession(t8))[0].items.map((l: any) => l.src.ref), [first, ref]);
});

/* #10: the waiter may cancel their own accepted order, with a reason, while its
   KOT is still QUEUED: lines off the bill, KOT cancelled, the kitchen told.
   Once cooking starts it is billing's call. */
test("#10: the waiter cancels an accepted order while the KOT is queued: off the bill, KOT cancelled, kitchen told", async () => {
  const keep = await place(w2, t8, [{ id: roll, qty: 1 }]);
  await accept(keep);
  const ref = await place(w1, t8, [{ id: tikka, qty: 2 }]);
  await accept(ref);
  frames.length = 0;
  const r = await call("waiter", "cancelOrder", w1, { ref, reason: "guest left" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await orderRow(ref)).status, "CANCELLED");
  assert.equal((await ticketOf(ref)).status, "CANCELLED");
  assert.deepEqual((await openSession(t8))[0].items.map((l: any) => l.src.ref), [keep]);
  assert.ok(frames.some((f) => f.channel === "kitchen" && f.payload.type === "ticket.updated" && f.payload.ticket.status === "CANCELLED"));
  const a = (await pool.query("SELECT actor_role, details FROM audit_log WHERE action='waiter_order.cancel'")).rows[0];
  assert.deepEqual([a.actor_role, a.details.from, a.details.reason, a.details.lines_removed], ["waiter", "ACCEPTED", "guest left", 1]);
});

test("#10: once cooking has started the waiter is told to ask billing; nothing changes", async () => {
  const ref = await place(w1, t8, [{ id: tikka, qty: 1 }]);
  await accept(ref);
  await kitchenTo(ref, "PREPARING");
  const r = await call("waiter", "cancelOrder", w1, { ref, reason: "late" });
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /billing/i);
  assert.equal((await orderRow(ref)).status, "ACCEPTED");
  assert.equal((await ticketOf(ref)).status, "PREPARING");
  assert.equal((await openSession(t8))[0].items.length, 1);
});

test("#10: a waiter cancel racing Start cooking (10 rounds): exactly one wins, no deadlock, no 500", async () => {
  for (let i = 0; i < 10; i++) {
    const tbl = await seedTable(pool, `K${i}`);
    const ref = await place(w1, tbl, [{ id: tikka, qty: 1 }]);
    await accept(ref);
    const kt = (await ticketOf(ref)).id;
    const [c, k] = await Promise.all([
      call("waiter", "cancelOrder", w1, { ref, reason: "race" }),
      call("kitchen", "setKitchenTicketStatus", cook, { id: kt, status: "PREPARING" }),
    ]);
    const o = await orderRow(ref);
    const t = await ticketOf(ref);
    const lines = (await openSession(tbl))[0]?.items.length ?? 0;
    if (o.status === "CANCELLED") {
      assert.deepEqual([c.status, t.status, lines], [200, "CANCELLED", 0], `round ${i}`);
      assert.ok([200, 409].includes(k.status), `round ${i}: kitchen ${k.status}`);
    } else {
      assert.deepEqual([k.status, c.status, t.status, lines], [200, 409, "PREPARING", 1], `round ${i}`);
    }
  }
});

// #76 fix 1: separate rounds of a dish stay apart on the open table (each order can be
// cancelled), but the settled bill prints them as one line, as a real POS does.
test("two waiter rounds of Veg Roll settle as one bill line x2 at 160, totals unchanged", async () => {
  for (let i = 0; i < 2; i++) assert.equal((await accept(await place(w1, t8, [{ id: roll, qty: 1 }]))).status, 200);
  const [s] = await openSession(t8);
  assert.equal(s.items.length, 2);
  const r = await call("billing", "settleTable", cashier, { session_id: s.id, payment_method: "Cash", gst_percent: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [bill] = (await pool.query("SELECT items, subtotal, grand_total FROM bills")).rows;
  assert.deepEqual(bill.items.map((l: any) => [l.itemName, Number(l.qty), Number(l.lineTotal)]), [["Veg Roll", 2, 160]]);
  assert.deepEqual([Number(bill.subtotal), Number(bill.grand_total)], [160, 160]);
});
