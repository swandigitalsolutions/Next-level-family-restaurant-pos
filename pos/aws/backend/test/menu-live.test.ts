import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem, sessionVersion } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";

/* #41 (R1-36): a menu change reaches open tills and waiter tablets at once
   (a content-free "menu.changed"), and the server prices from the current
   menu whatever price a stale till sends. */
type Who = { role: string; uid: string };
async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}
let pool: any, manager: Who, till: Who, cat: string, dosa: string, sent: Array<{ channel: string; payload: any }>;
beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  manager = { role: "manager", uid: await seedUser(pool, "manager", "boss") };
  till = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  cat = await seedCategory(pool, "food", "Mains");
  dosa = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 100 });
  sent = [];
  setBroadcastSink((channel, payload) => { sent.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

const reprice = (who: Who, price: number) =>
  call("catalogAdmin", "upsertCatalogItem", who, { id: dosa, kind: "food", category_id: cat, name: "Dosa", price, status: "active" });

test("a catalog write tells tills and waiters, with nothing in it; a refused write tells no one", async () => {
  const r = await reprice(manager, 150);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(sent.filter((s) => s.payload.type === "menu.changed").map((s) => [s.channel, Object.keys(s.payload)]), [["live_orders", ["type"]], ["waiter", ["type"]]]);
  sent = [];
  assert.equal((await reprice(till, 1)).status, 403);
  assert.equal(sent.length, 0);
});

test("a till still showing the old price is charged the new one, at save and at the counter", async () => {
  await reprice(manager, 150);
  const s = (await call("billing", "openTable", till, { table_id: await seedTable(pool, "T1") })).body.session;
  const saved = await call("queries", "saveTableSession", till, { id: s.id, version: await sessionVersion(s.id), items: [{ item_kind: "food", item_id: dosa, qty: 1, price: 100 }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.items[0].price, 150);
  const bill = await call("billing", "createBill", till, { type: "FOOD", items: [{ item_id: dosa, qty: 1, price: 100 }], gst_percent: 0, payment_method: "Cash" });
  assert.equal(bill.status, 200, JSON.stringify(bill.body));
  assert.equal(Number((await pool.query("SELECT subtotal FROM bills WHERE id=$1", [bill.body.id])).rows[0].subtotal), 150);
});
