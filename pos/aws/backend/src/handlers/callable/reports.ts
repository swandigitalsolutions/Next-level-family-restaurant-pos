/**
 * Reports — read-only, for admin, manager and owner (REPORT_ROLES).
 *
 *   gstReport  taxable value and tax per GST rate over a date range (≤ 92
 *              restaurant days): food and cafe as CGST + SGST, the bar's tax
 *              as one figure. Cancelled bills are left out.
 *   dayEnd     the Z report for one restaurant day: totals, by payment mode,
 *              by bill type, and the cancelled bills. Its net is the
 *              dashboard's "Sales today" (both sum non-voided grand totals).
 */
import { dispatch } from "../../lib/callable";
import { assertRole } from "../../lib/authz";
import { REPORT_ROLES } from "../../lib/config";
import { getPool } from "../../lib/db";
import { toPaise, taxAfterDiscount } from "../../lib/money";
import { dayRange, realDay, today } from "../../lib/days";

const MAX_REPORT_DAYS = 92;
const NOT_VOIDED = "NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id = b.id)";
const rupees = (p: unknown) => Number(p) / 100;

/** A bill's lines as taxed: what the bill stored per line (GST food/cafe and
 * bar bills since T-06), else re-derived from its lines and discount (a bill
 * with no GST, a website bill). */
function taxedLines(bill: { type?: string; discount: unknown; items: any[] }) {
  const items = bill.items || [];
  const lines = items.some((i) => i.taxableValue !== undefined)
    ? items.map((i) => ({ taxableValue: i.taxableValue ?? i.lineTotal, taxAmount: i.taxAmount ?? 0 }))
    : taxAfterDiscount(items, bill.discount, bill.type !== "ALCOHOL").perLine;
  return lines.map((l, k) => ({ rate: Number(items[k].taxRate) || 0, taxableP: toPaise(l.taxableValue), taxP: toPaise(l.taxAmount) }));
}

export const handler = dispatch({
  async gstReport(body, event) {
    assertRole(event as any, REPORT_ROLES);
    const { from, to } = dayRange(body, MAX_REPORT_DAYS);
    const bills = (await (await getPool()).query(
      `SELECT b.type, b.discount, b.items FROM bills b WHERE b.date_key BETWEEN $1 AND $2 AND ${NOT_VOIDED}`,
      [from, to],
    )).rows;
    const acc = new Map<string, { group: string; rate: number; taxableP: number; cgstP: number; taxP: number }>();
    for (const bill of bills) {
      const group = bill.type === "ALCOHOL" ? "ALCOHOL" : "FOOD_CAFE";
      // Per bill and rate first, so CGST takes each bill's odd paisa as its receipt does.
      const perRate = new Map<number, { taxableP: number; taxP: number }>();
      for (const l of taxedLines(bill)) {
        const r = perRate.get(l.rate) ?? { taxableP: 0, taxP: 0 };
        perRate.set(l.rate, { taxableP: r.taxableP + l.taxableP, taxP: r.taxP + l.taxP });
      }
      for (const [rate, v] of perRate) {
        const key = `${group}|${rate}`;
        const a = acc.get(key) ?? { group, rate, taxableP: 0, cgstP: 0, taxP: 0 };
        acc.set(key, { ...a, taxableP: a.taxableP + v.taxableP, cgstP: a.cgstP + Math.ceil(v.taxP / 2), taxP: a.taxP + v.taxP });
      }
    }
    const rows = [...acc.values()]
      .sort((a, b) => b.group.localeCompare(a.group) || a.rate - b.rate)
      .map((a) => {
        const gst = a.group === "FOOD_CAFE";
        return { group: a.group, rate: a.rate, taxable: rupees(a.taxableP), cgst: gst ? rupees(a.cgstP) : null, sgst: gst ? rupees(a.taxP - a.cgstP) : null, tax: rupees(a.taxP) };
      });
    const total = (k: "taxable" | "cgst" | "sgst" | "tax") => rupees(rows.reduce((s, r) => s + toPaise(r[k]), 0));
    return { from, to, bills: bills.length, rows, totals: { taxable: total("taxable"), cgst: total("cgst"), sgst: total("sgst"), tax: total("tax") } };
  },

  async dayEnd(body, event) {
    assertRole(event as any, REPORT_ROLES);
    const date = realDay(body?.date, "date") ?? today();
    const pool = await getPool();
    const [sums, voids] = await Promise.all([
      pool.query(
        `SELECT b.type, b.payment_method, GROUPING(b.type, b.payment_method) AS g, count(*)::int AS bills,
                sum(round(b.subtotal * 100))::bigint AS gross, sum(round(b.discount * 100))::bigint AS discount,
                sum(round(b.tax * 100))::bigint AS tax, sum(round(b.round_off * 100))::bigint AS round_off,
                sum(round(b.grand_total * 100))::bigint AS net
           FROM bills b WHERE b.date_key = $1 AND ${NOT_VOIDED}
          GROUP BY GROUPING SETS ((), (b.type), (b.payment_method))`,
        [date],
      ),
      pool.query(
        `SELECT v.bill_no, b.type, v.grand_total, v.reason, v.voided_by_username, v.voided_at
           FROM bill_voids v JOIN bills b ON b.id = v.bill_id WHERE b.date_key = $1 ORDER BY v.bill_no`,
        [date],
      ),
    ]);
    // GROUPING bits: 3 = the whole day, 1 = by type, 2 = by payment mode.
    const total = sums.rows.find((r) => r.g === 3);
    const split = (g: number, key: string) => sums.rows.filter((r) => r.g === g)
      .map((r) => ({ key: r[key] as string, bills: r.bills, net: rupees(r.net) }))
      .sort((a, b) => a.key.localeCompare(b.key));
    return {
      date,
      totals: {
        bills: total?.bills ?? 0, gross: rupees(total?.gross ?? 0), discount: rupees(total?.discount ?? 0),
        tax: rupees(total?.tax ?? 0), round_off: rupees(total?.round_off ?? 0), net: rupees(total?.net ?? 0),
      },
      by_payment: split(2, "payment_method"),
      by_type: split(1, "type"),
      voided: {
        count: voids.rowCount,
        amount: rupees(voids.rows.reduce((s, v) => s + toPaise(v.grand_total), 0)),
        bills: voids.rows.map((v) => ({ bill_no: v.bill_no, type: v.type, grand_total: Number(v.grand_total), reason: v.reason, voided_by: v.voided_by_username ?? null, voided_at: new Date(v.voided_at).toISOString() })),
      },
    };
  },
});
