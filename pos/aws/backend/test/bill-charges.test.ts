/**
 * AC Hall and Packing charges on food bills (migration 023, 25 Dec 2026).
 *
 * The cashier turns AC Hall on (a flat ₹15 the server owns) and/or types a
 * packing charge. Both are their own lines on the FOOD bill, taxed at the
 * bill's food GST rate; the discount reduces item value only. So:
 *   grand_total = subtotal − discount + ac_charge + packing_charge + tax + round_off
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { billChargesOf, computeFoodBill, splitSettlement, NO_CHARGES, toPaise, ValidationError, type SessionLine } from "../src/lib/money";
import { AC_HALL_CHARGE, MAX_PACKING_CHARGE } from "../src/lib/config";

const food = (name: string, price: number, qty = 1): SessionLine => ({ itemKind: "food", itemId: null, itemName: name, brand: "", bottleSize: "", price, qty, taxRate: 0, lineTotal: price * qty });
const bar = (name: string, price: number, taxRate = 18): SessionLine => ({ itemKind: "alcohol", itemId: null, itemName: name, brand: "", bottleSize: "", price, qty: 1, taxRate, lineTotal: price });

/** The bill identity, in paise. */
function adds(b: { subtotal: number; discount: number; tax: number; roundOff: number; acCharge: number; packingCharge: number }, total: number) {
  assert.equal(toPaise(b.subtotal) - toPaise(b.discount) + toPaise(b.acCharge) + toPaise(b.packingCharge) + toPaise(b.tax) + toPaise(b.roundOff), toPaise(total));
}

test("the server owns the amounts: AC Hall is ₹15, packing at most ₹2,000", () => {
  assert.equal(AC_HALL_CHARGE, 15);
  assert.equal(MAX_PACKING_CHARGE, 2000);
});

test("no charges: computeFoodBill is exactly what it was", () => {
  const fixtures: Array<[Array<{ name: string; price: number; qty: number }>, number, number]> = [
    [[{ name: "Dosa", price: 198.5, qty: 1 }], 0, 0],
    [[{ name: "Thali", price: 247, qty: 1 }], 0, 5],
    [[{ name: "Thali", price: 250, qty: 2 }, { name: "Lassi", price: 60, qty: 3 }], 40, 5],
  ];
  for (const [items, discount, gst] of fixtures) {
    const before = computeFoodBill(items, discount, gst);
    const after = computeFoodBill(items, discount, gst, NO_CHARGES);
    assert.deepEqual(after, before);
    assert.deepEqual([before.acCharge, before.packingCharge, before.chargesTax], [0, 0, 0]);
  }
});

test("AC Hall on, no GST: a ₹200 thali bills ₹215", () => {
  const b = computeFoodBill([{ name: "Thali", price: 200, qty: 1 }], 0, 0, { ac: 15, packing: 0 });
  assert.deepEqual([b.acCharge, b.packingCharge, b.chargesTax, b.tax, b.grandTotal], [15, 0, 0, 0, 215]);
  adds(b, b.grandTotal);
});

test("AC + packing at 5% GST with a ₹20 discount: GST on the charges, discount on items only", () => {
  // items 500 − 20 = 480 taxable → 12.00 + 12.00; AC 15 → 0.38 + 0.38; packing 30 → 0.75 + 0.75
  const b = computeFoodBill([{ name: "Biryani", price: 500, qty: 1 }], 20, 5, { ac: 15, packing: 30 });
  assert.equal(b.chargesTax, 2.26);
  assert.equal(b.tax, 26.26);
  assert.equal(b.roundOff, -0.26);
  assert.equal(b.grandTotal, 551);
  assert.equal(b.items[0].taxAmount, 24, "the item lines carry only the items' own tax");
  adds(b, b.grandTotal);
});

test("billChargesOf: only a real true turns AC on; packing is checked and rounded to the paisa", () => {
  assert.deepEqual(billChargesOf(true, 0), { ac: 15, packing: 0 });
  assert.deepEqual(billChargesOf("yes", 0), { ac: 0, packing: 0 });
  assert.deepEqual(billChargesOf(undefined, undefined), { ac: 0, packing: 0 });
  assert.deepEqual(billChargesOf(false, "25.555"), { ac: 0, packing: 25.56 });
  assert.deepEqual(billChargesOf(false, 2000), { ac: 0, packing: 2000 });
  assert.throws(() => billChargesOf(false, -1), (e: any) => e instanceof ValidationError && /between ₹0 and ₹2,000/.test(e.message));
  assert.throws(() => billChargesOf(false, 2000.01), ValidationError);
  assert.throws(() => billChargesOf(false, "abc"), ValidationError);
});

test("splitSettlement: the charges ride the food bill, never the bar bill", () => {
  const s = splitSettlement([food("Thali", 300), bar("Lager", 200)], 0, 5, { ac: 15, packing: 20 });
  const f = s.groups.find((g) => g.kind === "food")!;
  const a = s.groups.find((g) => g.kind === "alcohol")!;
  assert.deepEqual([f.acCharge, f.packingCharge], [15, 20]);
  assert.deepEqual([a.acCharge, a.packingCharge, a.chargesTax], [0, 0, 0]);
  assert.equal(f.chargesTax, 1.76); // 15 → 0.38+0.38, 20 → 0.50+0.50
  for (const g of s.groups) adds({ ...g, acCharge: g.acCharge, packingCharge: g.packingCharge }, g.total);
  assert.equal(toPaise(s.grandTotal), s.groups.reduce((p, g) => p + toPaise(g.total), 0), "the table total is the sum of its bills");
});

test("splitSettlement: no charges leaves a settle exactly as before", () => {
  const lines = [food("Thali", 300), food("Dosa", 99.5), bar("Lager", 200)];
  assert.deepEqual(splitSettlement(lines, 50, 5, NO_CHARGES), splitSettlement(lines, 50, 5));
});

test("splitSettlement: charges on a table with only bar items are refused", () => {
  assert.throws(() => splitSettlement([bar("Lager", 200)], 0, 0, { ac: 15, packing: 0 }),
    (e: any) => e instanceof ValidationError && e.message === "AC Hall and Packing charges go on the food bill. Add a food item first.");
  assert.doesNotThrow(() => splitSettlement([bar("Lager", 200)], 0, 0, NO_CHARGES));
});

/* ── Through the API and the database ───────────────────────────────────── */

before(async () => { await getPool(); });
beforeEach(resetDb);

async function callAs(handler: any, action: string, body: unknown, role = "billing") {
  const uid = await seedUser(await getPool(), role);
  const res: any = await handler(fakeEvent({ role, action, body, uid }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}
const b = (action: string, body: unknown, role = "billing") => callAs(billingHandler, action, body, role);
const q = (action: string, body: unknown, role = "billing") => callAs(queriesHandler, action, body, role);
const row = async (id: string) => {
  const r = (await (await getPool()).query("SELECT type, subtotal, discount, tax, round_off, grand_total, ac_charge, packing_charge, charges_tax FROM bills WHERE id=$1", [id])).rows[0];
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "type" ? v : Number(v)])) as any;
};
async function menu() {
  const pool = await getPool();
  const thali = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Thali", price: 200 });
  const lager = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol"), name: "Lager", price: 200, taxRate: 18 });
  const chai = await seedItem(pool, { kind: "cafe", categoryId: await seedCategory(pool, "cafe"), name: "Chai", price: 20 });
  return { thali, lager, chai };
}
async function tableWith(lines: Array<{ kind: "food" | "alcohol"; id: string; name: string; price: number }>) {
  const pool = await getPool();
  const sessionId = (await b("openTable", { table_id: await seedTable(pool, "T" + Math.floor(Math.random() * 1e6)) })).body.session.id;
  await q("saveTableSession", { id: sessionId, version: await sessionVersion(sessionId), items: lines.map((l) => ({ item_kind: l.kind, item_id: l.id, item_name: l.name, price: l.price, qty: 1 })) });
  return sessionId;
}

test("createBill FOOD with AC Hall stores ac_charge 15 and the total includes it", async () => {
  const { thali } = await menu();
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], ac_hall: true, packing_charge: 10, gst_percent: 5 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = await row(res.body.id);
  // 200 → 5.00 + 5.00; AC 15 → 0.38 + 0.38; packing 10 → 0.25 + 0.25 = 11.26 tax; 225 + 11.26 = 236.26 → 236
  assert.deepEqual([r.ac_charge, r.packing_charge, r.charges_tax, r.tax, r.round_off, r.grand_total], [15, 10, 1.26, 11.26, -0.26, 236]);
  const got = await q("getBill", { id: res.body.id });
  assert.deepEqual([got.body.ac_charge, got.body.packing_charge], [15, 10]);
});

test("charges are for food bills only: bar and cafe bills refuse them", async () => {
  const { lager, chai } = await menu();
  const bar = await b("createBill", { type: "ALCOHOL", items: [{ item_id: lager, qty: 1 }], ac_hall: true });
  assert.equal(bar.status, 422);
  assert.equal(bar.body.error.message, "AC Hall and Packing charges are for food bills only.");
  const cafe = await b("createBill", { type: "CAFE", items: [{ item_id: chai, qty: 1 }], packing_charge: 10 }, "cafe_billing");
  assert.equal(cafe.status, 422);
  const plain = await b("createBill", { type: "ALCOHOL", items: [{ item_id: lager, qty: 1 }], ac_hall: false, packing_charge: 0 });
  assert.equal(plain.status, 200, "an explicit off/zero is not a charge");
});

test("a packing charge out of range is refused with the cashier's message", async () => {
  const { thali } = await menu();
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], packing_charge: 2500 });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.message, "Packing charges must be between ₹0 and ₹2,000.");
});

test("Owner's account ignores the charges: nothing is charged", async () => {
  const { thali } = await menu();
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], ac_hall: true, packing_charge: 20, payment_method: "OWNER", note: "family" }, "manager");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = await row(res.body.id);
  assert.deepEqual([r.ac_charge, r.packing_charge, r.charges_tax, r.tax, r.grand_total], [0, 0, 0, 0, 0]);
});

test("a retried counter bill with AC on is one bill with the same charges", async () => {
  const { thali } = await menu();
  const body = { type: "FOOD", items: [{ item_id: thali, qty: 1 }], ac_hall: true, client_ref: "retry-key-ac-hall-0000000001" };
  const uid = await seedUser(await getPool(), "billing");
  const send = async () => JSON.parse(((await billingHandler(fakeEvent({ role: "billing", action: "createBill", body, uid }))) as any).body);
  const first = { body: await send() };
  const again = { body: await send() };
  assert.equal(again.body.deduplicated, true);
  assert.equal(again.body.id, first.body.id);
  const n = (await (await getPool()).query("SELECT count(*)::int AS n FROM bills")).rows[0].n;
  assert.equal(n, 1);
  assert.equal((await row(first.body.id)).ac_charge, 15);
});

test("settleTable: food + bar with packing 20 puts it on the FOOD bill only", async () => {
  const { thali, lager } = await menu();
  const sessionId = await tableWith([{ kind: "food", id: thali, name: "Thali", price: 200 }, { kind: "alcohol", id: lager, name: "Lager", price: 200 }]);
  const res = await b("settleTable", { session_id: sessionId, packing_charge: 20, ac_hall: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const rows = await Promise.all(res.body.bills.map((x: any) => row(x.id)));
  const food = rows.find((r) => r.type === "FOOD"); const bar = rows.find((r) => r.type === "ALCOHOL");
  assert.deepEqual([food.ac_charge, food.packing_charge, food.grand_total], [15, 20, 235]);
  assert.deepEqual([bar.ac_charge, bar.packing_charge, bar.charges_tax], [0, 0, 0]);
  assert.equal(res.body.grand_total, rows.reduce((a, r) => a + r.grand_total, 0));
});

test("settleTable with only bar items refuses the charges and leaves the table open", async () => {
  const { lager } = await menu();
  const sessionId = await tableWith([{ kind: "alcohol", id: lager, name: "Lager", price: 200 }]);
  const res = await b("settleTable", { session_id: sessionId, ac_hall: true });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.message, "AC Hall and Packing charges go on the food bill. Add a food item first.");
  const s = (await (await getPool()).query("SELECT status FROM table_sessions WHERE id=$1", [sessionId])).rows[0];
  assert.equal(s.status, "open");
});

test("a bill without the new fields is exactly as before", async () => {
  const { thali } = await menu();
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], gst_percent: 5 });
  const r = await row(res.body.id);
  assert.deepEqual([r.subtotal, r.tax, r.round_off, r.grand_total, r.ac_charge, r.packing_charge, r.charges_tax], [200, 10, 0, 210, 0, 0, 0]);
});

/* ── Reports, CSV and the month report ──────────────────────────────────── */

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  let out = "";
  for await (const chunk of stream) out += chunk.toString();
  return out;
}

test("CSV: the two charge columns are appended last, so existing columns keep their places", async () => {
  const { CSV_HEADER, billsCsvStream } = await import("../src/lib/csvExport");
  assert.deepEqual(CSV_HEADER.slice(-3), ["Cancel Reason", "AC Hall Charges", "Packing Charges"]);
  const { thali } = await menu();
  await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], ac_hall: true });
  const csv = await collect(billsCsvStream(await getPool(), { type: "all", from: "", to: "" }));
  const [, line] = csv.split("\r\n");
  const cells = line.split(",");
  assert.deepEqual(cells.slice(-2), ["15.00", "0.00"]);
  assert.equal(cells.length, CSV_HEADER.length);
});

test("salesFor and gstFor count the charges: taxable includes them and tax adds up to the bills'", async () => {
  const { salesFor, gstFor } = await import("../src/lib/monthReport");
  const { thali } = await menu();
  await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], ac_hall: true, packing_charge: 10, gst_percent: 5 });
  await b("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 1 }], gst_percent: 5 });
  const pool = await getPool();
  const day = (await pool.query("SELECT min(date_key) AS d FROM bills")).rows[0].d;
  const sales = await salesFor(pool, day, day);
  assert.equal(sales.totals.ac_charge, 15);
  assert.equal(sales.totals.packing_charge, 10);
  assert.equal(sales.totals.net, 236 + 210);
  const gst = await gstFor(pool, day, day);
  const food5 = gst.rows.find((r: any) => r.group === "FOOD_CAFE" && r.rate === 5)!;
  assert.equal(food5.taxable, 200 + 25 + 200, "items plus the charges, at the food rate");
  const billsTax = (await pool.query("SELECT sum(tax)::numeric AS t FROM bills")).rows[0].t;
  assert.equal(food5.tax, Number(billsTax), "GST by rate adds up to the tax on the bills");
});
