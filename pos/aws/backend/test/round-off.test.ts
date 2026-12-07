/**
 * Round-off (migration 014): every FOOD, ALCOHOL and CAFE bill's payable total
 * is rounded to the nearest rupee, half-up, and the difference is stored, so
 * grand_total = subtotal − discount + tax + round_off.
 */
import "./_env";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, before, beforeEach, after } from "node:test";
import { Pool } from "pg";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as queriesHandler } from "../src/handlers/callable/queries";
import { handler as billingHandler } from "../src/handlers/callable/billing";
import { roundOffPaise, computeFoodBill, computeAlcoholBill, splitSettlement, ValidationError } from "../src/lib/money";

test("roundOffPaise: nearest rupee, half-up", () => {
  assert.equal(roundOffPaise(20850), 50, "₹208.50 → ₹209");
  assert.equal(roundOffPaise(20849), -49, "₹208.49 → ₹208");
  assert.equal(roundOffPaise(20800), 0);
  assert.equal(roundOffPaise(20801), -1);
  assert.equal(roundOffPaise(20899), 1);
  assert.equal(roundOffPaise(0), 0);
});

test("food, cafe and bar bills carry the round-off in the grand total", () => {
  const up = computeFoodBill([{ name: "Dosa", price: 198.5, qty: 1 }]);
  assert.deepEqual([up.roundOff, up.grandTotal], [0.5, 199]);
  const down = computeFoodBill([{ name: "Dosa", price: 198.49, qty: 1 }]);
  assert.deepEqual([down.roundOff, down.grandTotal], [-0.49, 198]);
  const gst = computeFoodBill([{ name: "Thali", price: 247, qty: 1 }], 0, 5); // 247 + 6.18 + 6.18 (#44) = 259.36
  assert.deepEqual([gst.tax, gst.roundOff, gst.grandTotal], [12.36, -0.36, 259]);
  const bar = computeAlcoholBill([{ name: "Lager", price: 100, qty: 1, taxRate: 18.5 }]); // 118.50
  assert.deepEqual([bar.roundOff, bar.grandTotal], [0.5, 119]);
});

test("a table settle rounds each bill on its own; the whole is the sum of the bills", () => {
  const s = splitSettlement([
    { itemKind: "food", itemId: null, itemName: "Dosa", brand: "", bottleSize: "", price: 99.5, qty: 1, taxRate: 0, lineTotal: 99.5 },
    { itemKind: "alcohol", itemId: null, itemName: "Lager", brand: "", bottleSize: "", price: 100, qty: 1, taxRate: 18.3, lineTotal: 100 },
  ]);
  const [food, bar] = s.groups;
  assert.deepEqual([food.roundOff, food.total], [0.5, 100]);
  assert.deepEqual([bar.roundOff, bar.total], [-0.3, 118]);
  assert.equal(s.grandTotal, 218);
});

test("a total that rounds past the largest storable amount is refused", () => {
  assert.throws(() => computeFoodBill([{ name: "x", price: 99_999_999.5, qty: 1 }]), ValidationError);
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
const row = async (id: string) => (await (await getPool()).query("SELECT subtotal, discount, tax, round_off, grand_total FROM bills WHERE id=$1", [id])).rows[0];

test("a counter bill stores its round-off, and getBill returns it", async () => {
  const pool = await getPool();
  const dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 198.5 });
  const res = await b("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = await row(res.body.id);
  assert.deepEqual([Number(r.round_off), Number(r.grand_total)], [0.5, 199]);
  const got = await q("getBill", { id: res.body.id });
  assert.equal(got.body.round_off, 0.5);
});

test("a CAFE bill with GST is rounded", async () => {
  const pool = await getPool();
  const tea = await seedItem(pool, { kind: "cafe", categoryId: await seedCategory(pool, "cafe"), name: "Chai", price: 21 });
  const res = await b("createBill", { type: "CAFE", items: [{ item_id: tea, qty: 1 }], gst_percent: 5 }, "cafe_billing"); // 21 + 0.53 + 0.53 (#44) = 22.06
  const r = await row(res.body.id);
  assert.deepEqual([Number(r.tax), Number(r.round_off), Number(r.grand_total)], [1.06, -0.06, 22]);
});

test("a settled table's bills are each rounded, and the reply is their sum", async () => {
  const pool = await getPool();
  const dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 99.5 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol"), name: "Lager", price: 100, taxRate: 18.3 });
  const sessionId = (await b("openTable", { table_id: await seedTable(pool, "T1") })).body.session.id;
  await q("saveTableSession", { id: sessionId, version: await sessionVersion(sessionId), items: [
    { item_kind: "food", item_id: dosa, item_name: "Dosa", price: 99.5, qty: 1 },
    { item_kind: "alcohol", item_id: beer, item_name: "Lager", price: 100, qty: 1 },
  ] });
  const res = await b("settleTable", { session_id: sessionId });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const rows = await Promise.all(res.body.bills.map((x: any) => row(x.id)));
  assert.deepEqual(rows.map((r) => [Number(r.round_off), Number(r.grand_total)]), [[0.5, 100], [-0.3, 118]]);
  assert.equal(res.body.grand_total, 218);
});

test("getBill carries what the tax invoice prints: the table and the cashier", async () => {
  const pool = await getPool();
  const dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 100 });
  const sessionId = (await b("openTable", { table_id: await seedTable(pool, "T7") })).body.session.id;
  await q("saveTableSession", { id: sessionId, version: await sessionVersion(sessionId), items: [{ item_kind: "food", item_id: dosa, item_name: "Dosa", price: 100, qty: 1 }] });
  const cashier = await seedUser(pool, "billing", "ravi");
  await pool.query("UPDATE users SET full_name='Ravi Kumar' WHERE uid=$1", [cashier]);
  const settled: any = await billingHandler(fakeEvent({ role: "billing", action: "settleTable", body: { session_id: sessionId }, uid: cashier }));
  const tableBill = JSON.parse(settled.body).bills[0].id;
  const t = await q("getBill", { id: tableBill });
  assert.deepEqual([t.body.table_no, t.body.cashier], ["T7", "Ravi Kumar"]);

  await pool.query("UPDATE users SET full_name='' WHERE uid=$1", [cashier]);
  const counter: any = await billingHandler(fakeEvent({ role: "billing", action: "createBill", body: { type: "FOOD", items: [{ item_id: dosa, qty: 1 }] }, uid: cashier }));
  const c = await q("getBill", { id: JSON.parse(counter.body).id });
  assert.deepEqual([c.body.table_no, c.body.cashier], [null, "ravi"], "no table; the username when there is no full name");
});

/* ── Migration 014 ───────────────────────────────────────────────────────── */

const adminUrl = process.env.TEST_ADMIN_DATABASE_URL || process.env.DATABASE_URL!;
const admin = new Pool({ connectionString: adminUrl, max: 1, allowExitOnIdle: true });
after(() => admin.end());
const MIG = join(__dirname, "../../db/migrations");
const sql = (p: string) => readFileSync(join(MIG, p), "utf8");
const insertBill = (id: string, roundOff: number) => admin.query(
  `INSERT INTO bills (id, bill_no, bill_no_lower, type, source, customer_name, customer_phone, customer_name_lower, search_tokens,
     subtotal, discount, tax, round_off, grand_total, payment_method, status, created_at, date_key, hour, items)
   VALUES ($1,$1,$1,'FOOD','counter','-','-','-','{}',100,0,0,$2::numeric,100+$2::numeric,'Cash','confirmed',now(),'2026-12-05',12,'[]')`,
  [id, roundOff],
);

test("014: a round-off outside ±0.50 is refused by the database", async () => {
  await assert.rejects(insertBill("FOOD-X1", 0.51), /bills_round_off_check/);
  await assert.rejects(insertBill("FOOD-X2", -0.51), /bills_round_off_check/);
  await insertBill("FOOD-X3", -0.5);
});

test("014: the rollback refuses while a bill carries a round-off, then rolls back and re-applies", async () => {
  await insertBill("FOOD-X4", 0.25);
  await assert.rejects(admin.query(sql("rollback/014_bill_round_off.down.sql")), /round-off/);
  await resetDb();
  try {
    await admin.query(sql("rollback/014_bill_round_off.down.sql"));
    const gone = await admin.query("SELECT 1 FROM information_schema.columns WHERE table_name='bills' AND column_name='round_off'");
    assert.equal(gone.rowCount, 0);
  } finally {
    await admin.query(sql("014_bill_round_off.sql"));
    await admin.query(sql("014_bill_round_off.sql")); // safe to run twice
  }
  await insertBill("FOOD-X5", 0);
  await assert.rejects(insertBill("FOOD-X6", 0.6), /bills_round_off_check/);
});
