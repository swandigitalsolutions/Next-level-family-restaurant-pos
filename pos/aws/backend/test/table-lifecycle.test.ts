import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem, sessionVersion } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";

/* #18 (S6-M1): nothing goes onto an archived table - no open, move, accept or push.
   #40 (S6-L4): cancelling an order whose lines were partly moved removes what
   still carries its tag; the moved part stays billed on the other table. */
type Who = { role: string; uid: string };
async function call(module: string, action: string, who: Who, body: unknown) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}
let pool: any, till: Who, waiter: Who, a: string, gone: string, dosa: string;
beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  till = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  waiter = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1") };
  a = await seedTable(pool, "A1");
  gone = await seedTable(pool, "OLD");
  dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Dosa", price: 100 });
});
const archive = (id: string) => pool.query("UPDATE restaurant_tables SET archived=true WHERE id=$1", [id]);
const openWithDosa = async () => {
  const s = (await call("billing", "openTable", till, { table_id: a })).body.session;
  await call("queries", "saveTableSession", till, { id: s.id, version: 0, items: [{ item_kind: "food", item_id: dosa, qty: 2 }] });
  return s.id as string;
};
const waiterOrder = async (tableId: string, qty: number) =>
  (await call("waiter", "createOrder", waiter, { tableId, clientRef: randomBytes(18).toString("base64url"), items: [{ id: dosa, qty }] })).body.ref as string;

test("#18: open, moveTable and moveItems onto an archived table are refused, and nothing moves", async () => {
  const sid = await openWithDosa();
  await archive(gone);
  const v = await sessionVersion(sid);
  for (const r of [
    await call("billing", "openTable", till, { table_id: gone }),
    await call("billing", "moveTable", till, { session_id: sid, to_table_id: gone }),
    await call("billing", "moveItems", till, { session_id: sid, to_table_id: gone, version: v, lines: [{ index: 0, item_id: dosa, qty: 1 }] }),
  ]) {
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error.message, /no longer in use/i);
  }
  assert.equal(await sessionVersion(sid), v);
  assert.equal((await pool.query("SELECT count(*)::int n FROM table_sessions WHERE table_id=$1", [gone])).rows[0].n, 0);
});

test("#18: an order for a table archived since cannot be accepted or pushed onto it", async () => {
  const ref = await waiterOrder(gone, 1);
  await archive(gone);
  const r = await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: ref });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(r.body.error.message, /no longer in use/i);
  assert.equal((await pool.query("SELECT count(*)::int n FROM kitchen_tickets")).rows[0].n, 0, "no KOT either");
});

test("#40: cancel after part of the order was moved: the rest comes off, the moved part stays on the other bill", async () => {
  const ref = await waiterOrder(a, 3);
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: ref })).status, 200);
  const sid = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].table_session_id;
  const b = await seedTable(pool, "B1");
  const mv = await call("billing", "moveItems", till, { session_id: sid, to_table_id: b, version: await sessionVersion(sid), lines: [{ index: 0, item_id: dosa, qty: 1 }] });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  const c = await call("qrOrdersAdmin", "setQrOrderStatus", till, { ref, status: "CANCELLED", reason: "guest left" });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  // Its bill is now empty and nothing else is on it: the table is free (#29).
  assert.equal((await pool.query("SELECT 1 FROM table_sessions WHERE id=$1", [sid])).rowCount, 0);
  assert.equal((await pool.query("SELECT status FROM restaurant_tables WHERE id=$1", [a])).rows[0].status, "available");
  const other = (await pool.query("SELECT items, grand_total FROM table_sessions WHERE table_id=$1 AND status='open'", [b])).rows[0];
  assert.deepEqual([other.items.map((l: any) => [l.itemName, l.qty]), Number(other.grand_total)], [[["Dosa", 1]], 100]);
  const audit = (await pool.query("SELECT details FROM audit_log WHERE action='qr_order.cancel' AND entity_id=$1", [ref])).rows[0].details;
  assert.deepEqual([audit.lines_removed, audit.amount_removed], [1, 200]);
});

/* #29: cancelling the last order on a table's bill, leaving it empty, frees the table there and then. */
test("#29: cancel the only order on a bill: the table is free at once; with another order on it, it stays open", async () => {
  const one = await waiterOrder(a, 1);
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: one })).status, 200);
  assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", till, { ref: one, status: "CANCELLED", reason: "guest left" })).status, 200);
  const t = (await pool.query("SELECT status, open_session_id FROM restaurant_tables WHERE id=$1", [a])).rows[0];
  assert.deepEqual([t.status, t.open_session_id], ["available", null]);
  assert.equal((await pool.query("SELECT count(*)::int n FROM table_sessions WHERE table_id=$1 AND status='open'", [a])).rows[0].n, 0);

  const [x, y] = [await waiterOrder(a, 1), await waiterOrder(a, 2)];
  for (const r of [x, y]) assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: r })).status, 200);
  assert.equal((await call("waiter", "cancelOrder", waiter, { ref: x, reason: "wrong table" })).status, 200);
  const open = (await pool.query("SELECT items FROM table_sessions WHERE table_id=$1 AND status='open'", [a])).rows;
  assert.deepEqual(open.map((s: any) => s.items.map((l: any) => l.qty)), [[2]], "the other order keeps the table");
  assert.equal((await call("waiter", "cancelOrder", waiter, { ref: y, reason: "wrong table" })).status, 200);
  assert.equal((await pool.query("SELECT status FROM restaurant_tables WHERE id=$1", [a])).rows[0].status, "available");
});

/* #11 / #53: a table opened by mistake - nothing on it, no order - frees itself 10 minutes after its last change. */
test("#11: an empty table with no order is freed after 10 minutes, on the next table listing; not before, and not with an order on it", async () => {
  const opened = async (id: string, minutesAgo: number) => {
    const s = (await call("billing", "openTable", till, { table_id: id })).body.session;
    await pool.query("UPDATE table_sessions SET opened_at = now() - interval '1 hour', updated_at = now() - make_interval(mins => $2) WHERE id=$1", [s.id, minutesAgo]);
    return s.id as string;
  };
  const b = await seedTable(pool, "B1"), c = await seedTable(pool, "C1");
  await opened(a, 11);          // idle: freed
  await opened(b, 9);           // too recent: kept
  const sc = await opened(c, 11);
  await pool.query("UPDATE qr_orders SET table_session_id=$1 WHERE public_ref=$2", [sc, await waiterOrder(c, 1)]); // an order on it: kept
  const listed = (await call("queries", "listTables", till, {})).body;
  const state = Object.fromEntries(listed.map((t: any) => [t.table_no, t.status]));
  assert.deepEqual([state.A1, state.B1, state.C1], ["available", "open", "open"]);
  assert.equal((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='table.auto_release'")).rows[0].n, 1);
});

/* #53: a cashier who cleared a bill to re-key it is not freed under them: idle counts from the last change. */
test("#53: a bill emptied a minute ago on a table opened an hour ago is kept; the auto-release tells every till and tablet", async () => {
  const s = (await call("billing", "openTable", till, { table_id: a })).body.session;
  await pool.query("UPDATE table_sessions SET opened_at = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE id=$1", [s.id]);
  assert.equal((await call("queries", "saveTableSession", till, { id: s.id, version: await sessionVersion(s.id), items: [] })).status, 200);
  await call("queries", "listTables", till, {});
  assert.equal((await pool.query("SELECT status FROM table_sessions WHERE id=$1", [s.id])).rows[0]?.status, "open", "just touched: kept");

  await pool.query("UPDATE table_sessions SET updated_at = now() - interval '11 minutes' WHERE id=$1", [s.id]);
  const sent: any[] = [];
  setBroadcastSink((channel, payload: any) => { sent.push([channel, payload.type]); });
  try {
    await call("queries", "qrAdminTables", till, {});
  } finally { setBroadcastSink(null); }
  assert.equal((await pool.query("SELECT 1 FROM table_sessions WHERE id=$1", [s.id])).rowCount, 0, "idle 11 minutes: freed");
  assert.deepEqual(sent.filter(([, t]) => t === "tables.changed").map(([c]) => c).sort(), ["live_orders", "waiter"]);
});

test("#53: a cancel that empties a bill and frees the table tells every till and tablet", async () => {
  const ref = await waiterOrder(a, 1);
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: ref })).status, 200);
  const sent: any[] = [];
  setBroadcastSink((channel, payload: any) => { sent.push([channel, payload.type]); });
  try {
    assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", till, { ref, status: "CANCELLED", reason: "guest left" })).status, 200);
  } finally { setBroadcastSink(null); }
  assert.equal((await pool.query("SELECT status FROM restaurant_tables WHERE id=$1", [a])).rows[0].status, "available");
  assert.deepEqual(sent.filter(([, t]) => t === "tables.changed").map(([c]) => c).sort(), ["live_orders", "waiter"]);
});

/* #47 (R1-42): after a move the kitchen, the board and the waiter learn the new table at once.
   #48 (R1-43): moving some items notes it on the kitchen ticket. */
test("#47/#48: moveTable relabels the live ticket for the kitchen, the board and the waiter; moveItems notes the move on the ticket", async () => {
  const ref = await waiterOrder(a, 2);
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: ref })).status, 200);
  const sid = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].table_session_id;
  const b = await seedTable(pool, "B24"), c = await seedTable(pool, "C18");
  const sent: Array<{ channel: string; payload: any }> = [];
  setBroadcastSink((channel, payload) => { sent.push({ channel, payload }); });
  try {
    assert.equal((await call("billing", "moveTable", till, { session_id: sid, to_table_id: b })).status, 200);
    const k = sent.find((x) => x.channel === "kitchen" && x.payload.type === "ticket.updated");
    assert.equal(k?.payload.ticket.table_label, "B24", JSON.stringify(sent));
    assert.ok(sent.some((x) => x.channel === "live_orders" && x.payload.type === "qr_order.status" && x.payload.ref === ref), "the board refreshes");
    assert.ok(sent.some((x) => x.channel === "waiter" && x.payload.to === waiter.uid && x.payload.ref === ref), "the waiter is told");

    sent.length = 0;
    const mv = await call("billing", "moveItems", till, { session_id: sid, to_table_id: c, version: await sessionVersion(sid), lines: [{ index: 0, item_id: dosa, qty: 1 }] });
    assert.equal(mv.status, 200, JSON.stringify(mv.body));
    const t = sent.find((x) => x.channel === "kitchen" && x.payload.type === "ticket.updated")?.payload.ticket;
    assert.match(t?.note ?? "", /1× Dosa moved to C18/);
  } finally { setBroadcastSink(null); }
});

/* #46 (R1-41): the exact repro - a table left with an empty bill and only a cancelled order on it
   (as before #29) can be released; a pending order still blocks it, with a reason. */
test("#46: Release frees an empty table whose only order was cancelled; a live order still holds it", async () => {
  const sid = (await call("billing", "openTable", till, { table_id: a })).body.session.id;
  const ref = await waiterOrder(a, 1);
  await pool.query("UPDATE qr_orders SET status='CANCELLED', table_session_id=$1 WHERE public_ref=$2", [sid, ref]);
  const live = await waiterOrder(a, 1);
  await pool.query("UPDATE qr_orders SET table_session_id=$1 WHERE public_ref=$2", [sid, live]);
  const blocked = await call("billing", "releaseTable", till, { session_id: sid });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error.message, /order waiting/i);
  assert.equal((await call("qrOrdersAdmin", "rejectQrOrder", till, { ref: live, reason: "kitchen closed" })).status, 200);
  const r = await call("billing", "releaseTable", till, { session_id: sid });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await pool.query("SELECT status FROM restaurant_tables WHERE id=$1", [a])).rows[0].status, "available");
});
