import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { randomBytes } from "node:crypto";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem, sessionVersion } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";

/**
 * R1-17 (#0, lost revenue): a till that loaded a table before a waiter order
 * was accepted onto it saved its own older lines over the bill, and the
 * waiter's food vanished from the bill while the kitchen cooked it. A table
 * bill now has a server-owned version (migration 017): the till must name the
 * version it loaded, and waiter lines can only leave through the cancel flow.
 */
type Who = { role: string; uid: string };
const key = () => randomBytes(18).toString("base64url");
async function call(module: string, action: string, who: Who, body: unknown = {}) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role: who.role, uid: who.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

let pool: Awaited<ReturnType<typeof getPool>>;
let waiter: Who; let till: Who; let tbl: string; let tikka: string; let roll: string;
beforeEach(async () => {
  await resetDb();
  pool = await getPool();
  waiter = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1") };
  till = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  tbl = await seedTable(pool, "T17");
  const cat = await seedCategory(pool, "food", "Mains");
  tikka = await seedItem(pool, { kind: "food", categoryId: cat, name: "Chicken Tikka", price: 200 });
  roll = await seedItem(pool, { kind: "food", categoryId: cat, name: "Veg Roll", price: 80 });
});

const open = async () => (await call("billing", "openTable", till, { table_id: tbl })).body.session;
const waiterOrderAccepted = async () => {
  const o = await call("waiter", "createOrder", waiter, { tableId: tbl, clientRef: key(), items: [{ id: tikka, qty: 2 }] });
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: o.body.ref })).status, 200);
  return o.body.ref as string;
};
const save = (id: string, version: unknown, items: unknown[]) =>
  call("queries", "saveTableSession", till, { id, version, items });
const stored = async (id: string) => (await pool.query("SELECT items, version, grand_total FROM table_sessions WHERE id=$1", [id])).rows[0];

test("the exact repro: a till that loaded T17 empty, then a waiter order is accepted - its save is refused and the waiter lines stay", async () => {
  const s = await open();
  const seen = await call("queries", "getTableSession", till, { id: s.id });
  assert.equal(seen.body.version, 0);
  const ref = await waiterOrderAccepted();
  const r = await save(s.id, seen.body.version, [{ item_kind: "food", item_id: roll, qty: 1 }]);
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /changed on another device/i);
  const now = await stored(s.id);
  assert.deepEqual(now.items.map((l: any) => [l.itemName, l.qty, l.src?.ref]), [["Chicken Tikka", 2, ref]]);
  assert.equal(Number(now.grand_total), 400);
});

test("a save without a version, or with a non-integer one, is refused and changes nothing", async () => {
  const s = await open();
  for (const v of [undefined, null, "0", 0.5]) {
    const r = await save(s.id, v, [{ item_kind: "food", item_id: roll, qty: 1 }]);
    assert.ok([409, 422].includes(r.status), `version ${JSON.stringify(v)} -> ${r.status}`);
  }
  assert.deepEqual((await stored(s.id)).items, []);
});

test("with the current version, a till save cannot drop the waiter's lines, only add its own", async () => {
  const s = await open();
  const ref = await waiterOrderAccepted();
  const v = await sessionVersion(s.id);
  const r = await save(s.id, v, [{ item_kind: "food", item_id: roll, qty: 1 }]); // omits the waiter's line
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const now = await stored(s.id);
  assert.deepEqual(now.items.map((l: any) => [l.itemName, l.qty, l.src?.ref ?? null]).sort(), [["Chicken Tikka", 2, ref], ["Veg Roll", 1, null]]);
  assert.equal(Number(now.grand_total), 480);
  assert.equal(r.body.version, now.version, "the save returns the new version");
  assert.ok(now.version > v);
});

test("every write bumps the version: open 0, accept, save", async () => {
  const s = await open();
  assert.equal((await stored(s.id)).version, 0);
  await waiterOrderAccepted();
  const afterAccept = (await stored(s.id)).version;
  assert.ok(afterAccept > 0);
  await save(s.id, afterAccept, [{ item_kind: "food", item_id: roll, qty: 1 }]);
  assert.ok((await stored(s.id)).version > afterAccept);
});

test("20 tills saving the same version at once: exactly one wins", async () => {
  const s = await open();
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => save(s.id, 0, [{ item_kind: "food", item_id: roll, qty: i + 1 }])));
  assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => r.status)));
  assert.ok(rs.every((r) => [200, 409].includes(r.status)));
});

test("an accept racing a till save: no lost lines either way", async () => {
  for (let i = 0; i < 10; i++) {
    const t = await seedTable(pool, `R${i}`);
    const s = (await call("billing", "openTable", till, { table_id: t })).body.session;
    const o = await call("waiter", "createOrder", waiter, { tableId: t, clientRef: key(), items: [{ id: tikka, qty: 1 }] });
    const [a, sv] = await Promise.all([
      call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: o.body.ref }),
      save(s.id, 0, [{ item_kind: "food", item_id: roll, qty: 1 }]),
    ]);
    assert.equal(a.status, 200, `round ${i}`);
    const names = (await stored(s.id)).items.map((l: any) => l.itemName).sort();
    if (sv.status === 200) assert.deepEqual(names, ["Chicken Tikka", "Veg Roll"], `round ${i}: save first, then the accept appended`);
    else assert.deepEqual([sv.status, names], [409, ["Chicken Tikka"]], `round ${i}: accept first, the stale save refused`);
  }
});

test("settle with a stale version is refused: a till cannot bill without seeing a just-accepted order", async () => {
  const s = await open();
  await save(s.id, 0, [{ item_kind: "food", item_id: roll, qty: 1 }]);
  const seen = await sessionVersion(s.id);
  await waiterOrderAccepted();
  const r = await call("billing", "settleTable", till, { session_id: s.id, payment_method: "UPI", version: seen });
  assert.equal(r.status, 409);
  assert.equal((await stored(s.id)).items.length, 2, "nothing billed, nothing lost");
  const ok = await call("billing", "settleTable", till, { session_id: s.id, payment_method: "UPI", version: await sessionVersion(s.id) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.grand_total, 480);
});

/* Security on #0: moveItems' indexes come from the till's view, so its version
   is mandatory; and #14, the indexes themselves are checked. */
test("moveItems needs the current version, and checks every index; a refusal moves nothing", async () => {
  const s = await open();
  const v0 = await sessionVersion(s.id);
  assert.equal((await save(s.id, v0, [{ item_kind: "food", item_id: roll, qty: 2 }, { item_kind: "food", item_id: tikka, qty: 1 }])).status, 200);
  const other = await seedTable(pool, "T18");
  const v = await sessionVersion(s.id);
  const move = (version: unknown, lines: unknown[]) => call("billing", "moveItems", till, { session_id: s.id, to_table_id: other, version, lines });
  const good = { index: 0, item_id: roll, qty: 1 };
  assert.equal((await move(undefined, [good])).status, 409, "no version");
  assert.equal((await move(v - 1, [good])).status, 409, "stale version");
  for (const index of ["constructor", "length", -1, 1.5, 2, "0"]) {
    const r = await move(v, [{ ...good, index }]);
    assert.ok([409, 422].includes(r.status), `index ${JSON.stringify(index)} -> ${r.status}`);
  }
  assert.equal((await move(v, [good, good])).status, 422, "the same line twice");
  assert.equal((await stored(s.id)).version, v, "nothing moved");
  assert.equal((await move(v, [good])).status, 200);
});

/* Product decision on #0: a guest QR order's lines, once on the bill, are
   protected like a waiter's - a till save cannot drop them. */
test("a guest QR order pushed to the bill: a till save omitting its lines keeps them", async () => {
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tbl])).rows[0].qr_token;
  const res: any = await qrApi({ rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, headers: {}, body: JSON.stringify({ token, customer_name: "Guest", items: [{ id: tikka, qty: 1 }] }), isBase64Encoded: false } as any);
  const ref = JSON.parse(res.body).data.public_ref;
  assert.equal((await call("qrOrdersAdmin", "pushQrOrderToBill", till, { ref })).status, 200);
  assert.equal((await pool.query("SELECT 1 FROM audit_log WHERE action='qr_order.push' AND entity_id=$1", [ref])).rowCount, 1); // #73
  const sid = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].table_session_id;
  const r = await save(sid, await sessionVersion(sid), [{ item_kind: "food", item_id: roll, qty: 1 }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await stored(sid)).items.map((l: any) => [l.itemName, l.src?.ref ?? null]).sort(), [["Chicken Tikka", ref], ["Veg Roll", null]]);
  const cancel = (reason?: string) => call("qrOrdersAdmin", "setQrOrderStatus", till, { ref, status: "CANCELLED", reason });
  assert.equal((await cancel()).status, 422, "a reason is needed");
  const before = await sessionVersion(sid);
  assert.equal((await cancel("Guest left before eating")).status, 200);
  const after = await stored(sid);
  assert.deepEqual(after.items.map((l: any) => l.itemName), ["Veg Roll"], "the reasoned cancel takes its lines off");
  assert.ok(after.version > before, "the version bumps");
  const audit = (await pool.query("SELECT details FROM audit_log WHERE action='qr_order.cancel' AND entity_id=$1", [ref])).rows[0]?.details;
  assert.deepEqual([audit?.reason, audit?.lines_removed, audit?.amount_removed], ["Guest left before eating", 1, 200]);
});

test("a pushed guest order the kitchen has handed over (DONE) cannot be cancelled: its lines stay billed", async () => {
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tbl])).rows[0].qr_token;
  const res: any = await qrApi({ rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, headers: {}, body: JSON.stringify({ token, customer_name: "Guest", items: [{ id: tikka, qty: 1 }] }), isBase64Encoded: false } as any);
  const ref = JSON.parse(res.body).data.public_ref;
  assert.equal((await call("kitchen", "acceptOrderToKitchen", till, { source: "qr", id: ref })).status, 200);
  await pool.query("UPDATE qr_orders SET kitchen_status='DONE' WHERE public_ref=$1", [ref]);
  const r = await call("qrOrdersAdmin", "setQrOrderStatus", till, { ref, status: "CANCELLED", reason: "changed mind" });
  assert.equal(r.status, 409);
  const sid = (await pool.query("SELECT table_session_id FROM qr_orders WHERE public_ref=$1", [ref])).rows[0].table_session_id;
  assert.equal((await stored(sid)).items.length, 1);
});

test("a save keeps the till's line order, so the line numbers it then moves by are the server's", async () => {
  const s = await open();
  await save(s.id, 0, [{ item_kind: "food", item_id: roll, qty: 1 }]);
  const ref = await waiterOrderAccepted();
  const v = await sessionVersion(s.id);
  const r = await save(s.id, v, [{ item_kind: "food", item_id: roll, qty: 1 }, { item_kind: "food", item_id: tikka, qty: 2, order_ref: ref }]);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual((await stored(s.id)).items.map((l: any) => l.itemName), ["Veg Roll", "Chicken Tikka"]);
  const other = await seedTable(pool, "T19");
  const mv = await call("billing", "moveItems", till, { session_id: s.id, to_table_id: other, version: r.body.version, lines: [{ index: 1, item_id: tikka, qty: 2 }] });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
});

test("R1-32: two cashiers save the same table: the second is refused, and every KOT line is on the bill", async () => {
  const s = await open();
  const v = await sessionVersion(s.id);
  const other: Who = { role: "billing", uid: await seedUser(pool, "billing", "cashier2") };
  assert.equal((await save(s.id, v, [{ item_kind: "food", item_id: roll, qty: 1 }])).status, 200);
  const b = await call("queries", "saveTableSession", other, { id: s.id, version: v, items: [{ item_kind: "food", item_id: tikka, qty: 1 }] });
  assert.equal(b.status, 409);
  const kots = (await pool.query("SELECT items FROM kitchen_tickets WHERE source='counter'")).rows.flatMap((r: any) => r.items.map((i: any) => i.name));
  assert.deepEqual(kots, ["Veg Roll"]);
  assert.deepEqual((await stored(s.id)).items.map((l: any) => l.itemName), ["Veg Roll"]);
});
