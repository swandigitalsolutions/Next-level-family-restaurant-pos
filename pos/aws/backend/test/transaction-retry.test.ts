/**
 * Transaction retry safety (internet disconnection assessment, 26 Nov 2026).
 *
 *  1. A guest QR order retried after a lost reply returns the original order.
 *  2. A till can ask, after a reload, whether its unconfirmed sale was billed.
 *  3. A table settle retried after it succeeded returns the original result.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as qrApi } from "../src/handlers/http/qrApi";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { handler as queriesHandler } from "../src/handlers/callable/queries";

before(async () => { await getPool(); });
beforeEach(resetDb);

const count = async (sql: string, params: unknown[] = []) => (await (await getPool()).query(sql, params)).rows[0].n as number;

/* ── 1. Guest QR orders ─────────────────────────────────────────────────── */

async function qr(body: unknown, session?: string) {
  const res: any = await qrApi({
    rawPath: "/api/qr/orders", body: JSON.stringify(body), isBase64Encoded: false,
    headers: session ? { "x-guest-session": session } : {}, queryStringParameters: {},
    requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
  } as any);
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

async function qrSetup() {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food", "Mains");
  const dosa = await seedItem(pool, { kind: "food", categoryId: cat, name: "Masala Dosa", price: 120, stockQty: 5 });
  const t5 = await seedTable(pool, "T5");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [t5])).rows[0].qr_token as string;
  return { pool, dosa, token };
}
const KEY = "guestcart0000000000000000000001";
const cart = (token: string, dosa: string, extra: Record<string, unknown> = {}) =>
  ({ token, customer_name: "Asha", note: "less spicy", items: [{ id: dosa, qty: 2 }], client_ref: KEY, ...extra });
const qrOrders = () => count("SELECT count(*)::int AS n FROM qr_orders");

test("QR: a retry after a lost reply returns the original order and the same guest session", async () => {
  const { dosa, token } = await qrSetup();
  const first = await qr(cart(token, dosa));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  // The reply never reached the phone, so it has no session yet: it retries bare.
  const retry = await qr(cart(token, dosa));
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.data.public_ref, first.body.data.public_ref);
  assert.equal(retry.body.data.order_no, first.body.data.order_no);
  assert.equal(retry.body.data.deduplicated, true);
  assert.equal(retry.body.data.guest_session, first.body.data.guest_session, "the retry can follow its order");
  assert.equal(await qrOrders(), 1);
  // ...and a retry from a phone that did get the session is the same retry.
  const again = await qr(cart(token, dosa), first.body.data.guest_session);
  assert.equal(again.body.data.public_ref, first.body.data.public_ref);
  assert.equal(await qrOrders(), 1);
});

test("QR: simultaneous duplicate submissions create exactly one order", async () => {
  const { dosa, token } = await qrSetup();
  const results = await Promise.all(Array.from({ length: 8 }, () => qr(cart(token, dosa))));
  for (const r of results) assert.ok(r.status === 201 || r.status === 200, JSON.stringify(r.body));
  assert.equal(new Set(results.map((r) => r.body.data.public_ref)).size, 1);
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(await qrOrders(), 1);
  // No order number was consumed by the losers.
  assert.equal(await count("SELECT count(*)::int AS n FROM qr_orders WHERE order_no IS NOT NULL"), 1);
});

test("QR: legitimate separate orders are still separate", async () => {
  const { dosa, token } = await qrSetup();
  const a = await qr(cart(token, dosa));
  // The same cart again, as a new order (new key): a second round is real.
  const b = await qr(cart(token, dosa, { client_ref: "guestcart0000000000000000000002" }), a.body.data.guest_session);
  // An old page that sends no key behaves exactly as before.
  const c = await qr(cart(token, dosa, { client_ref: undefined }), a.body.data.guest_session);
  const d = await qr(cart(token, dosa, { client_ref: undefined }), a.body.data.guest_session);
  for (const r of [a, b, c, d]) assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(new Set([a, b, c, d].map((r) => r.body.data.public_ref)).size, 4);
  assert.equal(await qrOrders(), 4);
});

test("QR: the same key with a different cart, table or phone is refused, not matched", async () => {
  const { pool, dosa, token } = await qrSetup();
  const first = await qr(cart(token, dosa));
  assert.equal(first.status, 201);
  // Same phone, cart changed after the first attempt arrived: no second order,
  // and the phone is shown the order it already placed.
  const otherCart = await qr(cart(token, dosa, { items: [{ id: dosa, qty: 3 }] }));
  assert.equal(otherCart.status, 409);
  assert.equal(otherCart.body.data.already_placed, true);
  assert.equal(otherCart.body.data.public_ref, first.body.data.public_ref);
  const t6 = await seedTable(pool, "T6");
  const token6 = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [t6])).rows[0].qr_token;
  assert.equal((await qr(cart(token6, dosa))).status, 409);
  // A different phone (its own session) that somehow sends the key: not its order.
  const other = await qr(cart(token, dosa, { client_ref: "guestcart0000000000000000000009" }));
  const stranger = await qr(cart(token, dosa), other.body.data.guest_session);
  assert.equal(stranger.status, 409);
  assert.equal(stranger.body.data, undefined, "no order details leak");
  assert.equal(await qrOrders(), 2);
});

test("QR: a retry still returns the order after its item has sold out", async () => {
  const { pool, dosa, token } = await qrSetup();
  const first = await qr(cart(token, dosa));
  await pool.query("UPDATE catalog SET stock_qty=0 WHERE id=$1", [dosa]);
  const retry = await qr(cart(token, dosa));
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.data.public_ref, first.body.data.public_ref);
});

/* ── 2. A till's unconfirmed sale after a reload ────────────────────────── */

async function asUser(handler: any, action: string, body: unknown, role: string, uid: string) {
  const res: any = await handler(fakeEvent({ role, action, body, uid }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

test("till reload: the lost sale is found by its key, only by its cashier or a manager", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dosa = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 120 });
  const cashier = await seedUser(pool, "billing", "cash1");
  const other = await seedUser(pool, "billing", "cash2");
  const manager = await seedUser(pool, "manager", "mgr1");
  const ref = "0f6c1a52-5b2e-4f43-9a0e-3c1d2b7a9e10";
  const sale = { type: "FOOD", client_ref: ref, items: [{ item_id: dosa, name: "Dosa", price: 120, qty: 1 }] };

  // Before anything was committed: not found, so the till may resend.
  assert.deepEqual((await asUser(billingHandler, "findBillByClientRef", { client_ref: ref }, "billing", cashier)).body, { found: false });
  // The server commits; the reply is lost; the page reloads.
  const created = await asUser(billingHandler, "createBill", sale, "billing", cashier);
  assert.equal(created.status, 200);
  const found = await asUser(billingHandler, "findBillByClientRef", { client_ref: ref }, "billing", cashier);
  assert.equal(found.body.found, true);
  assert.equal(found.body.bill_no, created.body.bill_no);
  assert.equal(found.body.grand_total, 120);
  assert.equal((await asUser(billingHandler, "findBillByClientRef", { client_ref: ref }, "billing", other)).body.found, false);
  assert.equal((await asUser(billingHandler, "findBillByClientRef", { client_ref: ref }, "manager", manager)).body.found, true);
  assert.equal((await asUser(billingHandler, "findBillByClientRef", { client_ref: ref }, "kitchen", cashier)).status, 403);
  assert.equal((await asUser(billingHandler, "findBillByClientRef", {}, "billing", cashier)).status, 422);
  // Another cashier holding the key is refused and told nothing about the bill.
  const stolen = await asUser(billingHandler, "createBill", sale, "billing", other);
  assert.equal(stolen.status, 409);
  assert.equal(JSON.stringify(stolen.body).includes(created.body.bill_no), false);
  // Resending the restored sale with the kept key bills nothing new.
  const resent = await asUser(billingHandler, "createBill", sale, "billing", cashier);
  assert.equal(resent.body.bill_no, created.body.bill_no);
  assert.equal(resent.body.deduplicated, true);
  assert.equal(await count("SELECT count(*)::int AS n FROM bills"), 1);
});

/* ── 3. Table settlement retry ─────────────────────────────────────────── */

async function settleSetup() {
  const pool = await getPool();
  const cashier = await seedUser(pool, "billing");
  const food = await seedCategory(pool, "food", "Mains");
  const bar = await seedCategory(pool, "alcohol", "Beer");
  const biryani = await seedItem(pool, { kind: "food", categoryId: food, name: "Biryani", price: 260 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Lager", price: 200, taxRate: 10 });
  const tableId = await seedTable(pool, "T1");
  const opened = await asUser(billingHandler, "openTable", { table_id: tableId }, "billing", cashier);
  const sessionId = opened.body.session.id as string;
  await asUser(queriesHandler, "saveTableSession", {
    id: sessionId,
    version: await sessionVersion(sessionId),
    items: [
      { item_kind: "food", item_id: biryani, item_name: "Biryani", price: 260, qty: 2 },
      { item_kind: "alcohol", item_id: beer, item_name: "Lager", price: 200, qty: 1, tax_rate: 10 },
    ],
  }, "billing", cashier);
  return { cashier, sessionId };
}

test("settle: a retry after success returns the original bills, not 'not found'", async () => {
  const { cashier, sessionId } = await settleSetup();
  const first = await asUser(billingHandler, "settleTable", { session_id: sessionId, payment_method: "UPI", discount: 20 }, "billing", cashier);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const retry = await asUser(billingHandler, "settleTable", { session_id: sessionId, payment_method: "UPI", discount: 20 }, "billing", cashier);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.already_settled, true);
  assert.deepEqual(retry.body.bills, first.body.bills);
  for (const k of ["grand_total", "subtotal", "tax", "discount", "table_no", "payment_method"]) assert.equal(retry.body[k], first.body[k], k);
  assert.equal(await count("SELECT count(*)::int AS n FROM bills"), 2, "one food and one bar bill, once");
});

test("settle: simultaneous settles of one table bill it once", async () => {
  const { cashier, sessionId } = await settleSetup();
  const results = await Promise.all(Array.from({ length: 5 }, () =>
    asUser(billingHandler, "settleTable", { session_id: sessionId, payment_method: "Cash" }, "billing", cashier)));
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(results.filter((r) => !r.body.already_settled).length, 1);
  assert.equal(new Set(results.map((r) => JSON.stringify(r.body.bills))).size, 1);
  assert.equal(await count("SELECT count(*)::int AS n FROM bills"), 2);
});

test("settle: an unknown session is still refused, and a new table settles normally", async () => {
  const { cashier, sessionId } = await settleSetup();
  const nope = await asUser(billingHandler, "settleTable", { session_id: "sess_nope" }, "billing", cashier);
  assert.equal(nope.status, 404);
  assert.equal((await asUser(billingHandler, "settleTable", {}, "billing", cashier)).status, 422);
  assert.equal((await asUser(billingHandler, "settleTable", { session_id: "sess_nope" }, "kitchen", cashier)).status, 403);
  // A retried settle is never confused with the next party at the same table.
  assert.equal((await asUser(billingHandler, "settleTable", { session_id: sessionId }, "billing", cashier)).status, 200);
  const pool = await getPool();
  const tableId = (await pool.query("SELECT id FROM restaurant_tables WHERE table_no='T1'")).rows[0].id;
  const next = await asUser(billingHandler, "openTable", { table_id: tableId }, "billing", cashier);
  assert.equal(next.body.created, true, "the table opens afresh");
  const empty = await asUser(billingHandler, "settleTable", { session_id: next.body.session.id }, "billing", cashier);
  assert.equal(empty.status, 409, "an empty new session is not a retry of the old one");
});
