/**
 * F1: dishes the cashier saves to a table at the counter go to the kitchen,
 * like an accepted QR order. Only food newly added since the last save is
 * sent; bar items and lines from a waiter order (which have their own KOT)
 * never are.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { handler as waiterHandler } from "../src/handlers/callable/waiter";
import { handler as kitchenHandler } from "../src/handlers/callable/kitchen";
import { handler as qrAdminHandler } from "../src/handlers/callable/qrOrdersAdmin";

beforeEach(resetDb);

async function call(handler: any, action: string, body: unknown, role = "billing", uid?: string) {
  uid ??= await seedUser(await getPool(), role);
  const res: any = await handler(fakeEvent({ role, action, body, uid }));
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body);
}

async function setup() {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Beer");
  const ids = {
    dosa: await seedItem(pool, { kind: "food", categoryId: food, name: "Dosa", price: 100 }),
    tikka: await seedItem(pool, { kind: "food", categoryId: food, name: "Tikka", price: 200 }),
    beer: await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Beer", price: 180, taxRate: 18 }),
  };
  const tableId = await seedTable(pool, "T6");
  const { session } = await call(billingHandler, "openTable", { table_id: tableId });
  return { ids, tableId, sessionId: session.id as string };
}

const line = (item_id: string, qty: number, kind = "food", order_ref?: string) => ({ item_kind: kind, item_id, qty, order_ref });
const save = async (id: string, items: unknown[], void_reason?: string) =>
  call(queriesHandler, "saveTableSession", { id, version: await sessionVersion(id), items, void_reason });
const tickets = async () => (await (await getPool()).query("SELECT * FROM kitchen_tickets WHERE source='counter' ORDER BY created_at")).rows;

test("saving two dishes sends one ticket with both, labelled with the table", async () => {
  const { ids, sessionId } = await setup();
  await save(sessionId, [line(ids.dosa, 2), line(ids.tikka, 1)]);
  const t = await tickets();
  assert.equal(t.length, 1);
  assert.equal(t[0].table_label, "T6");
  assert.equal(t[0].status, "QUEUED");
  assert.deepEqual(t[0].items.map((i: any) => [i.name, i.qty]), [["Dosa", 2], ["Tikka", 1]]);
});

test("saving again sends only what was added: +1 Dosa is a new ticket of 1; an unchanged save sends nothing", async () => {
  const { ids, sessionId } = await setup();
  await save(sessionId, [line(ids.dosa, 2), line(ids.tikka, 1)]);
  await save(sessionId, [line(ids.dosa, 3), line(ids.tikka, 1)]);
  await save(sessionId, [line(ids.dosa, 3), line(ids.tikka, 1)]);
  await save(sessionId, [line(ids.dosa, 1)], "Guest changed mind"); // fewer or removed: nothing
  const t = await tickets();
  assert.equal(t.length, 2);
  assert.deepEqual(t[1].items.map((i: any) => [i.name, i.qty]), [["Dosa", 1]]);
});

test("bar items never go to the kitchen", async () => {
  const { ids, sessionId } = await setup();
  await save(sessionId, [line(ids.beer, 2, "alcohol")]);
  assert.equal((await tickets()).length, 0);
});

test("a line from a waiter order is not sent again: it has its own KOT", async () => {
  const { ids, tableId, sessionId } = await setup();
  const pool = await getPool();
  const w = await seedUser(pool, "waiter", "waiter1");
  await pool.query(
    `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, status, subtotal, tax, grand_total, date_key, items, origin, waiter_uid, waiter_username, table_session_id)
     VALUES ('ref1','WTR-000001',$1,'T6','ACCEPTED',100,0,100,'2026-12-02','[]','waiter',$2,'waiter1',$3)`,
    [tableId, w, sessionId],
  );
  // as accept stores it: the line tagged with its order
  await pool.query("UPDATE table_sessions SET items=$2 WHERE id=$1", [sessionId, JSON.stringify([{ kind: "food", itemId: ids.dosa, itemName: "Dosa", price: 100, qty: 1, lineTotal: 100, src: { kind: "qr", ref: "ref1" } }])]);
  await save(sessionId, [line(ids.dosa, 1, "food", "ref1")]);
  assert.equal((await tickets()).length, 0);
});

/* A tag is trusted only for what that order really put on the bill. */
async function acceptedWaiterOrder() {
  const s = await setup();
  const pool = await getPool();
  const w = await seedUser(pool, "waiter", "waiter1");
  const placed: any = await waiterHandler(fakeEvent({ role: "waiter", uid: w, action: "createOrder", body: { tableId: s.tableId, clientRef: "c".repeat(24), items: [{ id: s.ids.dosa, qty: 1 }] } }));
  const ref = JSON.parse(placed.body).ref as string;
  await call(kitchenHandler, "acceptOrderToKitchen", { source: "qr", id: ref });
  return { ...s, ref };
}
const stored = async (id: string) => (await (await getPool()).query("SELECT items FROM table_sessions WHERE id=$1", [id])).rows[0].items;

test("a new line tagged with an existing waiter order still goes to the kitchen, and that order's cancel leaves it on the bill", async () => {
  const { ids, sessionId, ref } = await acceptedWaiterOrder();
  await save(sessionId, [line(ids.dosa, 1, "food", ref), line(ids.tikka, 2, "food", ref)]);
  const t = await tickets();
  assert.deepEqual(t.map((k: any) => k.items.map((i: any) => [i.name, i.qty])), [[["Tikka", 2]]]);
  await call(qrAdminHandler, "setQrOrderStatus", { ref, status: "CANCELLED", reason: "guest left" });
  assert.deepEqual((await stored(sessionId)).map((l: any) => [l.itemName, l.qty]), [["Tikka", 2]]);
});

test("raising a tagged line's qty sends the extra to the kitchen; the tag keeps only the order's own qty", async () => {
  const { ids, sessionId, ref } = await acceptedWaiterOrder();
  await save(sessionId, [line(ids.dosa, 3, "food", ref)]);
  const t = await tickets();
  assert.deepEqual(t.map((k: any) => k.items.map((i: any) => [i.name, i.qty])), [[["Dosa", 2]]]);
  assert.deepEqual((await stored(sessionId)).map((l: any) => [l.qty, l.src?.ref ?? null]), [[1, ref], [2, null]]);
  assert.equal(Number((await (await getPool()).query("SELECT grand_total FROM table_sessions WHERE id=$1", [sessionId])).rows[0].grand_total), 300);
});

test("the kitchen sees the counter ticket with no money on it", async () => {
  const { ids, sessionId } = await setup();
  await save(sessionId, [line(ids.dosa, 2)]);
  const { tickets: list } = await call(queriesHandler, "listKitchenTickets", {}, "kitchen");
  assert.equal(list.length, 1);
  assert.equal(list[0].table_label, "T6");
  assert.doesNotMatch(JSON.stringify(list), /price|total/i);
});

/* Direct and cafe sales have no table to save: the bill itself sends the food. */
test("a direct food sale and a cafe sale each send one KOT; a retry never sends a second; a bar sale sends none", async () => {
  const { ids } = await setup();
  const pool = await getPool();
  const chai = await seedItem(pool, { kind: "cafe", categoryId: await seedCategory(pool, "cafe", "Tea"), name: "Chai", price: 20 });
  const sale = { type: "FOOD", items: [{ item_id: ids.dosa, qty: 2 }], customer_name: "Ravi", client_ref: "d".repeat(24) };
  const till = await seedUser(pool, "billing", "till1");
  const food = await call(billingHandler, "createBill", sale, "billing", till);
  assert.equal((await call(billingHandler, "createBill", sale, "billing", till)).id, food.id);
  const cafe = await call(billingHandler, "createBill", { type: "CAFE", items: [{ item_id: chai, qty: 1 }] }, "cafe_billing");
  await call(billingHandler, "createBill", { type: "ALCOHOL", items: [{ item_id: ids.beer, qty: 1 }] });
  const t = await tickets();
  assert.deepEqual(t.map((k: any) => [k.ref, k.source_id, k.table_label, k.customer_name, k.items.map((i: any) => [i.name, i.qty])]), [
    [food.bill_no, food.id, null, "Ravi", [["Dosa", 2]]],
    [cafe.bill_no, cafe.id, null, "", [["Chai", 1]]],
  ]);
  assert.deepEqual(t.map((k: any) => k.kot_no), [1, 2]);
  for (const status of ["PREPARING", "READY", "DONE"]) await call(kitchenHandler, "setKitchenTicketStatus", { id: t[0].id, status }, "kitchen");
  assert.equal((await tickets())[0].status, "DONE");
});

test("cancelling a direct sale's bill stops its cooking; food already handed over stays Done", async () => {
  const { ids } = await setup();
  const one = await call(billingHandler, "createBill", { type: "FOOD", items: [{ item_id: ids.dosa, qty: 1 }] });
  const two = await call(billingHandler, "createBill", { type: "FOOD", items: [{ item_id: ids.tikka, qty: 1 }] });
  const second = (await tickets())[1].id;
  for (const status of ["PREPARING", "READY", "DONE"]) await call(kitchenHandler, "setKitchenTicketStatus", { id: second, status }, "kitchen");
  for (const b of [one, two]) {
    const v = await call(billingHandler, "voidBill", { bill_id: b.id, reason: "Wrong order" }, "manager");
    assert.ok(!("closed_ticket" in v));
  }
  assert.deepEqual((await tickets()).map((k: any) => k.status), ["CANCELLED", "DONE"]);
});
