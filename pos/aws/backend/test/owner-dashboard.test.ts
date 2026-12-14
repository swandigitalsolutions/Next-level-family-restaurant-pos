/**
 * #80: the owner's dashboard. Every figure is the reports' own sum (dayEnd),
 * compared with the period before and, for one day, the same weekday last week.
 * Multi-day ranges are the owner's only; admin and manager see today.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent } from "./_helpers";
import { ownerDashboard } from "../src/lib/ownerDashboard";
import { handler as reports } from "../src/handlers/callable/reports";

beforeEach(resetDb);

const DAY = "2026-12-10";
let n = 0;
async function bill(o: { day: string; type?: string; total: number; discount?: number; method?: string; hour?: number; item: string; qty?: number; table?: string | null }) {
  const id = `bill_${++n}`;
  await (await getPool()).query(
    `INSERT INTO bills (id, bill_no, bill_no_lower, type, source, customer_name, customer_phone, customer_name_lower,
       subtotal, discount, tax, grand_total, payment_method, status, created_at, date_key, hour, items, table_id)
     VALUES ($1,$2,lower($2),$3,'counter','-','-','-',$4,$5,0,$6,$7,'confirmed',now(),$8,$9,$10,$11)`,
    [id, `B-${n}`, o.type ?? "FOOD", o.total + (o.discount ?? 0), o.discount ?? 0, o.total, o.method ?? "Cash", o.day, o.hour ?? 13,
      JSON.stringify([{ itemName: o.item, qty: o.qty ?? 1, price: o.total, lineTotal: o.total }]), o.table ?? null],
  );
  return id;
}
async function call(role: string, body: unknown) {
  const res: any = await reports(fakeEvent({ role, action: "ownerDashboard", body, uid: await seedUser(await getPool(), role) }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

test("today's KPIs, compared, and every chart from the same sums as the reports", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  for (const name of ["Thali", "Biryani", "Lassi", "Lassi"]) await seedItem(pool, { kind: "food", categoryId: cat, name, price: 100 }); // two Lassis: one name
  const t4 = await seedTable(pool, "4");
  await bill({ day: DAY, total: 100, hour: 13, item: "Thali", table: t4 });
  await bill({ day: DAY, total: 250, discount: 10, method: "UPI", hour: 20, item: "Biryani", qty: 2 });
  await bill({ day: DAY, type: "CAFE", total: 50, method: "Card", hour: 9, item: "Coffee" });
  const gone = await bill({ day: DAY, total: 70, item: "Thali" });
  await pool.query(`INSERT INTO bill_voids (bill_id, bill_no, grand_total, date_key, reason, voided_by_uid, voided_by_username) VALUES ($1,'B-4',70,$2,'wrong table','u_m','mgr')`, [gone, DAY]);
  await bill({ day: "2026-12-09", total: 80, item: "Thali" });
  await bill({ day: "2026-12-03", total: 60, item: "Thali" });

  const r = await ownerDashboard(pool, "today", DAY);
  assert.deepEqual([r.from, r.to], [DAY, DAY]);
  assert.deepEqual(r.kpis.now, { net: 400, bills: 3, avg: 133.33, discount: 10, voids: 1, voided: 70 });
  assert.equal(r.kpis.prev.net, 80);
  assert.equal(r.kpis.week_ago?.net, 60);
  assert.deepEqual(r.by_hour, [{ hour: 9, net: 50 }, { hour: 13, net: 100 }, { hour: 20, net: 250 }]);
  assert.deepEqual(r.by_type.map((t) => [t.key, t.net]), [["CAFE", 50], ["FOOD", 350]]);
  assert.deepEqual(r.by_payment.map((p) => [p.key, p.net]), [["Card", 50], ["Cash", 100], ["UPI", 250]]);
  assert.deepEqual(r.top_items.map((i) => i.name), ["Biryani", "Thali", "Coffee"]);
  assert.deepEqual(r.slow_items[0], { name: "Lassi", qty: 0 });
  assert.equal(r.slow_items.filter((i) => i.name === "Lassi").length, 1);
  // B14: the counter (and cafe, website) sit beside the tables, so the panel adds up to net sales.
  assert.deepEqual(r.tables, [{ table_no: null, source: "counter", bills: 1, net: 250 }, { table_no: null, source: "cafe", bills: 1, net: 50 }, { table_no: "4", source: null, bills: 1, net: 100 }]);
  assert.equal(r.tables.reduce((s, t) => s + t.net, 0), r.kpis.now.net);
  assert.equal(r.trend.length, 30);
  assert.deepEqual(r.trend.at(-1), { date: DAY, net: 400 });
  assert.deepEqual(r.trend.at(-2), { date: "2026-12-09", net: 80 });
});

test("ranges: 7 days back from today, compared with the 7 before", async () => {
  await bill({ day: "2026-12-04", total: 30, item: "Thali" });
  await bill({ day: "2026-12-03", total: 20, item: "Thali" });
  const r = await ownerDashboard(await getPool(), "7d", DAY);
  assert.deepEqual([r.from, r.to], ["2026-12-04", DAY]);
  assert.equal(r.kpis.now.net, 30);
  assert.equal(r.kpis.prev.net, 20);
  assert.equal(r.kpis.week_ago, null);
  assert.deepEqual([(await ownerDashboard(await getPool(), "month", DAY)).from], ["2026-12-01"]);
});

test("multi-day ranges are the owner's; admin and manager see today; billing sees none", async () => {
  const own = await call("owner", { range: "30d" });
  assert.equal(own.status, 200);
  assert.equal(own.body.trend.length, 30);
  for (const role of ["admin", "manager"]) {
    const r = await call(role, { range: "today" });
    assert.equal(r.status, 200);
    // Today only: no 30-day trend, no item lists, nothing past today leaks.
    assert.deepEqual([r.body.trend, r.body.top_items, r.body.slow_items], [undefined, undefined, undefined]);
    assert.ok(r.body.kpis && r.body.by_hour && r.body.by_payment);
    assert.equal((await call(role, { range: "7d" })).status, 403);
  }
  assert.equal((await call("billing", { range: "today" })).status, 403);
  assert.equal((await call("owner", { range: "year" })).status, 422);
  assert.equal((await call("billing", { range: "year" })).status, 403); // no report role: refused before any validation
});
