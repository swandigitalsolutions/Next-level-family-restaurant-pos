/**
 * A screen coming back from an outage can repeat an action. However many
 * requests land together, one order makes one ticket and one kitchen alarm.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach, after } from "node:test";
import { randomUUID } from "crypto";
import { getPool } from "../src/lib/db";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { handler as kitchenHandler } from "../src/handlers/callable/kitchen";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { fakeEvent, resetDb, seedTable, seedUser } from "./_helpers";

let alarms: Array<{ channel: string; type: string }> = [];

before(async () => {
  await getPool();
  setBroadcastSink((channel: string, payload: any) => {
    alarms.push({ channel, type: payload.type });
  });
});
after(() => setBroadcastSink(null as never));
beforeEach(async () => {
  alarms = [];
  await resetDb();
});

async function seedOrders(count: number): Promise<string[]> {
  const pool = await getPool();
  const tableId = await seedTable(pool, "T1");
  const refs: string[] = [];
  for (let i = 1; i <= count; i++) {
    const ref = randomUUID().replace(/-/g, "");
    refs.push(ref);
    await pool.query(
      `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, customer_name, status, subtotal, tax, grand_total, pushed_to_bill, created_at, updated_at, date_key, items)
       VALUES ($1,$2,$3,'T1','Guest','NEW',100,0,100,false,now(),now(),'2026-01-01',$4)`,
      [ref, `QR-${String(i).padStart(6, "0")}`, tableId, JSON.stringify([{ itemName: "Dosa", kind: "food", qty: 1 }])],
    );
  }
  return refs;
}

test("the same order accepted from many screens at once makes one ticket and one alarm", async () => {
  const [ref] = await seedOrders(1);
  const pool = await getPool();
  const uid = await seedUser(pool, "billing");
  const results: any[] = await Promise.all(
    Array.from({ length: 8 }, () =>
      kitchenHandler(fakeEvent({ role: "billing", uid, action: "acceptOrderToKitchen", body: { source: "qr", id: ref } })),
    ),
  );
  for (const r of results) assert.equal(r.statusCode, 200, r.body);
  assert.equal(new Set(results.map((r) => JSON.parse(r.body).id)).size, 1, "every caller gets the same ticket");
  const tickets = await pool.query("SELECT count(*)::int AS n FROM kitchen_tickets WHERE source_id=$1", [ref]);
  assert.equal(tickets.rows[0].n, 1);
  assert.equal(alarms.filter((a) => a.channel === "kitchen" && a.type === "ticket.created").length, 1);
});

test("different orders accepted together each make exactly one ticket", async () => {
  const refs = await seedOrders(12);
  const pool = await getPool();
  const uid = await seedUser(pool, "billing");
  const results: any[] = await Promise.all(
    refs.map((id) => kitchenHandler(fakeEvent({ role: "billing", uid, action: "acceptOrderToKitchen", body: { source: "qr", id } }))),
  );
  for (const r of results) assert.equal(r.statusCode, 200, r.body);
  const tickets = await pool.query("SELECT count(*)::int AS n, count(DISTINCT source_id)::int AS orders FROM kitchen_tickets");
  assert.deepEqual(tickets.rows[0], { n: 12, orders: 12 });
  assert.equal(alarms.filter((a) => a.type === "ticket.created").length, 12);
});

test("the catch-up reads return what is waiting and drop what has been accepted", async () => {
  const [first, second] = await seedOrders(2);
  const pool = await getPool();
  const billing = await seedUser(pool, "billing");
  await kitchenHandler(fakeEvent({ role: "billing", uid: billing, action: "acceptOrderToKitchen", body: { source: "qr", id: first } }));

  const newOrders: any = await queriesHandler(
    fakeEvent({ role: "billing", uid: billing, action: "qrAdminOrders", body: { status: "NEW", scope: "all" } }),
  );
  assert.equal(newOrders.statusCode, 200, newOrders.body);
  assert.deepEqual(JSON.parse(newOrders.body).orders.map((o: any) => o.public_ref), [second]);

  const cook = await seedUser(pool, "kitchen");
  const open: any = await queriesHandler(fakeEvent({ role: "kitchen", uid: cook, action: "listKitchenTickets", body: { scope: "open" } }));
  assert.equal(open.statusCode, 200, open.body);
  const tickets = JSON.parse(open.body).tickets;
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].status, "QUEUED");
  assert.equal(tickets[0].source_id, first);
  assert.equal(JSON.stringify(tickets).includes("grand_total"), false, "still no money for the kitchen");
});
