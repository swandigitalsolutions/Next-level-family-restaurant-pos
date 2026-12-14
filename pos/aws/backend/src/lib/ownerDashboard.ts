/**
 * #80: the owner's dashboard for one range of restaurant days. Built on the
 * reports' own sums (monthReport salesFor, the same NOT_VOIDED rule), so every
 * figure agrees with Day end and the month report to the paisa.
 */
import { cancelledFor, IS_SALE, NOT_VOIDED, ownerAccountFor, rupees, salesFor, type Pool } from "./monthReport";

export const RANGES = ["today", "7d", "30d", "month"] as const;
export type Range = (typeof RANGES)[number];

/** "2026-12-10" + n days → "YYYY-MM-DD". */
const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
const spanDays = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

/** The range's first day; every range ends on `day`. */
function fromFor(range: Range, day: string) {
  return range === "today" ? day : range === "7d" ? addDays(day, -6) : range === "30d" ? addDays(day, -29) : `${day.slice(0, 7)}-01`;
}

/** Net, bills, average bill, discounts and cancelled bills over from..to. */
async function kpis(pool: Pool, from: string, to: string) {
  const [{ totals: t }, v] = await Promise.all([salesFor(pool, from, to), cancelledFor(pool, from, to)]);
  const avg = t.bills ? Math.round((t.net * 100) / t.bills) / 100 : 0;
  return { net: t.net, bills: t.bills, avg, discount: t.discount, voids: v.bills, voided: v.value };
}

export async function ownerDashboard(pool: Pool, range: Range, day: string) {
  const from = fromFor(range, day);
  const len = spanDays(from, day);
  const live = `b.date_key BETWEEN $1 AND $2 AND ${IS_SALE}`;
  const made = `b.date_key BETWEEN $1 AND $2 AND ${NOT_VOIDED}`; // #76: items given on the owner's account were still made
  const [now, prev, weekAgo, sales, hours, items, slow, tables, trend, owner] = await Promise.all([
    kpis(pool, from, day),
    kpis(pool, addDays(from, -len), addDays(from, -1)),
    range === "today" ? kpis(pool, addDays(day, -7), addDays(day, -7)) : null,
    salesFor(pool, from, day),
    pool.query(`SELECT b.hour, sum(round(b.grand_total * 100))::bigint AS p FROM bills b WHERE ${live} GROUP BY b.hour ORDER BY b.hour`, [from, day]),
    pool.query(
      `SELECT i->>'itemName' AS name, sum((i->>'qty')::numeric) AS qty, sum(round((i->>'lineTotal')::numeric * 100))::bigint AS p
         FROM bills b, jsonb_array_elements(b.items) i WHERE ${made} GROUP BY 1 ORDER BY p DESC, name LIMIT 10`, [from, day]),
    // Slow movers: what is on the menu and barely sold (or not at all).
    pool.query(
      `SELECT DISTINCT c.name, coalesce(s.qty, 0) AS qty FROM catalog c
         LEFT JOIN (SELECT i->>'itemName' AS name, sum((i->>'qty')::numeric) AS qty
                      FROM bills b, jsonb_array_elements(b.items) i WHERE ${made} GROUP BY 1) s ON s.name = c.name
        WHERE c.status = 'active' ORDER BY qty, c.name LIMIT 10`, [from, day]),
    pool.query(
      // B14: bills without a table are grouped by where they were sold, so the panel adds up to net.
      `SELECT t.table_no, CASE WHEN t.table_no IS NOT NULL THEN NULL WHEN b.source = 'website' THEN 'website' WHEN b.type = 'CAFE' THEN 'cafe' ELSE 'counter' END AS source,
              count(*)::int AS bills, sum(round(b.grand_total * 100))::bigint AS p
         FROM bills b LEFT JOIN restaurant_tables t ON t.id = b.table_id WHERE ${live}
        GROUP BY 1, 2 ORDER BY t.table_no IS NULL DESC, p DESC, bills DESC LIMIT 13`, [from, day]),
    // The last 30 days whatever the range, a zero for a day with no sales.
    pool.query(
      `SELECT to_char(g.d, 'YYYY-MM-DD') AS date, coalesce(sum(round(b.grand_total * 100)), 0)::bigint AS p
         FROM generate_series($1::date, $2::date, interval '1 day') g(d)
         LEFT JOIN bills b ON b.date_key = to_char(g.d, 'YYYY-MM-DD') AND ${IS_SALE}
        GROUP BY g.d ORDER BY g.d`, [addDays(day, -29), day]),
    ownerAccountFor(pool, from, day),
  ]);
  return {
    range, from, to: day,
    kpis: { now, prev, week_ago: weekAgo },
    owner_account: owner,
    by_hour: hours.rows.map((h) => ({ hour: h.hour, net: rupees(h.p) })),
    by_type: sales.by_type,
    by_payment: sales.by_payment,
    top_items: items.rows.map((r) => ({ name: r.name, qty: Number(r.qty), amount: rupees(r.p) })),
    slow_items: slow.rows.map((r) => ({ name: r.name, qty: Number(r.qty) })),
    tables: tables.rows.map((t) => ({ table_no: t.table_no as string | null, source: t.source as string | null, bills: t.bills, net: rupees(t.p) })),
    trend: trend.rows.map((d) => ({ date: d.date, net: rupees(d.p) })),
  };
}
