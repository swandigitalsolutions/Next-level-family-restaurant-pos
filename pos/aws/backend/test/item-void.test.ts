/**
 * #71 (S8-M1): a dish already saved to a table has gone to the kitchen, and a
 * drink is stock. Taking either off the bill is a void, as on any real POS: it
 * needs a reason and leaves a table.item_void row for the owner. Lines not yet
 * saved come and go freely.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { handler as kitchenHandler } from "../src/handlers/callable/kitchen";

beforeEach(resetDb);

async function call(handler: any, action: string, body: unknown, role = "billing") {
  const res: any = await handler(fakeEvent({ role, action, body, uid: await seedUser(await getPool(), role) }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

test("reducing a saved dish or drink needs a reason and is audited; a new line does not", async () => {
  const pool = await getPool();
  const dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 100 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol", "Beer"), name: "Beer", price: 180, taxRate: 18 });
  const { session } = (await call(billingHandler, "openTable", { table_id: await seedTable(pool, "T1") })).body;
  const save = async (items: unknown[], void_reason?: string) =>
    call(queriesHandler, "saveTableSession", { id: session.id, version: await sessionVersion(session.id), items, void_reason });
  const line = (item_id: string, kind: string, qty: number) => ({ item_id, item_kind: kind, qty });

  assert.equal((await save([line(dosa, "food", 3), line(beer, "alcohol", 2)])).status, 200);
  const refused = await save([line(dosa, "food", 1)]);
  assert.equal(refused.status, 422, "2 dosa and 2 beer off without a reason");
  assert.match(refused.body.error.message, /reason/i);
  assert.equal((await save([line(dosa, "food", 1)], "Guest changed mind")).status, 200);
  assert.equal((await save([line(dosa, "food", 4)])).status, 200, "adding needs no reason");

  const rows = (await pool.query("SELECT details FROM audit_log WHERE action='table.item_void' AND entity_id=$1 ORDER BY id", [session.id])).rows.map((r) => r.details);
  assert.deepEqual(rows, [
    { item: "Dosa", qty: 2, amount: 200, reason: "Guest changed mind" },
    { item: "Beer", qty: 2, amount: 360, reason: "Guest changed mind" },
  ]);
});

/* Owner ruling: what the kitchen has handed over (ticket DONE) is served and
   stays on the bill - no reason makes it removable. The till is told how many
   of each dish are served, to lock that part of the line. */
/** The kitchen hands over every open counter KOT of a table. */
async function serveAll(sessionId: string) {
  for (const t of (await (await getPool()).query("SELECT id FROM kitchen_tickets WHERE status<>'DONE' AND source_id LIKE $1", [sessionId + ":%"])).rows) {
    assert.equal((await call(kitchenHandler, "setKitchenTicketStatus", { id: t.id, status: "DONE" }, "kitchen")).status, 200);
  }
}

test("a served dish cannot be taken off the bill, even with a reason", async () => {
  const pool = await getPool();
  const dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 100 });
  const { session } = (await call(billingHandler, "openTable", { table_id: await seedTable(pool, "T2") })).body;
  const save = async (qty: number, void_reason?: string) =>
    call(queriesHandler, "saveTableSession", { id: session.id, version: await sessionVersion(session.id), items: [{ item_id: dosa, item_kind: "food", qty }], void_reason });
  await save(2);
  await serveAll(session.id);
  await save(3); // one more, not yet served
  const r = await save(1, "Guest changed mind");
  assert.equal(r.status, 422);
  assert.match(r.body.error.message, /served/i);
  assert.equal((await save(2, "Guest changed mind")).status, 200, "the unserved one can still be voided");
  const view = (await call(queriesHandler, "getTableSession", { id: session.id })).body;
  assert.deepEqual(view.served, { [dosa]: 2 });
});

/* #77: served travels with the dish. Moved to another table, a served dish is
   still served there; the units left behind keep only what was not moved. */
test("a moved served dish stays locked on its new table; the unserved rest stays voidable", async () => {
  const pool = await getPool();
  const dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 100 });
  const t1 = await seedTable(pool, "T1"), t2 = await seedTable(pool, "T2");
  const { session } = (await call(billingHandler, "openTable", { table_id: t1 })).body;
  const save = async (id: string, qty: number, void_reason?: string) =>
    call(queriesHandler, "saveTableSession", { id, version: await sessionVersion(id), items: qty ? [{ item_id: dosa, item_kind: "food", qty }] : [], void_reason });
  await save(session.id, 2);
  await serveAll(session.id);
  await save(session.id, 3); // a third, still cooking
  const moved = await call(billingHandler, "moveItems", { session_id: session.id, to_table_id: t2, version: await sessionVersion(session.id), lines: [{ index: 0, item_id: dosa, qty: 2 }] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const target = moved.body.to_session_id as string;
  const r = await save(target, 1, "Guest changed mind");
  assert.equal(r.status, 422, "the two served dosas moved with their served mark");
  assert.match(r.body.error.message, /served/i);
  assert.equal((await save(session.id, 0, "Guest changed mind")).status, 200, "the cooking one left behind can be voided");
});
