/**
 * 25 Dec 2026: a waiter edits or deletes their own order.
 *
 * - Pending (not yet accepted): Edit replaces the order in place, no approval.
 * - Accepted, until the food is served (ticket QUEUED/PREPARING/READY, table
 *   bill open): Edit and Delete send a request to billing (migration 024).
 *   Approval is billing.ts/qrOrdersAdmin (waiter-edit-approval.test.ts).
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { diffOrderLines, keepOriginalPrices, type OrderLine } from "../src/lib/orderChange";

type Pool = Awaited<ReturnType<typeof getPool>>;
type Who = { role: string; uid: string; username: string };
const key = () => randomBytes(18).toString("base64url");
const frames: Array<{ channel: string; payload: any }> = [];

async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, username: who.username, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

let pool: Pool;
let w1: Who; let w2: Who; let cashier: Who; let cook: Who;
let t5: string;
let tikka: string; let roll: string; let dal: string;

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  await pool.query("UPDATE counters SET value=0");
  w1 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1"), username: "waiter1" };
  w2 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter2"), username: "waiter2" };
  cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier"), username: "cashier" };
  cook = { role: "kitchen", uid: await seedUser(pool, "kitchen", "cook"), username: "cook" };
  t5 = await seedTable(pool, "T05");
  const food = await seedCategory(pool, "food", "Mains");
  tikka = await seedItem(pool, { kind: "food", categoryId: food, name: "Chicken Tikka", price: 200 });
  roll = await seedItem(pool, { kind: "food", categoryId: food, name: "Veg Roll", price: 80 });
  dal = await seedItem(pool, { kind: "food", categoryId: food, name: "Dal Fry", price: 100 });
  frames.length = 0;
  setBroadcastSink((channel, payload: any) => { if (payload?.type !== "tables.changed") frames.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

async function place(items: Array<{ id: string; qty: number; note?: string }> = [{ id: tikka, qty: 2 }, { id: roll, qty: 1 }], who: Who = w1) {
  const r = await call("waiter", "createOrder", who, { tableId: t5, clientRef: key(), items });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.ref as string;
}
const accept = async (ref: string) => {
  const r = await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: ref });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const ticketOf = async (ref: string) => (await pool.query("SELECT * FROM kitchen_tickets WHERE source_id=$1", [ref])).rows[0];
const kitchenTo = async (ref: string, status: string) => {
  const r = await call("kitchen", "setKitchenTicketStatus", cook, { id: (await ticketOf(ref)).id, status });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const orderRow = async (ref: string) => (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref])).rows[0];
const requests = async (ref: string) => (await pool.query("SELECT * FROM order_change_requests WHERE order_ref=$1 ORDER BY requested_at", [ref])).rows;
const edit = (ref: string, items: unknown, who: Who = w1, clientRef = key()) => call("waiter", "editOrder", who, { ref, items, clientRef });

/* ── pure helpers ─────────────────────────────────────────────────────── */

const L = (itemId: string, qty: number, price = 100, note?: string): OrderLine => ({ itemId, itemName: itemId.toUpperCase(), kind: "food", qty, price, taxRate: 0, lineTotal: price * qty, ...(note ? { note } : {}) });

test("diffOrderLines: added, removed, quantity up and down, summed per item; a note-only change is no change", () => {
  assert.deepEqual(diffOrderLines([L("a", 2)], [L("a", 2), L("b", 1, 100, "no onion")]), { added: [{ itemId: "b", name: "B", qty: 1, note: "no onion" }], removed: [] });
  assert.deepEqual(diffOrderLines([L("a", 2), L("b", 1)], [L("a", 2)]), { added: [], removed: [{ itemId: "b", name: "B", qty: 1 }] });
  assert.deepEqual(diffOrderLines([L("a", 2)], [L("a", 3)]), { added: [{ itemId: "a", name: "A", qty: 1, note: "" }], removed: [] });
  assert.deepEqual(diffOrderLines([L("a", 3)], [L("a", 1)]), { added: [], removed: [{ itemId: "a", name: "A", qty: 2 }] });
  assert.deepEqual(diffOrderLines([L("a", 1), L("a", 1)], [L("a", 2)]), { added: [], removed: [] });
  assert.deepEqual(diffOrderLines([L("a", 2)], [L("a", 2, 100, "extra spicy")]), { added: [], removed: [] });
});

test("keepOriginalPrices: dishes already on the order keep the price they were ordered at; new ones take the menu", () => {
  const current = [L("a", 1, 200)];
  const priced = [L("a", 2, 250), L("b", 1, 90)];
  const kept = keepOriginalPrices(current, priced);
  assert.deepEqual(kept.map((l) => [l.itemId, l.price, l.lineTotal]), [["a", 200, 400], ["b", 90, 90]]);
});

/* ── a pending order: edited in place ────────────────────────────────── */

test("editOrder on a NEW order edits it in place, sets edited_at, audits the diff and rings billing", async () => {
  const ref = await place();
  frames.length = 0;
  const r = await edit(ref, [{ id: tikka, qty: 1 }, { id: dal, qty: 2, note: "less oil" }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.mode, "edited");
  assert.equal(r.body.order.edited, true);
  assert.deepEqual([r.body.order.subtotal, r.body.order.grand_total], [400, 400]);
  const row = await orderRow(ref);
  assert.equal(row.status, "NEW");
  assert.ok(row.edited_at);
  assert.deepEqual(row.items.map((l: any) => [l.itemName, l.qty, l.note ?? null]), [["Chicken Tikka", 1, null], ["Dal Fry", 2, "less oil"]]);
  assert.equal(Number(row.grand_total), 400);
  const audit = (await pool.query("SELECT details FROM audit_log WHERE action='waiter_order.edit' AND entity_id=$1", [ref])).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual(audit[0].details.diff.removed.map((x: any) => [x.name, x.qty]), [["Chicken Tikka", 1], ["Veg Roll", 1]]);
  const ring = frames.find((f) => f.channel === "live_orders" && f.payload.type === "qr_order.edited");
  assert.ok(ring, JSON.stringify(frames));
  assert.equal(ring!.payload.ref, `${ref}:${new Date(row.edited_at).getTime()}`);
});

test("editOrder racing an accept: the row lock decides, and a lost race says to send a request", async () => {
  const ref = await place();
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [ref]);
    await holder.query("UPDATE qr_orders SET status='ACCEPTED' WHERE public_ref=$1", [ref]);
    const pending = edit(ref, [{ id: tikka, qty: 1 }]);
    await new Promise((r) => setTimeout(r, 300));
    await holder.query("COMMIT");
    const r = await pending;
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.message, "Billing just accepted this order. Send an edit request instead.");
  } finally {
    holder.release();
  }
  assert.equal((await orderRow(ref)).edited_at, null);
});

test("editOrder: an unchanged list and an empty list are refused, saying what to do", async () => {
  const ref = await place();
  const same = await edit(ref, [{ id: tikka, qty: 2 }, { id: roll, qty: 1 }]);
  assert.equal(same.status, 422);
  assert.equal(same.body.error.message, "No changes to send.");
  const empty = await edit(ref, []);
  assert.equal(empty.status, 422);
  assert.equal(empty.body.error.message, "To remove everything, delete the order instead.");
});

test("another waiter's order answers 404, for edit, delete and withdraw alike", async () => {
  const ref = await place();
  assert.equal((await edit(ref, [{ id: tikka, qty: 1 }], w2)).status, 404);
  assert.equal((await call("waiter", "requestDelete", w2, { ref, reason: "x", clientRef: key() })).status, 404);
  assert.equal((await call("waiter", "withdrawRequest", w2, { ref })).status, 404);
  assert.equal((await call("waiter", "editOrder", cashier, { ref, items: [{ id: tikka, qty: 1 }], clientRef: key() })).status, 403);
});

/* ── an accepted order: a request to billing ─────────────────────────── */

test("editOrder on an ACCEPTED order creates one PENDING request with kept prices, and leaves the order and bill alone", async () => {
  const ref = await place();
  await accept(ref);
  await pool.query("UPDATE catalog SET price=260 WHERE id=$1", [tikka]); // the menu changed since
  frames.length = 0;
  const r = await edit(ref, [{ id: tikka, qty: 3 }, { id: dal, qty: 1 }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.mode, "requested");
  const reqs = await requests(ref);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].kind, "edit");
  assert.equal(reqs[0].status, "PENDING");
  assert.equal(reqs[0].requested_by_uid, w1.uid);
  assert.deepEqual(reqs[0].items.map((l: any) => [l.itemName, l.qty, l.price]), [["Chicken Tikka", 3, 200], ["Dal Fry", 1, 100]]);
  assert.deepEqual(r.body.order.pending_request, { id: reqs[0].id, kind: "edit", requested_at: new Date(reqs[0].requested_at).toISOString() });
  const row = await orderRow(ref);
  assert.deepEqual(row.items.map((l: any) => l.qty), [2, 1]);
  assert.equal(row.edited_at, null);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.edit_requested' AND entity_id=$1", [ref])).rowCount, 1);
  const ring = frames.find((f) => f.channel === "live_orders" && f.payload.type === "qr_order.change_requested");
  assert.deepEqual(ring?.payload, { type: "qr_order.change_requested", ref: reqs[0].id });
});

test("the same clientRef sent twice is the same request, deduplicated; a second request while one waits is refused", async () => {
  const ref = await place();
  await accept(ref);
  const k = key();
  const first = await edit(ref, [{ id: tikka, qty: 1 }], w1, k);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const again = await edit(ref, [{ id: tikka, qty: 1 }], w1, k);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.deduplicated, true);
  assert.equal((await requests(ref)).length, 1);
  const other = await edit(ref, [{ id: tikka, qty: 3 }]);
  assert.equal(other.status, 409);
  assert.equal(other.body.error.message, "An edit or delete for this order is already waiting for billing.");
});

test("an edit request may remove a dish that has since sold out", async () => {
  const ref = await place();
  await accept(ref);
  await pool.query("UPDATE catalog SET stock_qty=0 WHERE id=$1", [roll]);
  const r = await edit(ref, [{ id: tikka, qty: 2 }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const more = await call("waiter", "withdrawRequest", w1, { ref });
  assert.equal(more.status, 200);
  const add = await edit(ref, [{ id: tikka, qty: 2 }, { id: roll, qty: 2 }]);
  assert.equal(add.status, 422, "adding more of a sold-out dish is still refused");
});

test("once the food is served (DONE) the waiter is told to ask billing", async () => {
  const ref = await place();
  await accept(ref);
  await kitchenTo(ref, "PREPARING");
  await kitchenTo(ref, "READY");
  const ready = await edit(ref, [{ id: tikka, qty: 1 }]);
  assert.equal(ready.status, 200, "READY is still before serving: " + JSON.stringify(ready.body));
  await call("waiter", "withdrawRequest", w1, { ref });
  await kitchenTo(ref, "DONE");
  const done = await edit(ref, [{ id: tikka, qty: 1 }]);
  assert.equal(done.status, 409);
  assert.equal(done.body.error.message, "This order has been served. Ask billing to change the bill.");
  const del = await call("waiter", "requestDelete", w1, { ref, reason: "Guest left", clientRef: key() });
  assert.equal(del.status, 409);
});

test("requestDelete needs a reason, then makes a PENDING delete request", async () => {
  const ref = await place();
  await accept(ref);
  const none = await call("waiter", "requestDelete", w1, { ref, reason: "  ", clientRef: key() });
  assert.equal(none.status, 422);
  assert.equal(none.body.error.message, "Give a reason for deleting this order.");
  const r = await call("waiter", "requestDelete", w1, { ref, reason: "Guest left", clientRef: key() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.mode, "requested");
  const reqs = await requests(ref);
  assert.deepEqual([reqs[0].kind, reqs[0].reason, reqs[0].items], ["delete", "Guest left", null]);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.delete_requested' AND entity_id=$1", [ref])).rowCount, 1);
});

test("withdrawRequest sets the waiting request WITHDRAWN; with nothing waiting it says so", async () => {
  const ref = await place();
  await accept(ref);
  assert.equal((await edit(ref, [{ id: tikka, qty: 1 }])).status, 200);
  frames.length = 0;
  const w = await call("waiter", "withdrawRequest", w1, { ref });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.deepEqual(w.body, { ok: true });
  assert.equal((await requests(ref))[0].status, "WITHDRAWN");
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.change_withdrawn' AND entity_id=$1", [ref])).rowCount, 1);
  assert.ok(frames.some((f) => f.channel === "live_orders" && f.payload.type === "qr_order.status"));
  const again = await call("waiter", "withdrawRequest", w1, { ref });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.message, "Nothing is waiting for billing on this order.");
});

test("listMyOrders shows the waiting request and billing's last decision", async () => {
  const ref = await place();
  await accept(ref);
  assert.equal((await edit(ref, [{ id: tikka, qty: 1 }])).status, 200);
  let mine = (await call("waiter", "listMyOrders", w1)).body.orders;
  assert.equal(mine[0].pending_request.kind, "edit");
  assert.equal(mine[0].last_decision, null);
  await pool.query("UPDATE order_change_requests SET status='REJECTED', decision_note='Already cooking', decided_at=now(), decided_by_uid=$2 WHERE order_ref=$1", [ref, cashier.uid]);
  mine = (await call("waiter", "listMyOrders", w1)).body.orders;
  assert.equal(mine[0].pending_request, null);
  assert.equal(mine[0].last_decision.kind, "edit");
  assert.equal(mine[0].last_decision.status, "REJECTED");
  assert.equal(mine[0].last_decision.note, "Already cooking");
  assert.equal(mine[0].edited, false);
});

/* ── billing decides (qrOrdersAdmin) ─────────────────────────────────── */

const sessionOf = async (ref: string) => (await pool.query("SELECT s.* FROM table_sessions s JOIN qr_orders o ON o.table_session_id = s.id WHERE o.public_ref=$1", [ref])).rows[0];
const tagged = (s: any, ref: string) => (s?.items || []).filter((l: any) => l?.src?.kind === "qr" && l?.src?.ref === ref);
const approve = (id: string, who: Who = cashier) => call("qrOrdersAdmin", "approveChangeRequest", who, { id });
async function requested(ref: string, items: unknown) {
  const r = await edit(ref, items);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.order.pending_request.id as string;
}

test("approve edit: the table bill, the order and the KOT change together, and the kitchen is told what changed", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 1 }, { id: dal, qty: 2, note: "less oil" }]);
  frames.length = 0;
  const r = await approve(id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { id, status: "APPROVED", order_ref: ref, kind: "edit" });
  const s = await sessionOf(ref);
  assert.deepEqual(tagged(s, ref).map((l: any) => [l.itemName, l.qty, l.lineTotal]), [["Chicken Tikka", 1, 200], ["Dal Fry", 2, 200]]);
  assert.equal(Number(s.grand_total), 400);
  const o = await orderRow(ref);
  assert.deepEqual(o.items.map((l: any) => [l.itemName, l.qty]), [["Chicken Tikka", 1], ["Dal Fry", 2]]);
  assert.equal(Number(o.grand_total), 400);
  const t = await ticketOf(ref);
  assert.deepEqual(t.items.map((i: any) => [i.name, i.qty, i.note]), [["Chicken Tikka", 1, ""], ["Dal Fry", 2, "less oil"]]);
  assert.ok(t.edited_at);
  assert.equal(t.edit_seen_at, null);
  assert.deepEqual(t.edit_changes.added.map((x: any) => [x.name, x.qty, x.note]), [["Dal Fry", 2, "less oil"]]);
  assert.deepEqual(t.edit_changes.removed.map((x: any) => [x.name, x.qty]), [["Chicken Tikka", 1], ["Veg Roll", 1]]);
  const req = (await requests(ref))[0];
  assert.deepEqual([req.status, req.decided_by_uid], ["APPROVED", cashier.uid]);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.edit_approved' AND entity_id=$1", [ref])).rowCount, 1);
  const k = frames.find((f) => f.channel === "kitchen" && f.payload.type === "ticket.edited");
  assert.equal(k?.payload.ref, id);
  assert.equal(k?.payload.ticket.id, t.id);
  assert.ok(frames.some((f) => f.channel === "live_orders" && f.payload.type === "qr_order.status"));
});

test("approve keeps the prices of dishes already on the order; a new dish takes the menu", async () => {
  const ref = await place();
  await accept(ref);
  await pool.query("UPDATE catalog SET price=260 WHERE id=$1", [tikka]);
  const id = await requested(ref, [{ id: tikka, qty: 3 }, { id: roll, qty: 1 }, { id: dal, qty: 1 }]);
  assert.equal((await approve(id)).status, 200);
  const s = await sessionOf(ref);
  assert.deepEqual(tagged(s, ref).map((l: any) => [l.itemName, l.price, l.lineTotal]), [["Chicken Tikka", 200, 600], ["Veg Roll", 80, 80], ["Dal Fry", 100, 100]]);
});

test("adding to a READY ticket moves it back to PREPARING: new food must be cooked", async () => {
  const ref = await place();
  await accept(ref);
  await kitchenTo(ref, "PREPARING");
  await kitchenTo(ref, "READY");
  const id = await requested(ref, [{ id: tikka, qty: 2 }, { id: roll, qty: 1 }, { id: dal, qty: 1 }]);
  assert.equal((await approve(id)).status, 200);
  const t = await ticketOf(ref);
  assert.equal(t.status, "PREPARING");
  assert.equal(t.ready_at, null);
  assert.equal((await orderRow(ref)).kitchen_status, "PREPARING");
});

test("approve delete cancels the KOT and takes the lines off the bill, even while PREPARING", async () => {
  const ref = await place();
  await accept(ref);
  await kitchenTo(ref, "PREPARING");
  const d = await call("waiter", "requestDelete", w1, { ref, reason: "Guest left", clientRef: key() });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  frames.length = 0;
  const r = await approve(d.body.order.pending_request.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.kind, "delete");
  assert.equal((await orderRow(ref)).status, "CANCELLED");
  assert.equal((await ticketOf(ref)).status, "CANCELLED");
  const s = (await pool.query("SELECT * FROM table_sessions WHERE table_id=$1 AND status='open'", [t5])).rows[0];
  assert.equal(tagged(s, ref).length, 0, "the lines are off the bill (the empty table is released)");
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.delete_approved' AND entity_id=$1", [ref])).rowCount, 1);
  assert.ok(frames.some((f) => f.channel === "kitchen" && f.payload.type === "ticket.updated" && f.payload.ticket.status === "CANCELLED"));
});

test("approving twice, one after the other or at once, changes the bill once and answers the same", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 3 }, { id: roll, qty: 1 }]);
  const [a, b] = await Promise.all([approve(id), approve(id)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(a.body, b.body);
  const c = await approve(id);
  assert.deepEqual(c.body, a.body);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.edit_approved' AND entity_id=$1", [ref])).rowCount, 1);
  assert.deepEqual(tagged(await sessionOf(ref), ref).map((l: any) => [l.itemName, l.qty]), [["Chicken Tikka", 3], ["Veg Roll", 1]]);
});

test("approve after the table bill is settled: 409, and the request is closed as REJECTED 'Table already settled'", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 1 }]);
  const sid = (await sessionOf(ref)).id;
  const settled = await call("billing", "settleTable", cashier, { session_id: sid, payment_method: "Cash" });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  const r = await approve(id);
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /^Table already settled/);
  const req = (await requests(ref))[0];
  assert.deepEqual([req.status, req.decision_note], ["REJECTED", "Table already settled"]);
});

test("approve after the food was served: 409 'Already served', the request is closed", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 1 }]);
  await kitchenTo(ref, "PREPARING");
  await kitchenTo(ref, "READY");
  await kitchenTo(ref, "DONE");
  const r = await approve(id);
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /^Already served/);
  assert.deepEqual([(await requests(ref))[0].status, (await requests(ref))[0].decision_note], ["REJECTED", "Already served"]);
  assert.deepEqual((await orderRow(ref)).items.map((l: any) => l.qty), [2, 1], "nothing changed");
});

test("removing more than is still on this table (part moved away): 409, nothing changes, the request waits", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 2 }]); // remove the Veg Roll
  // The Veg Roll was moved to another table: its line left this bill untagged.
  const s = await sessionOf(ref);
  const kept = s.items.filter((l: any) => l.itemName !== "Veg Roll");
  await pool.query("UPDATE table_sessions SET items=$2 WHERE id=$1", [s.id, JSON.stringify(kept)]);
  const r = await approve(id);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.message, "Part of this order was moved to another table. Change it there.");
  assert.equal((await requests(ref))[0].status, "PENDING");
  assert.deepEqual((await orderRow(ref)).items.map((l: any) => l.qty), [2, 1]);
});

test("reject records billing's reason, and the waiter sees it", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 1 }]);
  const none = await call("qrOrdersAdmin", "rejectChangeRequest", cashier, { id, reason: " " });
  assert.equal(none.status, 422);
  frames.length = 0;
  const r = await call("qrOrdersAdmin", "rejectChangeRequest", cashier, { id, reason: "Already cooking" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { id, status: "REJECTED" });
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='waiter_order.edit_rejected' AND entity_id=$1", [ref])).rowCount, 1);
  assert.ok(frames.some((f) => f.channel === "live_orders" && f.payload.type === "qr_order.status"));
  const mine = (await call("waiter", "listMyOrders", w1)).body.orders;
  assert.deepEqual([mine[0].last_decision.status, mine[0].last_decision.note], ["REJECTED", "Already cooking"]);
  const late = await approve(id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.message, "This request was already rejected.");
});

test("only billing, a manager or an admin decides: the kitchen and the waiter get 403", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 1 }]);
  assert.equal((await approve(id, cook)).status, 403);
  assert.equal((await approve(id, w1)).status, 403);
  assert.equal((await call("qrOrdersAdmin", "rejectChangeRequest", cook, { id, reason: "no" })).status, 403);
});

test("qrAdminOrders lists the waiting request with what it adds and removes and the new total", async () => {
  const ref = await place();
  await accept(ref);
  const id = await requested(ref, [{ id: tikka, qty: 1 }, { id: dal, qty: 2 }]);
  const r = await call("queries", "qrAdminOrders", cashier, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cr = r.body.change_requests;
  assert.equal(cr.length, 1);
  assert.equal(cr[0].id, id);
  assert.deepEqual([cr[0].kind, cr[0].order_ref, cr[0].order_no, cr[0].table_no, cr[0].waiter], ["edit", ref, "WTR-000001", "T05", "waiter1"]);
  assert.deepEqual(cr[0].added, [{ name: "Dal Fry", qty: 2, note: "" }]);
  assert.deepEqual(cr[0].removed, [{ name: "Chicken Tikka", qty: 1 }, { name: "Veg Roll", qty: 1 }]);
  assert.equal(cr[0].new_total, 400);
});
