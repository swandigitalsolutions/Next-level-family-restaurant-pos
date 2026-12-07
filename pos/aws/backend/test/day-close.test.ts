import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { closePreviousDay } from "../src/lib/dayClose";
import { setBroadcastSink } from "../src/lib/broadcastClient";

/* #27 / #34 / #52: after the business day ends (DAY_CLOSE_HOUR, 04:00 IST)
   the kitchen screen and the order boards start clean - the last day's live
   tickets are closed, its never-accepted orders expire - and the current
   day's are untouched. Nothing younger than 6 hours is ever closed. */
type Who = { role: string; uid: string };
async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}
let pool: any, till: Who, cook: Who, waiter: Who, tbl: string, dosa: string;
beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  till = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  cook = { role: "kitchen", uid: await seedUser(pool, "kitchen", "cook") };
  waiter = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1") };
  tbl = await seedTable(pool, "T1");
  dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Dosa", price: 100 });
});
const order = async () => (await call("waiter", "createOrder", waiter, { tableId: tbl, clientRef: randomBytes(18).toString("base64url"), items: [{ id: dosa, qty: 1 }] })).body.ref as string;
const placedAt = (ref: string, at: string) => Promise.all([
  pool.query("UPDATE qr_orders SET created_at=$2 WHERE public_ref=$1", [ref, at]),
  pool.query("UPDATE kitchen_tickets SET created_at=$2 WHERE source_id=$1", [ref, at]),
]);
const yesterday = (ref: string) => placedAt(ref, "2000-01-01T12:00:00+05:30");

test("#27: yesterday's live tickets leave the kitchen screen (closed, mirrored on the order); today's stay", async () => {
  const [old, now] = [await order(), await order()];
  for (const r of [old, now]) assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: r })).status, 200);
  await yesterday(old);
  const open = (await call("queries", "listKitchenTickets", cook, {})).body.tickets.map((t: any) => t.source_id ?? t.ref);
  assert.equal(open.length, 1);
  assert.equal((await pool.query("SELECT status FROM kitchen_tickets WHERE source_id=$1", [old])).rows[0].status, "DONE");
  assert.equal((await pool.query("SELECT kitchen_status FROM qr_orders WHERE public_ref=$1", [old])).rows[0].kitchen_status, "DONE");
  assert.equal((await pool.query("SELECT status FROM kitchen_tickets WHERE source_id=$1", [now])).rows[0].status, "QUEUED");
});

test("#34: yesterday's never-accepted orders expire (cancelled, audited with the reason); today's stay NEW", async () => {
  const [old, now] = [await order(), await order()];
  await yesterday(old);
  await call("queries", "listKitchenTickets", cook, {});
  const st = async (r: string) => (await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [r])).rows[0].status;
  assert.deepEqual([await st(old), await st(now)], ["CANCELLED", "NEW"]);
  const a = (await pool.query("SELECT details FROM audit_log WHERE action='qr_order.expire'")).rows;
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].details.refs, a[0].details.reason], [[old], "expired at day close"]);
});

test("#52: a ticket cooking at 23:50 and an order placed at 23:58 survive midnight and the 04:00 close until they are 6 h old", async () => {
  const [cooking, waiting] = [await order(), await order()];
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: cooking })).status, 200);
  await placedAt(cooking, "2026-12-05T23:50:00+05:30");
  await placedAt(waiting, "2026-12-05T23:58:00+05:30");
  const state = async () => [
    (await pool.query("SELECT status FROM kitchen_tickets WHERE source_id=$1", [cooking])).rows[0].status,
    (await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [waiting])).rows[0].status,
  ];
  for (const at of ["2026-12-06T00:10:00+05:30", "2026-12-06T03:59:00+05:30", "2026-12-06T04:30:00+05:30"]) {
    await closePreviousDay(new Date(at));
    assert.deepEqual(await state(), ["QUEUED", "NEW"], at);
  }
  await closePreviousDay(new Date("2026-12-06T06:00:00+05:30"));
  assert.deepEqual(await state(), ["DONE", "CANCELLED"]);
});

test("#52: an order from after this morning's 04:00 stays all day, however old", async () => {
  const ref = await order();
  await placedAt(ref, "2026-12-06T04:10:00+05:30");
  await closePreviousDay(new Date("2026-12-07T03:50:00+05:30"));
  assert.equal((await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].status, "NEW");
});

test("#52: the kitchen, the order board and the waiter are told what the day close changed", async () => {
  const [cooked, waiting] = [await order(), await order()];
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: cooked })).status, 200);
  await yesterday(cooked);
  await yesterday(waiting);
  const frames: Array<[string, any]> = [];
  setBroadcastSink((ch, msg) => { frames.push([ch, msg]); });
  try {
    await closePreviousDay();
  } finally {
    setBroadcastSink(null);
  }
  const ticket = frames.find(([ch, m]) => ch === "kitchen" && m.type === "ticket.updated");
  assert.equal(ticket?.[1].ticket.status, "DONE");
  assert.ok(frames.some(([ch, m]) => ch === "live_orders" && m.type === "qr_order.status" && m.ref === waiting && m.status === "CANCELLED"));
  assert.ok(frames.some(([ch, m]) => ch === "waiter" && m.ref === waiting && m.to === waiter.uid));
});
