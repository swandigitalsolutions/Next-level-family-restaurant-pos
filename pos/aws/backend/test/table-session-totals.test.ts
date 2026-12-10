import "./_env";
import { sessionVersion } from "./_helpers";
import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionTotals } from "../src/lib/tableSession";
import { lineTaxPaise, toPaise } from "../src/lib/money";

/**
 * The running table bill must add up to the orders on it, to the paisa. QR
 * and waiter orders tax each line half-up in whole paise (T-12, lib/money
 * lineTaxPaise); the session's own total used to round the float sum
 * instead, so two orders could show a bill one paisa off their sum.
 */
const line = (lineTotal: number, taxRate: number) => ({ kind: "alcohol", lineTotal, taxRate });

test("session tax is the sum of per-line taxes rounded half-up in paise", () => {
  // 12.25 at 18% = 220.5 paise per line -> 221 each, 442 for two (float sum: 441).
  const items = [line(12.25, 18), line(12.25, 18)];
  const t = sessionTotals(items);
  assert.equal(t.tax, 4.42);
  assert.equal(t.subtotal, 24.5);
  assert.equal(t.grandTotal, 28.92);
});

test("the session equals the sum of its orders, each priced by the shared rule", () => {
  const orders = [[line(250, 18), line(12.25, 18)], [line(12.25, 18)], [{ kind: "food", lineTotal: 200, taxRate: 0 }]];
  const orderTax = orders.map((o) => o.reduce((s, l) => s + lineTaxPaise(toPaise(l.lineTotal), l.taxRate), 0));
  const t = sessionTotals(orders.flat());
  assert.equal(Math.round(t.tax * 100), orderTax.reduce((a, b) => a + b, 0));
});

test("food carries no tax and an empty session is zero", () => {
  assert.deepEqual(sessionTotals([{ kind: "food", lineTotal: 480, taxRate: 0 }]), { subtotal: 480, tax: 0, grandTotal: 480 });
  assert.deepEqual(sessionTotals([]), { subtotal: 0, tax: 0, grandTotal: 0 });
});

test("the till's own table save taxes per line in paise too", async () => {
  const { getPool } = await import("../src/lib/db");
  const { resetDb, fakeEvent, seedTable, seedCategory, seedItem, seedUser } = await import("./_helpers");
  const { handler: billing } = await import("../src/handlers/callable/billing");
  const { handler: queries } = await import("../src/handlers/callable/queries");
  await resetDb();
  const pool = await getPool();
  const uid = await seedUser(pool, "billing", "till");
  const tableId = await seedTable(pool, "T1");
  const cat = await seedCategory(pool, "alcohol", "Shots");
  const shot = await seedItem(pool, { kind: "alcohol", categoryId: cat, name: "Shot", price: 12.25, taxRate: 18 });
  const as = async (h: any, action: string, body: unknown) => {
    const r: any = await h(fakeEvent({ role: "billing", uid, action, body }));
    return { status: r.statusCode, body: JSON.parse(r.body) };
  };
  const opened = await as(billing, "openTable", { table_id: tableId });
  const line = { item_kind: "alcohol", item_id: shot, qty: 1 };
  const saved = await as(queries, "saveTableSession", { id: opened.body.session.id, version: await sessionVersion(opened.body.session.id), items: [line, line] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.tax, 4.42);
  const row = (await pool.query("SELECT tax, grand_total FROM table_sessions WHERE id=$1", [opened.body.session.id])).rows[0];
  assert.deepEqual([Number(row.tax), Number(row.grand_total)], [4.42, 28.92]);
  // and what the till shows: the open bill, and the table list
  const shown = await as(queries, "getTableSession", { id: opened.body.session.id });
  assert.equal(shown.body.tax, 4.42, JSON.stringify(shown.body));
  const tables = await as(queries, "listTables", {});
  assert.equal(tables.body.find((t: any) => t.id === tableId).tax, 4.42);
  // V3: the tile shows what Settle charges: 28.92 rounds to ₹29.
  assert.equal(tables.body.find((t: any) => t.id === tableId).payable, 29);
});

test("V3 a food table's tile is its payable at the till's default 5% GST, rounded like the bill", async () => {
  const { payable } = await import("../src/lib/tableSession");
  const food = (lineTotal: number) => ({ kind: "food", item_id: "f", price: lineTotal, qty: 1, lineTotal, taxRate: 0 });
  assert.equal(payable([food(200)]), 210);
  assert.equal(payable([food(199)]), 209); // 208.95 -> ₹209
  assert.equal(payable([food(200), { kind: "alcohol", item_id: "b", price: 100, qty: 1, lineTotal: 100, taxRate: 18 }]), 328); // 210 + 118
  assert.equal(payable([]), 0);
});
