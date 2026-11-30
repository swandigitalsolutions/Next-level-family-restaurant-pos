import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable } from "./_helpers";
import { handler as qrApi } from "../src/handlers/http/qrApi";
import { issueGuestSession, verifyGuestSession, guestSessionHash } from "../src/lib/guestSession";

/**
 * QR ordering privacy (21 Nov 2026 audit, finding S-2; management decision 2).
 *
 * A table's printed QR code used to be enough to list every order placed at
 * that table today, with each party's name and notes. A guest may now read
 * only the orders placed with the session the server issued to their phone.
 */

before(async () => { await getPool(); });
beforeEach(resetDb);

function qrEvent(method: string, path: string, body?: unknown, session?: string): any {
  return {
    rawPath: path,
    body: body === undefined ? undefined : JSON.stringify(body),
    isBase64Encoded: false,
    headers: session === undefined ? {} : { "x-guest-session": session },
    queryStringParameters: {},
    requestContext: { http: { method, sourceIp: "127.0.0.1" } },
  };
}
async function qr(method: string, path: string, body?: unknown, session?: string) {
  const res: any = await qrApi(qrEvent(method, path, body, session));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

async function setup() {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food", "Mains");
  const dosa = await seedItem(pool, { kind: "food", categoryId: cat, name: "Masala Dosa", price: 120 });
  const t5 = await seedTable(pool, "T5");
  const t6 = await seedTable(pool, "T6");
  const tok = async (id: string) => (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [id])).rows[0].qr_token as string;
  return { dosa, t5, t6, token5: await tok(t5), token6: await tok(t6) };
}

async function order(token: string, item: string, name: string, session?: string) {
  const r = await qr("POST", "/api/qr/orders", { token, customer_name: name, note: `${name}'s note`, items: [{ id: item, qty: 1 }] }, session);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data as { public_ref: string; guest_session: string; order_no: string };
}

test("a guest session is unpredictable, signed, and bound to one table", () => {
  const a = issueGuestSession("tbl_a");
  const b = issueGuestSession("tbl_a");
  const [nonce, sig] = a.split(".");
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/, "192-bit nonce + 256-bit signature");
  assert.ok(verifyGuestSession(a, "tbl_a"));
  assert.ok(!verifyGuestSession(a, "tbl_b"), "not valid at another table");
  const flipped = sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A");
  assert.ok(!verifyGuestSession(`${nonce}.${flipped}`, "tbl_a"), "a tampered signature is refused");
  assert.ok(!verifyGuestSession(`${"x".repeat(32)}.${sig}`, "tbl_a"), "a made-up nonce is refused");
  for (const junk of [undefined, null, "", "abc", 42, `${nonce}.${sig}.extra`]) assert.ok(!verifyGuestSession(junk, "tbl_a"));
});

test("placing an order returns a session; only its hash is stored", async () => {
  const { dosa, token5 } = await setup();
  const placed = await order(token5, dosa, "Asha");
  assert.ok(placed.guest_session);
  const pool = await getPool();
  const row = (await pool.query("SELECT guest_session_hash FROM qr_orders WHERE public_ref=$1", [placed.public_ref])).rows[0];
  assert.equal(row.guest_session_hash, guestSessionHash(placed.guest_session));
  assert.ok(!JSON.stringify(row).includes(placed.guest_session));
});

test("the table's QR code alone no longer lists anyone's orders", async () => {
  const { dosa, token5 } = await setup();
  await order(token5, dosa, "Asha");
  const r = await qr("GET", `/api/qr/tables/${token5}/orders`);
  assert.equal(r.status, 401);
  assert.ok(!JSON.stringify(r.body).includes("Asha"));
});

test("a later party at the same table sees only its own orders, never the earlier party's", async () => {
  const { dosa, token5 } = await setup();
  const first = await order(token5, dosa, "Asha");
  const later = await order(token5, dosa, "Ravi");
  assert.notEqual(first.guest_session, later.guest_session, "a phone without a session gets a new one");

  const ravi = await qr("GET", `/api/qr/tables/${token5}/orders`, undefined, later.guest_session);
  assert.equal(ravi.status, 200);
  assert.deepEqual(ravi.body.data.orders.map((o: any) => o.customer_name), ["Ravi"]);
  assert.ok(!JSON.stringify(ravi.body).includes("Asha"), "no name, note or ref of the earlier party");
  assert.ok(!JSON.stringify(ravi.body).includes(first.public_ref));
});

test("a second order from the same phone joins its session", async () => {
  const { dosa, token5 } = await setup();
  const one = await order(token5, dosa, "Asha");
  const two = await order(token5, dosa, "Asha", one.guest_session);
  assert.equal(two.guest_session, one.guest_session);
  const mine = await qr("GET", `/api/qr/tables/${token5}/orders`, undefined, one.guest_session);
  assert.equal(mine.body.data.orders.length, 2);
});

test("an order is readable only with the session that placed it; anything else is 'not found'", async () => {
  const { dosa, token5 } = await setup();
  const asha = await order(token5, dosa, "Asha");
  const ravi = await order(token5, dosa, "Ravi");

  const own = await qr("GET", `/api/qr/orders/${asha.public_ref}`, undefined, asha.guest_session);
  assert.equal(own.status, 200);
  assert.equal(own.body.data.customer_name, "Asha");

  const none = await qr("GET", `/api/qr/orders/${asha.public_ref}`);
  const other = await qr("GET", `/api/qr/orders/${asha.public_ref}`, undefined, ravi.guest_session);
  const missing = await qr("GET", `/api/qr/orders/${"0".repeat(32)}`, undefined, ravi.guest_session);
  for (const r of [none, other, missing]) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, missing.body, "someone else's order is indistinguishable from no order");
  }
});

test("a forged or other-table session is refused and never trusted when ordering", async () => {
  const { dosa, token5, token6 } = await setup();
  const at6 = await order(token6, dosa, "Meera");
  // A T6 session cannot read T5's list...
  assert.equal((await qr("GET", `/api/qr/tables/${token5}/orders`, undefined, at6.guest_session)).status, 401);
  // ...and offered when ordering at T5 it is replaced, not adopted.
  const at5 = await order(token5, dosa, "Kiran", at6.guest_session);
  assert.notEqual(at5.guest_session, at6.guest_session);
  assert.ok(verifyGuestSession(at5.guest_session, (await (await getPool()).query("SELECT table_id FROM qr_orders WHERE public_ref=$1", [at5.public_ref])).rows[0].table_id));
  // A made-up value is ignored the same way.
  const fake = await order(token5, dosa, "Zed", "not-a-session");
  assert.match(fake.guest_session, /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/);
});

test("the guest payload carries no staff-side ids and never echoes the session", async () => {
  const { dosa, token5 } = await setup();
  const a = await order(token5, dosa, "Asha");
  const r = await qr("GET", `/api/qr/orders/${a.public_ref}`, undefined, a.guest_session);
  assert.ok(!("table_session_id" in r.body.data));
  assert.ok(!JSON.stringify(r.body).includes(a.guest_session));
});

test("orders from before migration 007 (no session) cannot be read by any guest", async () => {
  const { dosa, token5 } = await setup();
  const a = await order(token5, dosa, "Asha");
  const pool = await getPool();
  await pool.query("UPDATE qr_orders SET guest_session_hash=NULL WHERE public_ref=$1", [a.public_ref]);
  assert.equal((await qr("GET", `/api/qr/orders/${a.public_ref}`, undefined, a.guest_session)).status, 404);
});
