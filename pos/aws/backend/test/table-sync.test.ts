/**
 * Live table state: every change to a table (opened, saved, settled, released,
 * moved; an order created, accepted, rejected, cancelled) sends a ref-free
 * "tables.changed" signal, so every till and waiter tablet refetches its tables
 * without a page refresh.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem, sessionVersion } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { RealtimeHub } from "../src/server/wsHub";

type Frame = Record<string, unknown>;
const frames: Array<{ channel: string; payload: any }> = [];
const signals = () => frames.filter((f) => f.payload?.type === "tables.changed").map((f) => f.channel).sort();

function fakeSocket() {
  const got: Frame[] = [];
  return { got, readyState: 1, send(f: string) { got.push(JSON.parse(f)); }, on() {}, close() {}, ping() {} };
}

let pool: Awaited<ReturnType<typeof getPool>>;
let cashier: { role: string; uid: string };
let waiter: { role: string; uid: string };
let tableId: string; let dish: string;
async function call(module: string, action: string, who: { role: string; uid: string }, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  cashier = { role: "billing", uid: await seedUser(pool, "billing") };
  waiter = { role: "waiter", uid: await seedUser(pool, "waiter") };
  tableId = await seedTable(pool, "T1");
  dish = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 100 });
  frames.length = 0;
  setBroadcastSink((channel, payload) => { frames.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

test("the hub sends tables.changed to every waiter, carrying nothing else", () => {
  const hub = new RealtimeHub();
  const w1 = fakeSocket(); const w2 = fakeSocket(); const cook = fakeSocket();
  hub.add(w1 as any, "u1", "waiter"); hub.add(w2 as any, "u2", "waiter"); hub.add(cook as any, "u3", "kitchen");
  hub.publish("waiter", { type: "tables.changed", ref: "leak", items: ["leak"] });
  for (const s of [w1, w2]) {
    const f = s.got.filter((x) => x.type === "tables.changed");
    assert.equal(f.length, 1);
    assert.deepEqual(Object.keys(f[0]).sort(), ["channel", "serverTime", "type"]);
  }
  assert.equal(cook.got.filter((x) => x.type === "tables.changed").length, 0);
});

test("opening, saving, settling a table signals the tills and the waiters; reads and failures do not", async () => {
  const opened = await call("billing", "openTable", cashier, { table_id: tableId });
  assert.deepEqual(signals(), ["live_orders", "waiter"]);
  const sid = opened.body.session.id;
  frames.length = 0;
  await call("queries", "saveTableSession", cashier, { id: sid, version: await sessionVersion(sid), items: [{ item_kind: "food", item_id: dish, item_name: "Dosa", price: 100, qty: 1 }] });
  assert.deepEqual(signals(), ["live_orders", "waiter"]);
  frames.length = 0;
  await call("billing", "settleTable", cashier, { session_id: sid, payment_method: "cash" });
  assert.deepEqual(signals(), ["live_orders", "waiter"]);
  frames.length = 0;
  await call("queries", "listTables", cashier);
  await call("billing", "openTable", cashier, { table_id: "nope" });
  assert.deepEqual(signals(), []);
});

test("a waiter order created and rejected signals the tables", async () => {
  const o = await call("waiter", "createOrder", waiter, { tableId, clientRef: randomBytes(18).toString("base64url"), items: [{ id: dish, qty: 1 }] });
  assert.deepEqual(signals(), ["live_orders", "waiter"]);
  frames.length = 0;
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "none left" });
  assert.deepEqual(signals(), ["live_orders", "waiter"]);
});
