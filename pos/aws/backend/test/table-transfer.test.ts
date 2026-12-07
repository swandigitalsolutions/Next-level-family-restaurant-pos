/**
 * F2: table transfer. "Move table" takes a table's whole running bill to a
 * free table; "Move items" takes some lines (or part of a qty) to another
 * table, opening it if free. Both under the table → session lock order.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { MAX_BILL_LINES } from "../src/lib/config";

beforeEach(resetDb);

async function raw(action: string, body: unknown, role = "billing") {
  const uid = await seedUser(await getPool(), role);
  const res: any = await billingHandler(fakeEvent({ role, action, body, uid }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}
async function ok(handler: any, action: string, body: unknown) {
  const uid = await seedUser(await getPool(), "billing");
  const res: any = await handler(fakeEvent({ role: "billing", action, body, uid }));
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body);
}

async function setup() {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dosa = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 100 });
  const tikka = await seedItem(pool, { kind: "food", categoryId: cat, name: "Tikka", price: 200 });
  const [a, b, c] = [await seedTable(pool, "T1"), await seedTable(pool, "T2"), await seedTable(pool, "T3")];
  const { session } = await ok(billingHandler, "openTable", { table_id: a });
  await ok(queriesHandler, "saveTableSession", { id: session.id, version: await sessionVersion(session.id), items: [{ item_kind: "food", item_id: dosa, qty: 3 }, { item_kind: "food", item_id: tikka, qty: 1 }] });
  return { a, b, c, dosa, tikka, sessionId: session.id as string };
}

const q = async (sql: string, p: unknown[] = []) => (await (await getPool()).query(sql, p)).rows;
const openOn = async (tableId: string) => (await q("SELECT * FROM table_sessions WHERE table_id=$1 AND status='open'", [tableId]))[0];
const tableRow = async (id: string) => (await q("SELECT status, open_session_id FROM restaurant_tables WHERE id=$1", [id]))[0];
const qtyOf = (s: any, name: string) => (s?.items ?? []).filter((l: any) => l.itemName === name).reduce((n: number, l: any) => n + l.qty, 0);

test("Move table takes the whole bill, its waiter orders and their KOT label to a free table; the old one is free", async () => {
  const { a, b, sessionId } = await setup();
  const w = await seedUser(await getPool(), "waiter", "waiter1");
  await q(
    `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, status, subtotal, tax, grand_total, date_key, items, origin, waiter_uid, waiter_username, table_session_id)
     VALUES ('ref1','WTR-000001',$1,'T1','ACCEPTED',0,0,0,'2026-12-02','[]','waiter',$2,'waiter1',$3)`, [a, w, sessionId]);
  await q("INSERT INTO kitchen_tickets (id, source, source_id, ref, table_label, items, date_key) VALUES ('kt1','qr','ref1','WTR-000001','T1','[]','2026-12-02')");

  const r = await raw("moveTable", { session_id: sessionId, to_table_id: b });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = await openOn(b);
  assert.equal(s.id, sessionId);
  assert.equal(s.table_no, "T2");
  assert.equal(qtyOf(s, "Dosa"), 3);
  assert.deepEqual(await tableRow(a), { status: "available", open_session_id: null });
  assert.deepEqual(await tableRow(b), { status: "occupied", open_session_id: sessionId });
  assert.deepEqual((await q("SELECT table_id, table_no FROM qr_orders WHERE public_ref='ref1'"))[0], { table_id: b, table_no: "T2" });
  assert.equal((await q("SELECT table_label FROM kitchen_tickets WHERE id='kt1'"))[0].table_label, "T2");
  assert.equal((await q("SELECT count(*)::int n FROM audit_log WHERE action='table.move'"))[0].n, 1);
});

test("Move table refuses an occupied table, the same table, a settled bill and a waiter", async () => {
  const { a, b, sessionId } = await setup();
  await ok(billingHandler, "openTable", { table_id: b });
  assert.equal((await raw("moveTable", { session_id: sessionId, to_table_id: b })).status, 409);
  assert.equal((await raw("moveTable", { session_id: sessionId, to_table_id: a })).status, 422);
  assert.equal((await raw("moveTable", { session_id: sessionId, to_table_id: b }, "waiter")).status, 403);
  await q("UPDATE table_sessions SET status='settled' WHERE id=$1", [sessionId]);
  assert.equal((await raw("moveItems", { session_id: sessionId, to_table_id: b, version: await sessionVersion(sessionId), lines: [{ index: 0, item_id: "x", qty: 1 }] })).status, 409);
});

test("Move items takes part of a qty to a free table, opening it, and the totals follow", async () => {
  const { a, b, dosa, sessionId } = await setup();
  const r = await raw("moveItems", { session_id: sessionId, to_table_id: b, version: await sessionVersion(sessionId), lines: [{ index: 0, item_id: dosa, qty: 2 }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const from = await openOn(a), to = await openOn(b);
  assert.equal(qtyOf(from, "Dosa"), 1);
  assert.equal(qtyOf(from, "Tikka"), 1);
  assert.equal(Number(from.grand_total), 300);
  assert.equal(qtyOf(to, "Dosa"), 2);
  assert.equal(Number(to.grand_total), 200);
  assert.equal((await tableRow(b)).status, "occupied");
  assert.equal((await q("SELECT count(*)::int n FROM audit_log WHERE action='table.move_items'"))[0].n, 1);
});

test("Move items onto an open table adds to its bill; asking for more than is there is refused", async () => {
  const { b, dosa, tikka, sessionId } = await setup();
  await ok(billingHandler, "openTable", { table_id: b });
  assert.equal((await raw("moveItems", { session_id: sessionId, to_table_id: b, version: await sessionVersion(sessionId), lines: [{ index: 0, item_id: dosa, qty: 4 }] })).status, 409);
  assert.equal((await raw("moveItems", { session_id: sessionId, to_table_id: b, version: await sessionVersion(sessionId), lines: [{ index: 1, item_id: tikka, qty: 1 }] })).status, 200);
  assert.equal(qtyOf(await openOn(b), "Tikka"), 1);
});

test("a waiter order's tag moves only with the whole order; a part of it moves untagged", async () => {
  const { a, b, c, sessionId } = await setup();
  const w = await seedUser(await getPool(), "waiter", "waiter1");
  await q(
    `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, status, subtotal, tax, grand_total, date_key, items, origin, waiter_uid, waiter_username, table_session_id)
     VALUES ('ref1','WTR-000001',$1,'T1','ACCEPTED',0,0,0,'2026-12-02','[]','waiter',$2,'waiter1',$3)`, [a, w, sessionId]);
  const tagged = (await openOn(a)).items.map((l: any) => ({ ...l, src: { kind: "qr", ref: "ref1" } }));
  await q("UPDATE table_sessions SET items=$2 WHERE id=$1", [sessionId, JSON.stringify(tagged)]);

  // One of the order's two lines: moved untagged; the order stays on T1.
  await ok(billingHandler, "moveItems", { session_id: sessionId, to_table_id: b, version: await sessionVersion(sessionId), lines: [{ index: 1, item_id: tagged[1].itemId, qty: 1 }] });
  assert.equal((await openOn(b)).items[0].src, undefined);
  assert.equal((await q("SELECT table_id FROM qr_orders WHERE public_ref='ref1'"))[0].table_id, a);

  // Everything left of it: the tag and the order go with it.
  await ok(billingHandler, "moveItems", { session_id: sessionId, to_table_id: c, version: await sessionVersion(sessionId), lines: [{ index: 0, item_id: tagged[0].itemId, qty: 3 }] });
  assert.deepEqual((await openOn(c)).items[0].src, { kind: "qr", ref: "ref1" });
  assert.equal((await q("SELECT table_id FROM qr_orders WHERE public_ref='ref1'"))[0].table_id, c);
});

test("two transfers at once: one wins, the other is refused, and no line is lost", async () => {
  const { a, b, c, dosa, sessionId } = await setup();
  const tables = await Promise.all([
    raw("moveTable", { session_id: sessionId, to_table_id: b }),
    raw("moveTable", { session_id: sessionId, to_table_id: c }),
  ]);
  assert.deepEqual(tables.map((r) => r.status).sort(), [200, 409]);
  const s = (await openOn(b)) ?? (await openOn(c));
  assert.equal(qtyOf(s, "Dosa") + qtyOf(s, "Tikka"), 4);
  assert.equal(await openOn(a), undefined);

  const version = await sessionVersion(sessionId);
  const moves = await Promise.all([
    raw("moveItems", { session_id: sessionId, to_table_id: a, version, lines: [{ index: 0, item_id: dosa, qty: 3 }] }),
    raw("moveItems", { session_id: sessionId, to_table_id: a, version, lines: [{ index: 0, item_id: dosa, qty: 3 }] }),
  ]);
  assert.deepEqual(moves.map((r) => r.status).sort(), [200, 409]);
  const all = [await openOn(a), await openOn(b), await openOn(c)];
  assert.equal(all.reduce((n, x) => n + qtyOf(x, "Dosa"), 0), 3);
});

test("Move table refuses a table marked occupied even with no open bill on it; Move items refuses too many lines", async () => {
  const { b, dosa, sessionId } = await setup();
  await q("UPDATE restaurant_tables SET status='occupied' WHERE id=$1", [b]);
  assert.equal((await raw("moveTable", { session_id: sessionId, to_table_id: b })).status, 409);
  const lines = Array.from({ length: MAX_BILL_LINES + 1 }, () => ({ index: 0, item_id: dosa, qty: 1 }));
  assert.equal((await raw("moveItems", { session_id: sessionId, to_table_id: b, lines })).status, 422);
});

test("a move racing a waiter order's accept and another's cancel on the same table: no 500, nothing lost (x10)", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dosa = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 100 });
  const waiter = { role: "waiter", uid: await seedUser(pool, "waiter", "waiter1") };
  const cashier = { role: "billing", uid: await seedUser(pool, "billing", "cashier") };
  const call = async (mod: string, action: string, who: { role: string; uid: string }, body: unknown) => {
    const res: any = await (CALLABLE_MODULES as any)[mod](fakeEvent({ ...who, action, body }));
    return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
  };
  const place = async (tableId: string, qty: number, n: number) =>
    (await call("waiter", "createOrder", waiter, { tableId, clientRef: `race-${n}-`.padEnd(24, "x"), items: [{ id: dosa, qty }] })).body.ref as string;
  for (let i = 0; i < 10; i++) {
    const a = await seedTable(pool, `A${i}`), b = await seedTable(pool, `B${i}`);
    const gone = await place(a, 1, 2 * i);
    assert.equal((await call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: gone })).status, 200);
    const sid = (await openOn(a)).id;
    const stays = await place(a, 2, 2 * i + 1);
    const version = await sessionVersion(sid);
    const move = i % 2 ? call("billing", "moveItems", cashier, { session_id: sid, to_table_id: b, version, lines: [{ index: 0, item_id: dosa, qty: 1 }] })
      : call("billing", "moveTable", cashier, { session_id: sid, to_table_id: b });
    const rs = await Promise.all([move, call("kitchen", "acceptOrderToKitchen", cashier, { source: "qr", id: stays }),
      call("qrOrdersAdmin", "setQrOrderStatus", cashier, { ref: gone, status: "CANCELLED", reason: "race" })]);
    // The cancel can empty the bill first; the table then frees itself (#46) and the move finds no bill (404).
    assert.ok([200, 404, 409].includes(rs[0].status), JSON.stringify(rs[0].body));
    for (const r of rs.slice(1)) assert.ok([200, 409].includes(r.status), JSON.stringify(r.body));
    // the accepted order is on an open bill at its own table; the cancelled one's dosa is gone
    const o = (await q("SELECT table_id, table_session_id, status FROM qr_orders WHERE public_ref=$1", [stays]))[0];
    const s = (await q("SELECT table_id, status FROM table_sessions WHERE id=$1", [o.table_session_id]))[0];
    assert.deepEqual([o.status, s.status, s.table_id], ["ACCEPTED", "open", o.table_id]);
    assert.equal((await q("SELECT status FROM qr_orders WHERE public_ref=$1", [gone]))[0].status, "CANCELLED");
    assert.equal(qtyOf(await openOn(a), "Dosa") + qtyOf(await openOn(b), "Dosa"), 2);
    for (const t of [a, b]) {
      const open = await openOn(t), row = await tableRow(t);
      assert.deepEqual(row, open ? { status: "occupied", open_session_id: open.id } : { status: "available", open_session_id: null });
    }
  }
});
