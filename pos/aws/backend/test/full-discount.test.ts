import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";

/* #36/#50: a till may discount at most MAX_TILL_DISCOUNT_PCT (default 20%)
   of the bill before tax; more needs a manager or admin. Checked to the paisa,
   so subtotal - ₹0.01 or 99.99% cannot slip past it. Dosa ₹200: cap ₹40. */
async function call(module: string, action: string, role: string, body: unknown) {
  const uid = await seedUser(await getPool(), role, `${role}-${Math.random().toString(36).slice(2, 8)}`);
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role, uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}
let dosa: string;
beforeEach(async () => {
  await resetDb();
  const pool = await getPool();
  dosa = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Dosa", price: 200 });
});
const bill = (role: string, discount: number) =>
  call("billing", "createBill", role, { type: "FOOD", items: [{ item_id: dosa, qty: 1 }], discount, gst_percent: 5, payment_method: "Cash" });

const TILL = ["billing"];
const BOSS = ["manager", "admin"];

test("createBill: the till's cap is 20% of the pre-tax bill, to the paisa; a manager or admin may go further", async () => {
  for (const role of TILL) {
    assert.equal((await bill(role, 40)).status, 200, `${role} at the cap`);
    const r = await bill(role, 40.01);
    assert.equal(r.status, 403, `${role} at cap + 0.01`);
    assert.match(r.body.error.message, /over 20% need a manager/i);
    assert.equal((await bill(role, 199.99)).status, 403, `${role} 99.99%`);
  }
  for (const role of BOSS) {
    assert.equal((await bill(role, 40.01)).status, 200, role);
    assert.equal((await bill(role, 200)).status, 200, role);
  }
});

test("createBill: the cafe till has the same cap", async () => {
  const pool = await getPool();
  const tea = await seedItem(pool, { kind: "cafe", categoryId: await seedCategory(pool, "cafe", "Tea"), name: "Tea", price: 200 });
  const cafe = (discount: number) => call("billing", "createBill", "cafe_billing", { type: "CAFE", items: [{ item_id: tea, qty: 1 }], discount, gst_percent: 5, payment_method: "Cash" });
  assert.equal((await cafe(40)).status, 200);
  assert.equal((await cafe(40.01)).status, 403);
});

test("settleTable: the same cap", async () => {
  const pool = await getPool();
  const settleAs = async (role: string, discount: number) => {
    const tbl = await seedTable(pool, `T${Math.random().toString(36).slice(2, 7)}`);
    const s = (await call("billing", "openTable", "billing", { table_id: tbl })).body.session;
    assert.equal((await call("queries", "saveTableSession", "billing", { id: s.id, version: 0, items: [{ item_kind: "food", item_id: dosa, qty: 1 }] })).status, 200);
    return call("billing", "settleTable", role, { session_id: s.id, discount, gst_percent: 5, payment_method: "Cash" });
  };
  for (const role of TILL) {
    assert.equal((await settleAs(role, 40)).status, 200, `${role} at the cap`);
    assert.equal((await settleAs(role, 40.01)).status, 403, `${role} at cap + 0.01`);
  }
  for (const role of BOSS) {
    const ok = await settleAs(role, 200);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.grand_total, 0);
  }
});
