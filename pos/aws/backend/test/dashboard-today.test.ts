/**
 * D4: the dashboard's "How they paid", "Busiest hours today" and "Top items
 * today" are today's (restaurant day, Asia/Kolkata), like "Sales today".
 * They used to be summed over the 30-day window, so yesterday showed up.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb } from "./_helpers";
import { dateKey } from "../src/lib/money";
import { RESTAURANT_TZ } from "../src/lib/config";
import { computeRolling, whenRefreshIdle } from "../src/lib/statsService";

beforeEach(async () => { await whenRefreshIdle(); await resetDb(); });

async function bill(no: string, day: string, method: string, hour: number, item: string) {
  await (await getPool()).query(
    `INSERT INTO bills (id, bill_no, bill_no_lower, type, source, customer_name, customer_phone, customer_name_lower,
       subtotal, discount, tax, grand_total, payment_method, status, created_at, date_key, hour, items)
     VALUES ($1,$2,lower($2),'FOOD','counter','-','-','-',100,0,0,100,$3,'confirmed',now(),$4,$5,$6)`,
    ["bill_" + no, no, method, day, hour, JSON.stringify([{ itemName: item, qty: 1, price: 100, lineTotal: 100 }])],
  );
}

test("D4 payment mix, busiest hours and top items count today's bills only", async () => {
  const today = dateKey(new Date(), RESTAURANT_TZ);
  const yesterday = dateKey(new Date(Date.now() - 86_400_000), RESTAURANT_TZ);
  await bill("FOOD-000001", yesterday, "UPI", 9, "Old Dosa");
  await bill("FOOD-000002", today, "Cash", 13, "Thali");
  const r = await computeRolling();
  assert.deepEqual(r.paymentMix.map((p) => p.method), ["Cash"]);
  assert.deepEqual(r.hourlyFlow.map((h) => h.hour), [13]);
  assert.deepEqual(r.topItems.map((i) => i.name), ["Thali"]);
  assert.equal(r.trend.reduce((n, d) => n + d.orders, 0), 2, "the 7-day trend still has both days");
});
