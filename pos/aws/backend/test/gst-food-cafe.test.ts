/**
 * GST on food and cafe bills (3 Dec owner decision): the cashier enters a GST
 * rate (0, 5, 12, 18 or 28 %) beside the discount. Like bar bills (T-06), GST
 * is charged on the value AFTER the discount, spread over the lines in whole
 * paise and rounded half-up per line, and the lines keep their rate, share of
 * the discount, taxable value and tax so the bill can print CGST + SGST and
 * the integrity check can re-derive it.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { computeFoodBill, splitSettlement, gstPercentOf, ValidationError } from "../src/lib/money";

/* ── The arithmetic ─────────────────────────────────────────────────────── */

test("food GST is charged on the value after the discount, and each line keeps its tax", () => {
  const r = computeFoodBill([{ name: "Dosa", price: 100, qty: 2 }], 20, 5);
  assert.equal(r.subtotal, 200);
  assert.equal(r.discount, 20);
  assert.equal(r.tax, 9, "5% of 180, not of 200");
  assert.equal(r.grandTotal, 189);
  assert.deepEqual(
    { taxRate: (r.items[0] as any).taxRate, discount: (r.items[0] as any).discount, taxableValue: (r.items[0] as any).taxableValue, taxAmount: (r.items[0] as any).taxAmount },
    { taxRate: 5, discount: 20, taxableValue: 180, taxAmount: 9 },
  );
});

test("food GST rounds half-up per line, in whole paise", () => {
  // #44: per line, CGST = SGST = half-up of half: 105 → 2.63 + 2.63; 33 → 0.83 + 0.83 → 6.92
  const r = computeFoodBill([{ name: "A", price: 105, qty: 1 }, { name: "B", price: 33, qty: 1 }], 0, 5);
  assert.equal(r.tax, 6.92);
  assert.equal(r.grandTotal, 145, "144.92, rounded to the rupee");
});

test("a food bill with no GST keeps the old line shape and no tax", () => {
  const r = computeFoodBill([{ name: "Dosa", price: 100, qty: 2 }], 0, 0);
  assert.equal(r.tax, 0);
  assert.equal(r.grandTotal, 200);
  assert.equal("taxRate" in (r.items[0] as any), false);
});

test("gstPercentOf accepts only the GST slabs, and nothing means no GST", () => {
  for (const ok of [0, 5, 12, 18, 28, "5", "18"]) assert.equal(gstPercentOf(ok), Number(ok));
  for (const none of [undefined, null, ""]) assert.equal(gstPercentOf(none), 0);
  for (const bad of [7, -5, 100, "abc", 5.5, "1e1", Infinity, {}]) assert.throws(() => gstPercentOf(bad), ValidationError, `rejects ${String(bad)}`);
});

test("a mixed table: the food bill takes its GST rate, the bar bill keeps its per-drink tax", () => {
  const lines: any[] = [
    { itemKind: "food", itemId: "f", itemName: "Thali", brand: "", bottleSize: "", price: 280, qty: 1, taxRate: 0, lineTotal: 280 },
    { itemKind: "alcohol", itemId: "k", itemName: "Kingfisher", brand: "", bottleSize: "", price: 250, qty: 2, taxRate: 18, lineTotal: 500 },
  ];
  const s = splitSettlement(lines, 100, 5);
  const food = s.groups.find((g) => g.kind === "food")!;
  const alc = s.groups.find((g) => g.kind === "alcohol")!;
  assert.equal(food.discount, 35.9);
  assert.equal(food.tax, 12.2, "5% of 244.10: 6.10 + 6.10 (#44)");
  assert.equal(food.total, 256, "256.31, rounded to the rupee");
  assert.equal(alc.tax, 78.46, "the bar bill is unchanged (T-06)");
  assert.equal((food.items[0] as any).taxRate, 5);
  assert.equal((food.items[0] as any).taxAmount, 12.2);
  assert.equal(Math.round(s.grandTotal * 100), 25600 + Math.round(alc.total * 100));
});

test("a table's size check counts food GST rounded per line, as it will be billed", () => {
  // 199 lines of ₹0.10 at 5% are 0.5 paise each, billed as 1 paisa each: ₹1.99,
  // not ₹0.995. With them the bill is ₹100,000,000.64, over the ₹99,999,999.99 cap.
  const line = (lineTotal: number) => ({ itemKind: "food", itemId: "f", itemName: "X", brand: "", bottleSize: "", price: lineTotal, qty: 1, taxRate: 0, lineTotal });
  const lines: any[] = [line(95_238_075), ...Array.from({ length: 199 }, () => line(0.1))];
  assert.throws(() => splitSettlement(lines, 0, 5), ValidationError);
});

test("a table settled without GST still gives an untaxed food bill", () => {
  const lines: any[] = [{ itemKind: "food", itemId: "f", itemName: "Thali", brand: "", bottleSize: "", price: 280, qty: 1, taxRate: 0, lineTotal: 280 }];
  const s = splitSettlement(lines, 0);
  assert.equal(s.groups[0].tax, 0);
  assert.equal(s.grandTotal, 280);
});

/* ── Through the API ────────────────────────────────────────────────────── */

before(async () => { await getPool(); });
beforeEach(resetDb);

async function callAs(handler: any, action: string, body: unknown, role = "billing") {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  const res: any = await handler(fakeEvent({ role, action, body, uid }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}
const b = (action: string, body: unknown, role = "billing") => callAs(billingHandler, action, body, role);
const q = (action: string, body: unknown, role = "billing") => callAs(queriesHandler, action, body, role);

async function menu() {
  const pool = await getPool();
  const food = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Biryani", price: 260 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol", "Beer"), name: "Lager", price: 200, taxRate: 18 });
  const tea = await seedItem(pool, { kind: "cafe", categoryId: await seedCategory(pool, "cafe", "Tea"), name: "Chai", price: 20 });
  const tableId = await seedTable(pool, "T1");
  return { pool, food, beer, tea, tableId };
}
const billRow = async (id: string) => (await (await getPool()).query("SELECT tax, discount, grand_total, items FROM bills WHERE id=$1", [id])).rows[0];

test("a counter FOOD bill with 5% GST stores the tax on the discounted value", async () => {
  const { food } = await menu();
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: food, qty: 1 }], discount: 60, gst_percent: 5 }, "manager"); // 23%: over the till cap (#50)
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const bill = await billRow(res.body.id);
  assert.equal(Number(bill.tax), 10, "5% of 200");
  assert.equal(Number(bill.grand_total), 210);
  assert.equal(bill.items[0].taxRate, 5);
  assert.equal(bill.items[0].taxableValue, 200);
});

test("a CAFE bill takes GST too", async () => {
  const { tea } = await menu();
  const res = await b("createBill", { type: "CAFE", items: [{ item_id: tea, qty: 5 }], gst_percent: 5 }, "cafe_billing");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const bill = await billRow(res.body.id);
  assert.equal(Number(bill.tax), 5);
  assert.equal(Number(bill.grand_total), 105);
});

test("a bar bill ignores gst_percent: its tax still comes from each drink", async () => {
  const { beer } = await menu();
  const res = await b("createBill", { type: "ALCOHOL", items: [{ item_id: beer, qty: 1 }], gst_percent: 5 });
  assert.equal(res.status, 200);
  assert.equal(Number((await billRow(res.body.id)).tax), 36, "18% of 200");
});

test("a GST rate outside the slabs is refused and nothing is billed", async () => {
  const { food, pool } = await menu();
  for (const bad of [7, -5, 100, "abc"]) {
    const res = await b("createBill", { type: "FOOD", items: [{ item_id: food, qty: 1 }], gst_percent: bad });
    assert.equal(res.status, 422, `gst_percent ${bad}`);
  }
  assert.equal((await pool.query("SELECT count(*)::int n FROM bills")).rows[0].n, 0);
});

test("the old tax_percent field still cannot tax a food bill", async () => {
  const { food } = await menu();
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: food, qty: 1 }], tax_percent: 18 });
  assert.equal(res.status, 200);
  assert.equal(Number((await billRow(res.body.id)).tax), 0);
});

test("settling a table with 5% GST taxes the food bill after its share of the discount", async () => {
  const { food, beer, tableId } = await menu();
  const sessionId = (await b("openTable", { table_id: tableId })).body.session.id;
  const saved = await q("saveTableSession", {
    id: sessionId,
    version: await sessionVersion(sessionId),
    items: [
      { item_kind: "food", item_id: food, item_name: "Biryani", price: 260, qty: 1 },
      { item_kind: "alcohol", item_id: beer, item_name: "Lager", price: 200, qty: 1 },
    ],
  });
  assert.equal(saved.status, 200);
  const settled = await b("settleTable", { session_id: sessionId, discount: 46, gst_percent: 5 });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  const foodBill = settled.body.bills.find((x: any) => x.type === "FOOD");
  const row = await billRow(foodBill.id);
  // discount 46 split 260:200 → food 26.00; 5% of 234.00 = 11.70
  assert.equal(Number(row.discount), 26);
  assert.equal(Number(row.tax), 11.7);
  assert.equal(Number(row.grand_total), 246, "245.70, rounded to the rupee");
  assert.equal(row.items[0].taxRate, 5);
});

test("settling a table with a bad GST rate is refused and the table stays open", async () => {
  const { food, tableId, pool } = await menu();
  const sessionId = (await b("openTable", { table_id: tableId })).body.session.id;
  await q("saveTableSession", { id: sessionId, version: await sessionVersion(sessionId), items: [{ item_kind: "food", item_id: food, item_name: "Biryani", price: 260, qty: 1 }] });
  const res = await b("settleTable", { session_id: sessionId, gst_percent: 9 });
  assert.equal(res.status, 422);
  assert.equal((await pool.query("SELECT status FROM table_sessions WHERE id=$1", [sessionId])).rows[0].status, "open");
});

/* #44 (R1-40): CGST and SGST are equal on a GST invoice - each half rounded to the paisa. */
test("#44: ₹101 at 5% is 2.53 + 2.53 = 5.06 (not 5.05 split 2.53/2.52); a table settle the same; bar tax unchanged", () => {
  const counter = computeFoodBill([{ name: "Dosa", price: 101, qty: 1 }], 0, 5);
  assert.equal(counter.tax, 5.06);
  assert.equal(counter.items[0].taxAmount, 5.06);
  const table = splitSettlement([
    { itemKind: "food", itemName: "Dosa", price: 101, qty: 1, lineTotal: 101, taxRate: 0 } as any,
    { itemKind: "alcohol", itemName: "Beer", price: 101, qty: 1, lineTotal: 101, taxRate: 5 } as any,
  ], 0, 5);
  assert.deepEqual(table.groups.map((g) => [g.kind, g.tax]), [["food", 5.06], ["alcohol", 5.05]]);
});
