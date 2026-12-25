/**
 * Reports (admin, manager and owner, read-only): the GST report over a date
 * range and the day-end (Z) report for one restaurant day.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { dateKey } from "../src/lib/money";
import { resetDb, seedCategory, seedItem, seedUser, fakeEvent } from "./_helpers";
import { handler as reports } from "../src/handlers/callable/reports";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as queries } from "../src/handlers/callable/queries";
import { handler as dashboard } from "../src/handlers/callable/dashboard";

before(async () => { await getPool(); });
beforeEach(resetDb);

async function callAs(handler: any, action: string, body: unknown, role: string) {
  const uid = await seedUser(await getPool(), role);
  const res: any = await handler(fakeEvent({ role, action, body, uid }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}
const today = dateKey(new Date(), "Asia/Kolkata");

/** Three paying bills and one cancelled one, all today. */
async function sales() {
  const pool = await getPool();
  const food = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Thali", price: 247 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol"), name: "Lager", price: 200, taxRate: 18 });
  const tea = await seedItem(pool, { kind: "cafe", categoryId: await seedCategory(pool, "cafe"), name: "Chai", price: 21 });
  const bill = async (body: unknown, role = "billing") => {
    const r = await callAs(billing, "createBill", body, role);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  // FOOD: 247 − 7 = 240 @5% → 12.00, total 252
  await bill({ type: "FOOD", items: [{ item_id: food, qty: 1 }], discount: 7, gst_percent: 5, payment_method: "UPI" });
  // FOOD: 247 @5% → 12.35, CGST 6.18 + SGST 6.17, total 259.35 → 259 (−0.35)
  await bill({ type: "FOOD", items: [{ item_id: food, qty: 1 }], gst_percent: 5 });
  // CAFE: 21 @5% → 1.05, total 22.05 → 22 (−0.05)
  await bill({ type: "CAFE", items: [{ item_id: tea, qty: 1 }], gst_percent: 5, payment_method: "Card" }, "cafe_billing");
  // ALCOHOL: 200 @18% = 36, total 236 — then cancelled
  const alc = await bill({ type: "ALCOHOL", items: [{ item_id: beer, qty: 1 }] });
  const v = await callAs(billing, "voidBill", { bill_id: alc.id, reason: "rung on the wrong table" }, "manager");
  assert.equal(v.status, 200);
  // ALCOHOL: 2 × 200 @18% = 72, total 472
  await bill({ type: "ALCOHOL", items: [{ item_id: beer, qty: 2 }] });
}

test("GST report: per rate, food and cafe split into CGST/SGST bill by bill, bar tax as one figure, voids excluded", async () => {
  await sales();
  const r = await callAs(reports, "gstReport", { from: today, to: today }, "manager");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.rows, [
    // #44: CGST and SGST are each rounded and equal on every bill: 6.00 + 6.18 + 0.53
    { group: "FOOD_CAFE", rate: 5, taxable: 508, cgst: 12.71, sgst: 12.71, tax: 25.42 },
    { group: "ALCOHOL", rate: 18, taxable: 400, cgst: null, sgst: null, tax: 72 },
  ]);
  assert.deepEqual(r.body.totals, { taxable: 908, cgst: 12.71, sgst: 12.71, tax: 97.42 });
  assert.equal(r.body.bills, 4);
});

test("GST report: a bill without GST is reported at 0% on its discounted value", async () => {
  const pool = await getPool();
  const food = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Dosa", price: 100 });
  await callAs(billing, "createBill", { type: "FOOD", items: [{ item_id: food, qty: 1 }], discount: 10 }, "billing");
  const r = await callAs(reports, "gstReport", { from: today, to: today }, "owner");
  assert.deepEqual(r.body.rows, [{ group: "FOOD_CAFE", rate: 0, taxable: 90, cgst: 0, sgst: 0, tax: 0 }]);
});

test("GST report refuses an impossible date and a range over 92 days", async () => {
  for (const body of [{ from: "2026-02-30", to: "2026-03-01" }, { from: "2026-13-01" }, { from: "2026-03-02", to: "2026-03-01" }, { from: "2026-01-01", to: "2026-04-05" }]) {
    assert.equal((await callAs(reports, "gstReport", body, "admin")).status, 422, JSON.stringify(body));
  }
  assert.equal((await callAs(reports, "gstReport", { from: "2026-01-01", to: "2026-04-02" }, "admin")).status, 200, "92 days is allowed");
});

test("day-end report: totals, payment and type splits, voids listed, and net equals the dashboard's sales today", async () => {
  await sales();
  const r = await callAs(reports, "dayEnd", { date: today }, "admin");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body;
  assert.deepEqual(d.totals, { bills: 4, gross: 915, discount: 7, tax: 97.42, round_off: -0.42, net: 1005, ac_charge: 0, packing_charge: 0 });
  assert.deepEqual(d.by_payment, [
    { key: "Card", bills: 1, net: 22 },
    { key: "Cash", bills: 2, net: 731 },
    { key: "UPI", bills: 1, net: 252 },
  ]);
  assert.deepEqual(d.by_type, [
    { key: "ALCOHOL", bills: 1, net: 472 },
    { key: "CAFE", bills: 1, net: 22 },
    { key: "FOOD", bills: 2, net: 511 },
  ]);
  assert.equal(d.voided.count, 1);
  assert.equal(d.voided.amount, 236);
  assert.equal(d.voided.bills[0].reason, "rung on the wrong table");
  await callAs(dashboard, "rebuildStats", {}, "admin"); // the snapshot refresh after a bill is debounced
  const dash = await callAs(queries, "dashboard", {}, "admin");
  assert.equal(dash.body.total_sales_today, d.totals.net);
});

test("day-end report: a day with no sales is all zeros; an impossible date is 422", async () => {
  const r = await callAs(reports, "dayEnd", { date: "2026-01-01" }, "owner");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.totals, { bills: 0, gross: 0, discount: 0, tax: 0, round_off: 0, net: 0, ac_charge: 0, packing_charge: 0 });
  assert.deepEqual([r.body.by_payment, r.body.by_type, r.body.voided.count], [[], [], 0]);
  assert.equal((await callAs(reports, "dayEnd", { date: "2026-02-29" }, "owner")).status, 422);
});

test("reports are for admin, manager and owner only, checked on the server", async () => {
  for (const role of ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing", "waiter"]) {
    const allowed = ["admin", "manager", "owner"].includes(role);
    for (const action of ["gstReport", "dayEnd"]) {
      const r = await callAs(reports, action, {}, role);
      assert.equal(r.status, allowed ? 200 : 403, `${role} -> ${action}`);
    }
  }
});
