// Dashboard reconciliation + timing on the isolated load database.
// From pos/aws/backend:
//   DATABASE_URL=postgres://postgres@127.0.0.1:55432/posdb_load NODE_PATH=node_modules \
//   npx ts-node -P tsconfig.json --transpile-only ../../../docs/audit/load-test/verify-dashboard.ts
// Compares lib/statsService.computeRolling (cached closed days + live days)
// with the ORIGINAL 30-day queries run directly against the bills.
import { getPool } from "../../../pos/aws/backend/src/lib/db";
import { computeRolling, clearDayCache } from "../../../pos/aws/backend/src/lib/statsService";
import { dateKey, round2 } from "../../../pos/aws/backend/src/lib/money";

const NOT_VOIDED = "NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id = bills.id)";
const dayKeyOffset = (o: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - o); return dateKey(d, "Asia/Kolkata"); };

async function reference() {
  const pool = await getPool();
  const since = dayKeyOffset(29), today = dateKey(new Date(), "Asia/Kolkata");
  const q = (s: string, p: unknown[]) => pool.query(s, p).then((r) => r.rows);
  const [t, mix, hours, items, daily] = await Promise.all([
    q(`SELECT type, count(*)::int n, coalesce(sum(grand_total),0) total FROM bills WHERE date_key=$1 AND ${NOT_VOIDED} GROUP BY type`, [today]),
    q(`SELECT payment_method, count(*)::int n, coalesce(sum(grand_total),0) total FROM bills WHERE date_key>=$1 AND ${NOT_VOIDED} GROUP BY 1`, [since]),
    q(`SELECT hour, count(*)::int n, coalesce(sum(grand_total),0) total FROM bills WHERE date_key>=$1 AND ${NOT_VOIDED} GROUP BY 1`, [since]),
    q(`SELECT item->>'itemName' name, sum((item->>'qty')::numeric) qty, sum((item->>'lineTotal')::numeric) total FROM bills, jsonb_array_elements(items) item WHERE date_key>=$1 AND ${NOT_VOIDED} GROUP BY 1`, [since]),
    q(`SELECT date_key, count(*)::int n, coalesce(sum(grand_total),0) total FROM bills WHERE date_key>=$1 AND ${NOT_VOIDED} GROUP BY 1`, [since]),
  ]);
  const totalSales = round2(t.reduce((a: number, r: any) => a + Number(r.total), 0));
  const totalBills = t.reduce((a: number, r: any) => a + r.n, 0);
  return {
    totalSales, totalBills,
    mix: Object.fromEntries(mix.map((r: any) => [r.payment_method, [r.n, round2(Number(r.total))]])),
    hours: Object.fromEntries(hours.map((r: any) => [String(r.hour), [r.n, round2(Number(r.total))]])),
    items: Object.fromEntries(items.map((r: any) => [r.name, [Number(r.qty), round2(Number(r.total))]])),
    daily: Object.fromEntries(daily.map((r: any) => [r.date_key, [r.n, round2(Number(r.total))]])),
  };
}

function compare(label: string, got: any, ref: any): number {
  let bad = 0;
  const check = (what: string, a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) { bad++; if (bad <= 5) console.log(`  DIFF ${what}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`); } };
  check("today.totalSales", got.today.totalSales, ref.totalSales);
  check("today.totalBills", got.today.totalBills, ref.totalBills);
  for (const p of got.paymentMix) check(`payment ${p.method}`, [p.orders, p.total], ref.mix[p.method]);
  check("payment methods", got.paymentMix.length, Object.keys(ref.mix).length);
  for (const h of got.hourlyFlow) check(`hour ${h.hour}`, [h.orders, h.total], ref.hours[String(h.hour)]);
  check("hours", got.hourlyFlow.length, Object.keys(ref.hours).length);
  for (const it of got.topItems) check(`item ${it.name}`, [it.qty, it.total], ref.items[it.name]);
  const refTop = Object.entries(ref.items as Record<string, [number, number]>).sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1] || a[0].localeCompare(b[0])).slice(0, 6).map((e) => e[0]);
  check("top items order", got.topItems.map((i: any) => i.name), refTop);
  for (const d of got.trend) check(`trend ${d.day}`, [d.orders, d.total], ref.daily[d.day] ?? [0, 0]);
  console.log(`${bad ? "DIFF " : "MATCH"} ${label}${bad ? ` (${bad} differences)` : ""}`);
  return bad;
}

(async () => {
  const pool = await getPool();
  let fails = 0;
  await clearDayCache();
  let t = performance.now(); let got = await computeRolling(); const cold = performance.now() - t;
  fails += compare(`cold (cache empty): ${Math.round(cold)} ms`, got, await reference());
  const warm: number[] = [];
  for (let i = 0; i < 5; i++) { t = performance.now(); got = await computeRolling(); warm.push(performance.now() - t); }
  warm.sort((a, b) => a - b);
  fails += compare(`warm (closed days cached): median ${Math.round(warm[2])} ms, max ${Math.round(warm[4])} ms`, got, await reference());
  console.log("cached days:", (await pool.query("SELECT count(*)::int n FROM stats_day_cache")).rows[0].n);

  // A cancellation on a CLOSED day that bypasses voidBill's cache delete:
  // the void-count backstop must still catch it.
  const day = dayKeyOffset(10);
  const bill = (await pool.query(`SELECT id, bill_no, grand_total, date_key FROM bills WHERE date_key=$1 AND ${NOT_VOIDED} LIMIT 1`, [day])).rows[0];
  const uid = (await pool.query("SELECT uid FROM users WHERE role='manager' LIMIT 1")).rows[0].uid;
  try {
    await pool.query("INSERT INTO bill_voids (bill_id, bill_no, grand_total, date_key, reason, voided_by_uid, voided_by_username, voided_at) VALUES ($1,$2,$3,$4,'verify-dashboard backstop',$5,'manager',now())", [bill.id, bill.bill_no, bill.grand_total, bill.date_key, uid]);
    got = await computeRolling();
    fails += compare(`after a cancellation on ${day} that skipped invalidation (₹${bill.grand_total})`, got, await reference());
  } finally {
    await pool.query("DELETE FROM bill_voids WHERE bill_id=$1 AND reason='verify-dashboard backstop'", [bill.id]).catch(() => {});
  }
  console.log(fails ? `FAILURES: ${fails}` : "ALL MATCH");
  await pool.end();
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
