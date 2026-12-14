import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { setBroadcastSink } from "../src/lib/broadcastClient";

/**
 * FEAT-W: placing, reading, cancelling, rejecting and resubmitting waiter
 * orders (WAITER_ACCEPTANCE_TESTS.md W-HP-06, W-RJ, W-CN, W-AB-02/03/09/10/
 * 15-18, W-SEC-03/04/10). Accept and the table bill are in
 * waiter-accept-billing.test.ts.
 */
type Pool = Awaited<ReturnType<typeof getPool>>;
const ref = () => randomBytes(18).toString("base64url");
const frames: Array<{ channel: string; payload: any }> = [];

async function call(module: string, action: string, who: { role: string; uid: string; username?: string }, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, username: who.username, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

let pool: Pool;
let w1: { role: string; uid: string; username: string };
let w2: { role: string; uid: string; username: string };
let cashier: { role: string; uid: string; username: string };
let t5: string;
let tikka: string; let roll: string; let beer: string; let cafeItem: string;

beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  await pool.query("UPDATE counters SET value=0");
  w1 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1"), username: "waiter1" };
  w2 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter2"), username: "waiter2" };
  await pool.query("UPDATE users SET full_name='Waiter One' WHERE uid=$1", [w1.uid]);
  cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier"), username: "cashier" };
  t5 = await seedTable(pool, "T05");
  const food = await seedCategory(pool, "food", "Starters");
  const bar = await seedCategory(pool, "alcohol", "Beer");
  const cafe = await seedCategory(pool, "cafe", "Coffee");
  tikka = await seedItem(pool, { kind: "food", categoryId: food, name: "Chicken Tikka", price: 200 });
  roll = await seedItem(pool, { kind: "food", categoryId: food, name: "Veg Roll", price: 80 });
  beer = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Kingfisher Premium", price: 250, taxRate: 18, stockQty: 500 });
  cafeItem = await seedItem(pool, { kind: "cafe", categoryId: cafe, name: "Latte", price: 120 });
  frames.length = 0;
  // The content-free "tables.changed" refresh signal is covered in table-sync.test.ts;
  // these tests check the order frames themselves.
  setBroadcastSink((channel, payload: any) => { if (payload?.type !== "tables.changed") frames.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

const order = (over: Record<string, unknown> = {}) => ({
  tableId: t5, clientRef: ref(), note: "window seat",
  items: [{ id: tikka, qty: 2, note: "less spicy" }, { id: roll, qty: 1 }], ...over,
});

/* ── placing ─────────────────────────────────────────────────────────── */

test("W-HP-06: a waiter order is a NEW qr_orders row, priced by the server, numbered WTR-, audited, and rings billing", async () => {
  const r = await call("waiter", "createOrder", w1, order());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.order_no, "WTR-000001");
  assert.equal(r.body.grand_total, 480);
  const row = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [r.body.ref])).rows[0];
  assert.equal(row.origin, "waiter");
  assert.equal(row.status, "NEW");
  assert.equal(row.waiter_uid, w1.uid);
  assert.equal(row.waiter_username, "waiter1");
  assert.equal(row.customer_name, "Waiter One");
  assert.equal(row.table_no, "T05");
  assert.equal(Number(row.grand_total), 480);
  assert.equal(row.note, "window seat");
  assert.equal(row.items[0].note, "less spicy");
  assert.equal(row.items[1].note, undefined);
  const audit = (await pool.query("SELECT actor_uid, actor_role, entity_id FROM audit_log WHERE action='waiter_order.create'")).rows;
  assert.deepEqual(audit, [{ actor_uid: w1.uid, actor_role: "waiter", entity_id: r.body.ref }]);
  const rings = frames.filter((f) => f.channel === "live_orders" && f.payload.type === "qr_order.created");
  assert.equal(rings.length, 1);
  assert.deepEqual(rings[0].payload, { type: "qr_order.created", ref: r.body.ref });
});

test("W-HP-14: bar lines are taxed per line by the shared rule; the stored total equals the quote", async () => {
  const r = await call("waiter", "createOrder", w1, order({ items: [{ id: tikka, qty: 1 }, { id: beer, qty: 2 }] }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.subtotal, r.body.tax, r.body.grand_total], [700, 90, 790]);
  const row = (await pool.query("SELECT subtotal, tax, grand_total FROM qr_orders WHERE public_ref=$1", [r.body.ref])).rows[0];
  assert.deepEqual([Number(row.subtotal), Number(row.tax), Number(row.grand_total)], [700, 90, 790]);
});

test("W-SEC-04: client-sent money, status, origin and owner are ignored", async () => {
  const r = await call("waiter", "createOrder", w1, order({
    items: [{ id: beer, qty: 1, price: 1, tax_rate: 0, kind: "food", lineTotal: 1 }],
    grand_total: 1, discount: 100, status: "ACCEPTED", origin: "guest", waiter_uid: w2.uid, order_no: "X-1",
  }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [r.body.ref])).rows[0];
  assert.deepEqual([Number(row.subtotal), Number(row.tax), Number(row.grand_total)], [250, 45, 295]);
  assert.equal(row.items[0].kind, "alcohol");
  assert.equal(row.status, "NEW");
  assert.equal(row.origin, "waiter");
  assert.equal(row.waiter_uid, w1.uid);
  assert.equal(row.order_no, "WTR-000001");
});

test("W-AB-15..18: invalid quantities, items, tables, notes and carts are refused with 422 and create nothing", async () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["qty 0", { items: [{ id: tikka, qty: 0 }] }],
    ["qty -1", { items: [{ id: tikka, qty: -1 }] }],
    ["qty 51", { items: [{ id: tikka, qty: 51 }] }],
    ["qty 1.5", { items: [{ id: tikka, qty: 1.5 }] }],
    ["qty '2'", { items: [{ id: tikka, qty: "2" }] }],
    ["qty 1e3", { items: [{ id: tikka, qty: 1e3 }] }],
    ["unknown item", { items: [{ id: "item_nope", qty: 1 }] }],
    ["cafe item", { items: [{ id: cafeItem, qty: 1 }] }],
    ["empty cart", { items: [] }],
    ["41 lines", { items: Array.from({ length: 41 }, () => ({ id: tikka, qty: 1 })) }],
    ["unknown table", { tableId: "tbl_nope" }],
    ["no table", { tableId: "" }],
    ["note of 10,000 characters", { note: "x".repeat(10_000) }],
    ["item note of 141 characters", { items: [{ id: tikka, qty: 1, note: "y".repeat(141) }] }],
    ["no clientRef", { clientRef: "" }],
    ["malformed clientRef", { clientRef: "short" }],
  ];
  for (const [label, over] of bad) {
    const r = await call("waiter", "createOrder", w1, order(over));
    assert.equal(r.status, 422, `${label}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const r50 = await call("waiter", "createOrder", w1, order({ items: [{ id: tikka, qty: 50 }] }));
  assert.equal(r50.status, 200, "qty 50 is allowed");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders")).rows[0].n, 1);
});

test("W-AB-09: an item switched off mid-cart is refused by name; nothing is created", async () => {
  await pool.query("UPDATE catalog SET status='inactive' WHERE id=$1", [roll]);
  const r = await call("waiter", "createOrder", w1, order());
  assert.equal(r.status, 422);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders")).rows[0].n, 0);
});

test("W-AB-10: an order for more than the tracked stock is refused; stock is untouched", async () => {
  await pool.query("UPDATE catalog SET stock_qty=2 WHERE id=$1", [beer]);
  const r = await call("waiter", "createOrder", w1, order({ items: [{ id: beer, qty: 3 }] }));
  assert.equal(r.status, 422);
  assert.match(r.body.error.message, /Kingfisher Premium/);
  assert.equal(Number((await pool.query("SELECT stock_qty FROM catalog WHERE id=$1", [beer])).rows[0].stock_qty), 2);
});

test("item and order notes are trimmed and stripped of control characters", async () => {
  const r = await call("waiter", "createOrder", w1, order({ note: "  window\u0007 seat \n", items: [{ id: tikka, qty: 1, note: "\tless\u0000spicy " }] }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (await pool.query("SELECT note, items FROM qr_orders WHERE public_ref=$1", [r.body.ref])).rows[0];
  assert.equal(row.note, "window seat");
  assert.equal(row.items[0].note, "less spicy");
});

/* ── retry key ───────────────────────────────────────────────────────── */

test("W-AB-02/03: the same clientRef returns the same order; a different body under it is a 409", async () => {
  const body = order();
  const a = await call("waiter", "createOrder", w1, body);
  const b = await call("waiter", "createOrder", w1, body);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(b.body.ref, a.body.ref);
  assert.equal(b.body.order_no, a.body.order_no);
  const c = await call("waiter", "createOrder", w1, { ...body, items: [{ id: tikka, qty: 3 }] });
  assert.equal(c.status, 409);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders")).rows[0].n, 1);
  assert.equal(frames.filter((f) => f.payload.type === "qr_order.created").length, 1, "billing rang once");
});

test("W-AB-01: five simultaneous submits with one clientRef make one order", async () => {
  const body = order();
  const rs = await Promise.all(Array.from({ length: 5 }, () => call("waiter", "createOrder", w1, body)));
  assert.ok(rs.every((r) => r.status === 200), JSON.stringify(rs.map((r) => r.status)));
  assert.equal(new Set(rs.map((r) => r.body.ref)).size, 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders")).rows[0].n, 1);
});

test("waiter retry keys are per waiter: waiter2 reusing waiter1's key gets its own order, never waiter1's", async () => {
  const body = order();
  const a = await call("waiter", "createOrder", w1, body);
  const b = await call("waiter", "createOrder", w2, body);
  assert.equal(b.status, 200);
  assert.notEqual(b.body.ref, a.body.ref);
  const stored = (await pool.query("SELECT client_ref FROM qr_orders ORDER BY order_no")).rows.map((r) => r.client_ref);
  assert.ok(stored.every((k) => k.startsWith("w:")), JSON.stringify(stored));
});

test("a guest QR client_ref can never take the shape of a waiter key", async () => {
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [t5])).rows[0].qr_token;
  const guestKey = `w:${w1.uid}:${ref()}`;
  const res: any = await qrApi({
    rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, headers: {},
    body: JSON.stringify({ token, client_ref: guestKey, customer_name: "Guest", items: [{ id: tikka, qty: 1 }] }), isBase64Encoded: false,
  } as any);
  assert.equal(res.statusCode, 201, res.body);
  const keys = (await pool.query("SELECT client_ref FROM qr_orders WHERE origin='guest'")).rows.map((r) => r.client_ref);
  assert.deepEqual(keys, [null], "a key with ':' is not a guest retry key, so it is never stored");
});

/* ── reading ─────────────────────────────────────────────────────────── */

test("W-SEC-03: listMyOrders shows only the caller's orders, whatever the body asks for", async () => {
  const mine = await call("waiter", "createOrder", w1, order());
  await call("waiter", "createOrder", w2, order());
  const r = await call("waiter", "listMyOrders", w1, { uid: w2.uid, waiter_uid: w2.uid });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.orders.map((o: any) => o.ref), [mine.body.ref]);
  assert.equal(r.body.orders[0].display_status, "PENDING");
});

test("W-HP-03: listTables carries table status and order state, and no money", async () => {
  await call("waiter", "createOrder", w1, order());
  const r = await call("waiter", "listTables", w1);
  assert.equal(r.status, 200);
  const t = r.body.tables.find((x: any) => x.table_no === "T05");
  assert.equal(t.state, "pending");
  assert.ok(!/total|subtotal|price|amount|grand/i.test(JSON.stringify(r.body)), JSON.stringify(r.body));
});

test("getMenu offers the table menu: food and bar, never cafe", async () => {
  const r = await call("waiter", "getMenu", w1);
  assert.equal(r.status, 200);
  const names = r.body.categories.flatMap((c: any) => c.items.map((i: any) => i.name));
  assert.deepEqual(names.sort(), ["Chicken Tikka", "Kingfisher Premium", "Veg Roll"]);
});

/* ── waiter cancel (change 1) ────────────────────────────────────────── */

test("W-CN: the owner cancels a NEW order; audited; billing is told without a ring", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  frames.length = 0;
  const r = await call("waiter", "cancelOrder", w1, { ref: o.body.ref });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0].status, "CANCELLED");
  const a = (await pool.query("SELECT actor_role, details FROM audit_log WHERE action='waiter_order.cancel'")).rows;
  assert.equal(a.length, 1); assert.equal(a[0].actor_role, "waiter");
  assert.deepEqual(frames, [
    { channel: "live_orders", payload: { type: "qr_order.status", ref: o.body.ref, status: "CANCELLED" } },
    // and the same waiter's other tablets update (as for a new order, FW-03)
    { channel: "waiter", payload: { type: "waiter_order.cancelled", ref: o.body.ref, to: w1.uid } },
  ]);
});

test("W-CN: another waiter cannot cancel it (404, says nothing); a non-NEW order cannot be cancelled (409)", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  const other = await call("waiter", "cancelOrder", w2, { ref: o.body.ref });
  assert.equal(other.status, 404);
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "Out of tikka" });
  const late = await call("waiter", "cancelOrder", w1, { ref: o.body.ref });
  assert.equal(late.status, 409);
  assert.equal((await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0].status, "REJECTED");
});

/* ── reject and resubmit ─────────────────────────────────────────────── */

test("W-RJ-01: a reject needs a reason of 1..300 characters; the order stays NEW otherwise", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  for (const reason of [undefined, "", "   ", "z".repeat(301)]) {
    const r = await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason });
    assert.equal(r.status, 422, `reason ${JSON.stringify(reason)?.slice(0, 20)}`);
  }
  assert.equal((await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0].status, "NEW");
});

test("W-RJ-02/03: reject stores the trimmed reason, who and when; audits it; tells the waiter; makes no ticket", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  frames.length = 0;
  const r = await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "  Dal Fry finished, offer Dal Tadka " });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (await pool.query("SELECT status, reject_reason, rejected_by_uid, rejected_at FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0];
  assert.equal(row.status, "REJECTED");
  assert.equal(row.reject_reason, "Dal Fry finished, offer Dal Tadka");
  assert.equal(row.rejected_by_uid, cashier.uid);
  assert.ok(row.rejected_at);
  const a = (await pool.query("SELECT details FROM audit_log WHERE action='qr_order.reject'")).rows;
  assert.equal(a[0].details.reason, "Dal Fry finished, offer Dal Tadka");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM kitchen_tickets")).rows[0].n, 0);
  assert.ok(frames.some((f) => f.channel === "waiter" && f.payload.type === "waiter_order.rejected" && f.payload.ref === o.body.ref));
  const mine = await call("waiter", "listMyOrders", w1);
  assert.equal(mine.body.orders[0].reject_reason, "Dal Fry finished, offer Dal Tadka");
  assert.equal(mine.body.orders[0].display_status, "REJECTED");
});

test("W-RJ-07/08 + correction 5/6: a REJECTED order cannot be accepted, rejected again, put on a bill or revived", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "No" });
  assert.equal((await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: o.body.ref })).status, 409);
  assert.equal((await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "Again" })).status, 409);
  assert.equal((await call("qrOrdersAdmin", "pushQrOrderToBill", cashier, { ref: o.body.ref })).status, 409);
  assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref: o.body.ref, status: "ACCEPTED" })).status, 409);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM kitchen_tickets")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM table_sessions")).rows[0].n, 0);
});

test("a waiter order cannot be stepped forward by hand (that would skip the KOT and the bill); only accept moves it", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  for (const status of ["ACCEPTED", "PREPARING", "READY", "SERVED"]) {
    const r = await call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref: o.body.ref, status });
    assert.equal(r.status, 409, status);
  }
  assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref: o.body.ref, status: "REJECTED" })).status, 422, "REJECTED only through rejectQrOrder");
  assert.equal((await pool.query("SELECT status FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0].status, "NEW");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM kitchen_tickets")).rows[0].n, 0);
});

test("a guest QR order cannot be rejected; it is cancelled as before", async () => {
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [t5])).rows[0].qr_token;
  const res: any = await qrApi({ rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, headers: {}, body: JSON.stringify({ token, customer_name: "Guest", items: [{ id: tikka, qty: 1 }] }), isBase64Encoded: false } as any);
  const ref = JSON.parse(res.body).data.public_ref;
  assert.equal((await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref, reason: "no" })).status, 409);
  assert.equal((await call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref, status: "CANCELLED" })).status, 200);
});

test("W-RJ-08: an ACCEPTED order cannot be rejected", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  assert.equal((await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: o.body.ref })).status, 200);
  assert.equal((await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "Late" })).status, 409);
});

test("W-RJ-04/05: resubmit makes a new linked order; the rejected one is unchanged; audited", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "No tikka" });
  const before = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0];
  const r = await call("waiter", "resubmitOrder", w1, { ref: o.body.ref, clientRef: ref(), items: [{ id: roll, qty: 2 }], note: "swap" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.ref, o.body.ref);
  assert.equal(r.body.order_no, "WTR-000002");
  const row = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [r.body.ref])).rows[0];
  assert.equal(row.resubmitted_from, o.body.ref);
  assert.equal(row.status, "NEW");
  assert.equal(Number(row.grand_total), 160);
  assert.deepEqual((await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0], before);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action='waiter_order.resubmit'")).rows[0].n, 1);
});

test("W-RJ-09/10/11: resubmit only the caller's own REJECTED order, and only once", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  assert.equal((await call("waiter", "resubmitOrder", w1, { ref: o.body.ref, clientRef: ref(), items: [{ id: roll, qty: 1 }] })).status, 409, "NEW");
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "No" });
  assert.equal((await call("waiter", "resubmitOrder", w2, { ref: o.body.ref, clientRef: ref(), items: [{ id: roll, qty: 1 }] })).status, 404, "other waiter");
  const first = await call("waiter", "resubmitOrder", w1, { ref: o.body.ref, clientRef: ref(), items: [{ id: roll, qty: 1 }] });
  assert.equal(first.status, 200);
  const second = await call("waiter", "resubmitOrder", w1, { ref: o.body.ref, clientRef: ref(), items: [{ id: roll, qty: 1 }] });
  assert.equal(second.status, 409);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM qr_orders WHERE resubmitted_from=$1", [o.body.ref])).rows[0].n, 1);
});

/* ── waiter activity ─────────────────────────────────────────────────── */

test("W-UI-05: waiterActivity counts each waiter's orders, accepted and rejected; only waiter_order entries", async () => {
  const a = await call("waiter", "createOrder", w1, order());
  const b = await call("waiter", "createOrder", w1, order());
  await call("waiter", "createOrder", w2, order());
  await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: a.body.ref });
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: b.body.ref, reason: "No" });
  const admin = { role: "admin", uid: await seedUser(pool, "admin", "boss") };
  const r = await call("queries", "waiterActivity", admin, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const one = r.body.waiters.find((x: any) => x.username === "waiter1");
  assert.deepEqual({ orders: one.orders, accepted: one.accepted, rejected: one.rejected }, { orders: 2, accepted: 1, rejected: 1 });
  assert.ok(r.body.entries.length >= 3);
  assert.ok(r.body.entries.every((e: any) => String(e.action).startsWith("waiter_order.")), JSON.stringify(r.body.entries.map((e: any) => e.action)));
});

/* ── what the billing board and the kitchen see ─────────────────────── */

test("W-UI-01/03: the board can list waiter orders only, with the waiter's name, notes and reject reason; the KOT names the waiter", async () => {
  const a = await call("waiter", "createOrder", w1, order());
  const b = await call("waiter", "createOrder", w1, order({ items: [{ id: roll, qty: 1 }] }));
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: b.body.ref, reason: "No rolls left" });
  const board = await call("queries", "qrAdminOrders", cashier, { scope: "all", origin: "waiter" });
  assert.equal(board.status, 200);
  const byRef = new Map(board.body.orders.map((o: any) => [o.public_ref, o]));
  const oa: any = byRef.get(a.body.ref); const ob: any = byRef.get(b.body.ref);
  assert.deepEqual([oa.origin, oa.waiter_username, oa.note, oa.items[0].note], ["waiter", "waiter1", "window seat", "less spicy"]);
  assert.deepEqual([ob.status, ob.reject_reason], ["REJECTED", "No rolls left"]);
  const guestsOnly = await call("queries", "qrAdminOrders", cashier, { scope: "all", origin: "guest" });
  assert.equal(guestsOnly.body.orders.length, 0);
  const active = await call("queries", "qrAdminOrders", cashier, { scope: "active" });
  assert.ok(!active.body.orders.some((o: any) => o.status === "REJECTED"), "a rejected order leaves the active board");

  await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: a.body.ref });
  const cook = { role: "kitchen", uid: await seedUser(pool, "kitchen", "cook") };
  const kt = await call("queries", "listKitchenTickets", cook, { scope: "open" });
  const t = kt.body.tickets.find((x: any) => x.source_id === a.body.ref);
  assert.equal(t.ordered_by, "waiter1");
  assert.equal(t.items[0].note, "less spicy");
  assert.ok(!/price|total|amount|subtotal|grand/i.test(JSON.stringify(kt.body)), "the kitchen never sees money (W-SEC-07)");
});

test("waiterActivity's day is the restaurant's day (IST), whatever the time now", async () => {
  const add = (at: string, action = "waiter_order.create") =>
    pool.query("INSERT INTO audit_log (actor_uid, actor_username, actor_role, action, entity_type, entity_id, created_at) VALUES ($1,'waiter1','waiter',$2,'qr_order','x',$3)", [w1.uid, action, at]);
  await add("2026-12-01T18:29:00Z"); // 23:59 IST on 1 Dec: not 2 Dec
  await add("2026-12-01T18:31:00Z"); // 00:01 IST on 2 Dec
  await add("2026-12-02T05:00:00Z"); // 10:30 IST on 2 Dec
  await add("2026-12-02T18:29:00Z"); // 23:59 IST on 2 Dec
  await add("2026-12-02T18:31:00Z"); // 00:01 IST on 3 Dec: not 2 Dec
  const admin = { role: "admin", uid: await seedUser(pool, "admin", "boss") };
  const r = await call("queries", "waiterActivity", admin, { from: "2026-12-02", to: "2026-12-02" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.entries.map((e: any) => e.created_at).sort(), ["2026-12-01T18:31:00.000Z", "2026-12-02T05:00:00.000Z", "2026-12-02T18:29:00.000Z"]);
});

test("security L1: invisible characters never reach a stored note or reason", async () => {
  const sneaky = "less\u200B spicy\u202E\u2066 x\uFEFF\u200F\u2069\u2060";
  const o = await call("waiter", "createOrder", w1, order({ note: `window${"\u202E"} seat`, items: [{ id: tikka, qty: 1, note: sneaky }] }));
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const row = (await pool.query("SELECT note, items FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0];
  assert.equal(row.note, "window seat");
  assert.equal(row.items[0].note, "less spicy x");
  const r = await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "\u202Eout of\u200B stock" });
  assert.equal(r.status, 200);
  assert.equal((await pool.query("SELECT reject_reason FROM qr_orders WHERE public_ref=$1", [o.body.ref])).rows[0].reject_reason, "out of stock");
  // nothing but invisible characters is no reason at all
  const o2 = await call("waiter", "createOrder", w1, order());
  assert.equal((await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o2.body.ref, reason: "\u200B\u202E\uFEFF" })).status, 422);
});

test("security L2: waiterActivity refuses an impossible date or a range over 92 days with 422, never 500", async () => {
  const admin = { role: "admin", uid: await seedUser(pool, "admin", "boss") };
  for (const body of [
    { from: "2026-13-45", to: "2026-13-45" }, { from: "2026-02-30" }, { from: "2026-12-02", to: "2026-00-10" },
    { from: "2026-12-02", to: "2026-12-01" }, { from: "2026-01-01", to: "2026-12-01" }, { from: "2026-09-01", to: "2026-12-03" },
  ]) {
    const r = await call("queries", "waiterActivity", admin, body);
    assert.equal(r.status, 422, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
  }
  assert.equal((await call("queries", "waiterActivity", admin, { from: "2026-09-02", to: "2026-12-02" })).status, 200, "92 days is allowed");
});

test("security L6: only today's NEW orders make a table 'pending'; a stale one from yesterday does not", async () => {
  const o = await call("waiter", "createOrder", w1, order());
  await pool.query("UPDATE qr_orders SET date_key='2000-01-01' WHERE public_ref=$1", [o.body.ref]);
  const r = await call("waiter", "listTables", w1);
  assert.equal(r.body.tables.find((t: any) => t.table_no === "T05").state, "free");
});

test("N4: tables are listed in natural order (T1, T2 ... T10), not T1, T10, T2", async () => {
  for (const no of ["T10", "T2", "T1", "G1", "T11"]) await seedTable(pool, no);
  const r = await call("waiter", "listTables", w1);
  assert.deepEqual(r.body.tables.map((t: any) => t.table_no), ["G1", "T1", "T2", "T05", "T10", "T11"]);
});

test("FW-03: the waiter's other tablets hear about a new or resubmitted order ({type, ref} only); a retry is not news", async () => {
  const body = order();
  const o = await call("waiter", "createOrder", w1, body);
  const created = frames.filter((f) => f.channel === "waiter");
  assert.deepEqual(created, [{ channel: "waiter", payload: { type: "waiter_order.created", ref: o.body.ref, to: w1.uid } }]);
  frames.length = 0;
  await call("waiter", "createOrder", w1, body); // the same submit again
  assert.equal(frames.filter((f) => f.channel === "waiter").length, 0);
  await call("qrOrdersAdmin", "rejectQrOrder", cashier, { ref: o.body.ref, reason: "No" });
  frames.length = 0;
  const again = await call("waiter", "resubmitOrder", w1, { ref: o.body.ref, clientRef: ref(), items: [{ id: roll, qty: 1 }] });
  assert.deepEqual(frames.filter((f) => f.channel === "waiter"), [{ channel: "waiter", payload: { type: "waiter_order.created", ref: again.body.ref, to: w1.uid } }]);
});

/* V16: a waiter opening a table sees what is already on it - any waiter's, the
   guest's or the till's - each KOT with its kitchen status, and what still waits for billing. */
test("V16 tableOrders: what is on the table, by KOT and status, for any waiter", async () => {
  const empty = await call("waiter", "tableOrders", w2, { tableId: t5 });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body, { kots: [], waiting: [] });

  const o = await call("waiter", "createOrder", w1, order());
  const waiting = (await call("waiter", "tableOrders", w2, { tableId: t5 })).body;
  assert.deepEqual(waiting.waiting.map((x: any) => [x.order_no, x.by, x.items]), [["WTR-000001", "waiter1", [{ name: "Chicken Tikka", qty: 2, note: "less spicy" }, { name: "Veg Roll", qty: 1, note: null }]]]);

  assert.equal((await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: o.body.ref })).status, 200);
  await pool.query("UPDATE kitchen_tickets SET status='PREPARING'");
  const on = (await call("waiter", "tableOrders", w2, { tableId: t5 })).body;
  assert.deepEqual(on.waiting, []);
  assert.equal(on.kots.length, 1);
  assert.match(on.kots[0].kot_no, /^K-/);
  assert.equal(on.kots[0].status, "PREPARING");
  assert.equal(on.kots[0].by, "waiter1");
  assert.deepEqual(on.kots[0].items.map((i: any) => [i.name, i.qty]), [["Chicken Tikka", 2], ["Veg Roll", 1]]);

  assert.equal((await call("waiter", "tableOrders", cashier, { tableId: t5 })).status, 403); // waiters' screen only
});

// B12: a dish whose category was deleted is listed under one "Uncategorised" group (last),
// not under the deleted category's old name.
test("B12 getMenu puts items of a deleted category under Uncategorised", async () => {
  await pool.query("UPDATE categories SET status = 'inactive' WHERE name = 'Beer'");
  const r = await call("waiter", "getMenu", w1);
  assert.deepEqual(r.body.categories.map((c: any) => [c.category, c.items.map((i: any) => i.name)]),
    [["Starters", ["Chicken Tikka", "Veg Roll"]], ["Uncategorised", ["Kingfisher Premium"]]]);
});
