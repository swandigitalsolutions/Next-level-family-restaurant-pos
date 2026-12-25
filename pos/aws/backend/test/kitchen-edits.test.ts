/**
 * 25 Dec 2026: the kitchen side of an approved waiter edit. The ticket shows
 * what changed until a cook taps Seen, and a revised KOT ("EDITED KOT") prints
 * once per edit, listing only the changes.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";

type Pool = Awaited<ReturnType<typeof getPool>>;
type Who = { role: string; uid: string; username: string };
const key = () => randomBytes(18).toString("base64url");
const frames: Array<{ channel: string; payload: any }> = [];

async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, username: who.username, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

let pool: Pool;
let w1: Who; let cashier: Who; let cook: Who;
let t5: string; let tikka: string; let roll: string; let dal: string;

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  await pool.query("UPDATE counters SET value=0");
  w1 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1"), username: "waiter1" };
  cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier"), username: "cashier" };
  cook = { role: "kitchen", uid: await seedUser(pool, "kitchen", "cook"), username: "cook" };
  t5 = await seedTable(pool, "T05");
  const food = await seedCategory(pool, "food", "Mains");
  tikka = await seedItem(pool, { kind: "food", categoryId: food, name: "Chicken Tikka", price: 200 });
  roll = await seedItem(pool, { kind: "food", categoryId: food, name: "Veg Roll", price: 80 });
  dal = await seedItem(pool, { kind: "food", categoryId: food, name: "Dal Fry", price: 100 });
  frames.length = 0;
  setBroadcastSink((channel, payload: any) => { frames.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

/** A waiter order, accepted; returns its ref and its ticket id. */
async function acceptedOrder() {
  const p = await call("waiter", "createOrder", w1, { tableId: t5, clientRef: key(), items: [{ id: tikka, qty: 2 }, { id: roll, qty: 1 }] });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const a = await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: p.body.ref });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const t = (await pool.query("SELECT id FROM kitchen_tickets WHERE source_id=$1", [p.body.ref])).rows[0];
  return { ref: p.body.ref as string, ticketId: t.id as string };
}
async function approvedEdit(ref: string, items: unknown) {
  const e = await call("waiter", "editOrder", w1, { ref, items, clientRef: key() });
  assert.equal(e.status, 200, JSON.stringify(e.body));
  const a = await call("qrOrdersAdmin", "approveChangeRequest", cashier, { id: e.body.order.pending_request.id });
  assert.equal(a.status, 200, JSON.stringify(a.body));
}
const printEdit = (id: string) => call("kitchen", "printKot", cook, { id, edit: true });

test("printKot edit lists only the changes, + added and − removed, with no prices", async () => {
  const { ref, ticketId } = await acceptedOrder();
  await approvedEdit(ref, [{ id: tikka, qty: 1 }, { id: dal, qty: 1, note: "no garlic" }]);
  const r = await printEdit(ticketId);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.edited, true);
  assert.equal(r.body.reprint, false);
  assert.equal(r.body.kot_no, "K-0001", "the same KOT number");
  assert.deepEqual(r.body.lines, [
    { name: "Dal Fry", qty: 1, note: "no garlic", sign: "+" },
    { name: "Chicken Tikka", qty: 1, note: "", sign: "−" },
    { name: "Veg Roll", qty: 1, note: "", sign: "−" },
  ]);
  assert.equal(r.body.total, undefined);
  assert.ok(r.body.lines.every((l: any) => l.rate === undefined));
});

test("the first edit print is not a reprint; the second is, and is audited", async () => {
  const { ref, ticketId } = await acceptedOrder();
  await approvedEdit(ref, [{ id: tikka, qty: 3 }, { id: roll, qty: 1 }]);
  assert.equal((await printEdit(ticketId)).body.reprint, false);
  const again = await printEdit(ticketId);
  assert.equal(again.body.reprint, true);
  const audit = (await pool.query("SELECT details FROM audit_log WHERE action='kot.reprint' AND entity_id=$1", [ticketId])).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].details.edit, true);
});

test("after a second approved edit, the next edit print is new again", async () => {
  const { ref, ticketId } = await acceptedOrder();
  await approvedEdit(ref, [{ id: tikka, qty: 3 }, { id: roll, qty: 1 }]);
  assert.equal((await printEdit(ticketId)).body.reprint, false);
  await approvedEdit(ref, [{ id: tikka, qty: 3 }]);
  const r = await printEdit(ticketId);
  assert.equal(r.body.reprint, false);
  assert.deepEqual(r.body.lines, [{ name: "Veg Roll", qty: 1, note: "", sign: "−" }]);
});

test("an edit print of a ticket never edited is refused", async () => {
  const { ticketId } = await acceptedOrder();
  const r = await printEdit(ticketId);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.message, "This ticket has not been edited.");
});

test("the ticket shows the edit until a cook taps Seen; Seen is idempotent and tells the other screens", async () => {
  const { ref, ticketId } = await acceptedOrder();
  await approvedEdit(ref, [{ id: tikka, qty: 3 }, { id: roll, qty: 1 }]);
  const list = await call("queries", "listKitchenTickets", cook, {});
  const row = (list.body.tickets ?? list.body).find((t: any) => t.id === ticketId);
  assert.ok(row?.edited_at, JSON.stringify(list.body).slice(0, 300));
  assert.equal(row.edit_seen, false);
  assert.deepEqual(row.edit_changes.added.map((x: any) => [x.name, x.qty]), [["Chicken Tikka", 1]]);
  frames.length = 0;
  const s = await call("kitchen", "markEditSeen", cook, { id: ticketId });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.edit_seen, true);
  assert.ok(frames.some((f) => f.channel === "kitchen" && f.payload.type === "ticket.updated" && f.payload.ticket.id === ticketId));
  const again = await call("kitchen", "markEditSeen", cook, { id: ticketId });
  assert.equal(again.status, 200);
  assert.equal(again.body.edit_seen, true);
  assert.equal((await call("kitchen", "markEditSeen", w1, { id: ticketId })).status, 403);
  // A new edit shows again.
  await approvedEdit(ref, [{ id: tikka, qty: 3 }]);
  const t = (await pool.query("SELECT edit_seen_at FROM kitchen_tickets WHERE id=$1", [ticketId])).rows[0];
  assert.equal(t.edit_seen_at, null);
});

test("a normal printKot is unchanged: the whole order, first print then reprint", async () => {
  const { ticketId } = await acceptedOrder();
  const r = await call("kitchen", "printKot", cook, { id: ticketId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reprint, false);
  assert.equal(r.body.edited, undefined);
  assert.deepEqual(r.body.lines.map((l: any) => [l.name, l.qty, l.sign]), [["Chicken Tikka", 2, undefined], ["Veg Roll", 1, undefined]]);
});
