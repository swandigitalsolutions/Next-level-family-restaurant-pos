import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem, sessionVersion } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { KOT } from "../src/lib/config";

/* #39 (R1-35): every kitchen ticket - waiter, guest or counter - carries a
   short KOT number for the restaurant day (K-0001...), so a counter KOT no
   longer shows only "COUNTER". The order ref stays as well. */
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
const accepted = async () => {
  const ref = (await call("waiter", "createOrder", waiter, { tableId: tbl, clientRef: randomBytes(18).toString("base64url"), items: [{ id: dosa, qty: 1 }] })).body.ref;
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: ref })).status, 200);
  return ref as string;
};

test("waiter and counter KOTs are numbered K-0001, K-0002... and keep their ref", async () => {
  await pool.query("INSERT INTO kitchen_tickets (id, source, source_id, ref, items, date_key, kot_no, created_at) VALUES ('old','counter','x','COUNTER','[]','2000-01-01',7,'2000-01-01')");
  const ref = await accepted();
  const sid = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].table_session_id;
  const v = await sessionVersion(sid);
  assert.equal((await call("queries", "saveTableSession", till, { id: sid, version: v, items: [{ item_kind: "food", item_id: dosa, qty: 1, order_ref: ref }, { item_kind: "food", item_id: dosa, qty: 1 }] })).status, 200);
  const tickets = (await call("queries", "listKitchenTickets", cook)).body.tickets;
  assert.deepEqual(tickets.map((t: any) => [t.kot_no, t.ref === "COUNTER" ? "COUNTER" : t.ref === ref || t.source_id === ref]), [["K-0001", true], ["K-0002", "COUNTER"]]);
});

test("ten accepts at once get ten distinct numbers, 1 to 10", async () => {
  const refs = [];
  for (let i = 0; i < 10; i++) refs.push((await call("waiter", "createOrder", waiter, { tableId: tbl, clientRef: randomBytes(18).toString("base64url"), items: [{ id: dosa, qty: 1 }] })).body.ref);
  const rs = await Promise.all(refs.map((id) => call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id })));
  assert.ok(rs.every((r) => r.status === 200), JSON.stringify(rs.map((r) => r.body)));
  const nos = (await pool.query("SELECT kot_no FROM kitchen_tickets ORDER BY kot_no")).rows.map((r: any) => r.kot_no);
  assert.deepEqual(nos, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

/* #13: the printed KOT carries qty × rate = amount and a total (the owner's
   choice, KOT_SHOW_PRICES, default on); off, it carries no money. The kitchen
   SCREEN never gets a price either way. */
test("#13 printKot: waiter and counter KOTs with rate, amount and total; the screen still shows none", async () => {
  const ref = await accepted();
  const sid = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].table_session_id;
  assert.equal((await call("queries", "saveTableSession", till, { id: sid, version: await sessionVersion(sid), items: [{ item_kind: "food", item_id: dosa, qty: 1, order_ref: ref }, { item_kind: "food", item_id: dosa, qty: 3 }] })).status, 200);
  const tickets = (await call("queries", "listKitchenTickets", cook)).body.tickets;
  assert.doesNotMatch(JSON.stringify(tickets), /rate|amount|total|price/i);
  const [w, c] = await Promise.all(tickets.map(async (t: any) => (await call("kitchen", "printKot", cook, { id: t.id })).body));
  assert.deepEqual([w.kot_no, w.table_label, w.ordered_by, w.lines, w.total], ["K-0001", "T1", "waiter1", [{ name: "Dosa", qty: 1, note: "", rate: 100, amount: 100 }], 100]);
  assert.deepEqual([c.kot_no, c.lines, c.total], ["K-0002", [{ name: "Dosa", qty: 3, note: "", rate: 100, amount: 300 }], 300]);
  assert.ok(w.ref && w.created_at);
});

test("#13 printKot with KOT_SHOW_PRICES=false: no money at all", async () => {
  const ref = await accepted();
  const id = (await pool.query("SELECT id FROM kitchen_tickets WHERE source_id=$1", [ref])).rows[0].id;
  KOT.showPrices = false;
  try {
    const k = (await call("kitchen", "printKot", cook, { id })).body;
    assert.deepEqual(k.lines, [{ name: "Dosa", qty: 1, note: "" }]);
    assert.equal("total" in k, false);
  } finally {
    KOT.showPrices = true;
  }
});

/* #58: a ticket from before rates were stored prints no money, not ₹0.00. */
test("#58 printKot: a ticket with a line that has no stored rate prints no prices", async () => {
  await pool.query(`INSERT INTO kitchen_tickets (id, source, source_id, ref, items, date_key, kot_no) VALUES ('legacy','counter','s:x','COUNTER','[{"name":"Dosa","kind":"food","qty":2,"note":""}]','2026-12-06',9)`);
  const k = (await call("kitchen", "printKot", cook, { id: "legacy" })).body;
  assert.deepEqual([k.lines, "total" in k], [[{ name: "Dosa", qty: 2, note: "" }], false]);
});

/* #56: a reprint is marked on the slip and audited (a second KOT is a classic way to cook food off the bill); an auto-print is not. */
test("#56 printKot: a reprint says REPRINT and is audited with the ticket, KOT no and who", async () => {
  const ref = await accepted();
  const id = (await pool.query("SELECT id FROM kitchen_tickets WHERE source_id=$1", [ref])).rows[0].id;
  assert.equal((await call("kitchen", "printKot", cook, { id })).body.reprint, false);
  assert.equal((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='kot.reprint'")).rows[0].n, 0);
  assert.equal((await call("kitchen", "printKot", cook, { id, reprint: true })).body.reprint, true);
  const a = (await pool.query("SELECT actor_uid, entity_id, details FROM audit_log WHERE action='kot.reprint'")).rows;
  assert.deepEqual(a.map((r: any) => [r.actor_uid, r.entity_id, r.details.kot_no]), [[cook.uid, id, "K-0001"]]);
});

/* #63: the server decides what is a reprint, whatever the client says: a
   second print of the same ticket is a REPRINT, audited, even from a client
   claiming a first print; a client claiming a reprint on the first print gets
   a normal KOT. */
test("#63 printKot: the server, not the client, decides reprint", async () => {
  const ref = await accepted();
  const id = (await pool.query("SELECT id FROM kitchen_tickets WHERE source_id=$1", [ref])).rows[0].id;
  assert.equal((await call("kitchen", "printKot", cook, { id, reprint: true })).body.reprint, false, "the first print is the KOT");
  assert.equal((await call("kitchen", "printKot", cook, { id, reprint: false })).body.reprint, true, "a second print is a reprint");
  assert.equal((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='kot.reprint'")).rows[0].n, 1);
});
