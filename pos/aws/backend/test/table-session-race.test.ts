import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";

/**
 * Two orders accepted at the same moment on a FREE table (manager review,
 * FEAT-W). With no open session there was no row for SELECT ... FOR UPDATE to
 * lock, so both reached the INSERT; SERIALIZABLE caught it and retried, and a
 * burst could run out of retries and answer 500. The table row is now locked
 * first, so appends to one table queue: one session, both orders on it.
 */
type Who = { role: string; uid: string };
const key = () => randomBytes(18).toString("base64url");
async function call(module: string, action: string, who: Who, body: unknown) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

let w1: Who; let w2: Who; let cashier: Who; let dish: string;
beforeEach(async () => {
  await resetDb();
  const pool = await getPool();
  w1 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1") };
  w2 = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter2") };
  cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  dish = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Thali", price: 150 });
});

test("a burst of orders accepted at once on a free table: one session holds them all, never a 500 (10 rounds)", async () => {
  const pool = await getPool();
  const N = 8;
  for (let round = 0; round < 10; round++) {
    const tableId = await seedTable(pool, `F${round}`);
    const refs: string[] = [];
    for (let i = 0; i < N; i++) {
      const o = await call("waiter", "createOrder", i % 2 ? w2 : w1, { tableId, clientRef: key(), items: [{ id: dish, qty: 1 }] });
      refs.push(o.body.ref);
    }
    const out = await Promise.all(refs.map((ref) => call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: ref })));
    assert.deepEqual(out.map((r) => r.status), Array(N).fill(200), `round ${round}: ${JSON.stringify(out.map((r) => r.body?.error?.message ?? "ok"))}`);
    const sessions = (await pool.query("SELECT * FROM table_sessions WHERE table_id=$1", [tableId])).rows;
    assert.equal(sessions.length, 1, `round ${round}: one session, not ${sessions.length}`);
    assert.deepEqual(sessions[0].items.map((l: any) => l.src?.ref).sort(), [...refs].sort(), `round ${round}: every order's line, once`);
    assert.equal(Number(sessions[0].grand_total), 150 * N);
    const linked = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref = ANY($1)", [refs])).rows;
    assert.ok(linked.every((r) => r.table_session_id === sessions[0].id), `round ${round}: every order points at it`);
  }
});

test("a guest push and a waiter accept on the same free table also share one session", async () => {
  const pool = await getPool();
  const tableId = await seedTable(pool, "G9");
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tableId])).rows[0].qr_token;
  const res: any = await qrApi({ rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, headers: {}, body: JSON.stringify({ token, customer_name: "Guest", items: [{ id: dish, qty: 1 }] }), isBase64Encoded: false } as any);
  const guestRef = JSON.parse(res.body).data.public_ref;
  const w = await call("waiter", "createOrder", w1, { tableId, clientRef: key(), items: [{ id: dish, qty: 1 }] });
  const [p, a] = await Promise.all([
    call("qrOrdersAdmin", "pushQrOrderToBill", cashier, { ref: guestRef }),
    call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: w.body.ref }),
  ]);
  assert.deepEqual([p.status, a.status], [200, 200]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM table_sessions WHERE table_id=$1", [tableId])).rows[0].n, 1);
});

test("an accept racing a settle on the same table (10 rounds): never lines on a settled bill, never a lost order", async () => {
  const pool = await getPool();
  for (let round = 0; round < 10; round++) {
    const tableId = await seedTable(pool, `S${round}`);
    const first = await call("waiter", "createOrder", w1, { tableId, clientRef: key(), items: [{ id: dish, qty: 1 }] });
    assert.equal((await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: first.body.ref })).status, 200);
    const sid = (await pool.query("SELECT id FROM table_sessions WHERE table_id=$1 AND status='open'", [tableId])).rows[0].id;
    const late = await call("waiter", "createOrder", w2, { tableId, clientRef: key(), items: [{ id: dish, qty: 2 }] });
    const [a, s] = await Promise.all([
      call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: late.body.ref }),
      call("billing", "settleTable", cashier, { session_id: sid, payment_method: "UPI" }),
    ]);
    assert.deepEqual([a.status, s.status], [200, 200], `round ${round}: ${JSON.stringify([a.body, s.body]).slice(0, 200)}`);
    const o = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [late.body.ref])).rows[0];
    const home = (await pool.query("SELECT status, items FROM table_sessions WHERE id=$1", [o.table_session_id])).rows[0];
    const onIt = home.items.filter((l: any) => l.src?.ref === late.body.ref).length;
    assert.equal(onIt, 1, `round ${round}: the late order's line is on its session once`);
    if (home.status === "settled") {
      // The accept won: its line was on the bill before it was settled, so it is in the bill.
      const billed = (await pool.query("SELECT items FROM bills WHERE id = ANY((SELECT settled_bill_ids FROM table_sessions WHERE id=$1)::text[])", [o.table_session_id])).rows;
      assert.ok(billed.some((b) => b.items.some((l: any) => l.qty === 2)), `round ${round}: a settled session's lines are all billed`);
    } else {
      assert.equal(home.status, "open", `round ${round}: settle won, so the order opened a new bill`);
      assert.notEqual(o.table_session_id, sid);
    }
  }
});

test("opening a table racing its settle (10 rounds): no deadlock, no 500", async () => {
  const pool = await getPool();
  for (let round = 0; round < 10; round++) {
    const tableId = await seedTable(pool, `O${round}`);
    const o = await call("waiter", "createOrder", w1, { tableId, clientRef: key(), items: [{ id: dish, qty: 1 }] });
    await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: o.body.ref });
    const sid = (await pool.query("SELECT id FROM table_sessions WHERE table_id=$1 AND status='open'", [tableId])).rows[0].id;
    const [open, settle] = await Promise.all([
      call("billing", "openTable", cashier, { table_id: tableId }),
      call("billing", "settleTable", cashier, { session_id: sid, payment_method: "UPI" }),
    ]);
    assert.deepEqual([open.status, settle.status], [200, 200], `round ${round}: ${JSON.stringify([open.body, settle.body]).slice(0, 200)}`);
    const openNow = (await pool.query("SELECT count(*)::int AS n FROM table_sessions WHERE table_id=$1 AND status='open'", [tableId])).rows[0].n;
    assert.ok(openNow <= 1, `round ${round}: never two open sessions`);
  }
});
