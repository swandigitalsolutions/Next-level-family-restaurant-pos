/**
 * Reports — read-only, for admin, manager and owner (REPORT_ROLES).
 *
 *   gstReport  taxable value and tax per GST rate over a date range (≤ 92
 *              restaurant days): food and cafe as CGST + SGST, the bar's tax
 *              as one figure. Cancelled bills are left out.
 *   dayEnd     the Z report for one restaurant day: totals, by payment mode,
 *              by bill type, and the cancelled bills. Its net is the
 *              dashboard's "Sales today" (both sum non-voided grand totals).
 *
 * The owner only (#70):
 *   monthReport      one month on the same sums, day by day, top 20 items, every bill
 *   monthReportPdf   that month as a PDF (a closed month's is saved once)
 *   monthlyArchives  the saved months, and the database size against
 *                    REPORTS_DB_LIMIT_MB (warns at 80%; nothing is deleted)
 *
 * #80 ownerDashboard: today for REPORT_ROLES; 7d, 30d and month for the owner only.
 */
import { dispatch } from "../../lib/callable";
import { assertRole, HttpError } from "../../lib/authz";
import { REPORT_ROLES } from "../../lib/config";
import { getPool } from "../../lib/db";
import { toPaise } from "../../lib/money";
import { dayRange, realDay, today } from "../../lib/days";
import { gstFor, monthDays, monthPdfFor, monthReport, openMonth, ownerAccountBills, ownerAccountFor, rupees, salesFor } from "../../lib/monthReport";
import { ownerDashboard, RANGES, type Range } from "../../lib/ownerDashboard";

const MAX_REPORT_DAYS = 92;

function realMonth(raw: unknown): string {
  const s = String(raw ?? "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) throw new HttpError(422, "invalid-argument", "month must be YYYY-MM");
  return s;
}

export const handler = dispatch({
  async gstReport(body, event) {
    assertRole(event as any, REPORT_ROLES);
    const { from, to } = dayRange(body, MAX_REPORT_DAYS);
    return { from, to, ...(await gstFor(await getPool(), from, to)) };
  },

  async dayEnd(body, event) {
    assertRole(event as any, REPORT_ROLES);
    const date = realDay(body?.date, "date") ?? today();
    const pool = await getPool();
    const [sales, voids] = await Promise.all([
      salesFor(pool, date, date),
      pool.query(
        `SELECT v.bill_no, b.type, v.grand_total, v.reason, v.voided_by_username, v.voided_at
           FROM bill_voids v JOIN bills b ON b.id = v.bill_id WHERE b.date_key = $1 ORDER BY v.bill_no`,
        [date],
      ),
    ]);
    return {
      date,
      ...sales,
      voided: {
        count: voids.rowCount,
        amount: rupees(voids.rows.reduce((s, v) => s + toPaise(v.grand_total), 0)),
        bills: voids.rows.map((v) => ({ bill_no: v.bill_no, type: v.type, grand_total: Number(v.grand_total), reason: v.reason, voided_by: v.voided_by_username ?? null, voided_at: new Date(v.voided_at).toISOString() })),
      },
    };
  },

  /** #76: the Owner's account bills of one month (default this one). The owner reading it marks them seen. */
  async ownerAccount(body, event) {
    const caller = assertRole(event as any, REPORT_ROLES);
    const month = body?.month ? realMonth(body.month) : openMonth();
    const pool = await getPool();
    const { from, to } = monthDays(month);
    const [list, total] = await Promise.all([ownerAccountBills(pool, from, to), ownerAccountFor(pool, from, to)]);
    // I1: seen up to the newest bill shown, never past it: one settling right now stays unread.
    if (caller.role === "owner" && list.newest) await pool.query("UPDATE users SET owner_account_seen_at = GREATEST(owner_account_seen_at, $2::timestamptz) WHERE uid = $1", [caller.uid, list.newest]);
    return { month, bills: list.bills, total }; // I2: counted in SQL, not from the capped list
  },

  /** #76: the owner's badge — Owner's account bills settled since they last looked. */
  async ownerAccountUnread(_body, event) {
    const caller = assertRole(event as any, ["owner"]);
    const { rows } = await (await getPool()).query(
      `SELECT count(*)::int AS n FROM bills b WHERE b.payment_method = 'OWNER'
          AND b.created_at > coalesce((SELECT owner_account_seen_at FROM users WHERE uid = $1), '-infinity')
          AND NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id = b.id)`, [caller.uid]);
    return { unread: rows[0].n };
  },

  async ownerDashboard(body, event) {
    const { role } = assertRole(event as any, REPORT_ROLES);
    const range = String(body?.range ?? "today") as Range;
    if (!RANGES.includes(range)) throw new HttpError(422, "invalid-argument", `range must be one of ${RANGES.join(", ")}`);
    if (range !== "today") assertRole(event as any, ["owner"]);
    const r = await ownerDashboard(await getPool(), range, today());
    if (role === "owner") return r;
    // Admin and manager see today only: drop the 30-day trend and the item analysis.
    return { ...r, trend: undefined, top_items: undefined, slow_items: undefined }; // JSON drops them
  },

  async monthReport(body, event) {
    assertRole(event as any, ["owner"]);
    return monthReport(await getPool(), realMonth(body?.month));
  },

  async monthReportPdf(body, event) {
    assertRole(event as any, ["owner"]);
    const month = realMonth(body?.month);
    const pdf = await monthPdfFor(await getPool(), month);
    return { filename: `report-${month}.pdf`, pdf_base64: pdf.toString("base64") };
  },

  async monthlyArchives(_body, event) {
    assertRole(event as any, ["owner"]);
    const pool = await getPool();
    const [list, size] = await Promise.all([
      pool.query("SELECT month, created_at FROM monthly_reports ORDER BY month DESC"),
      pool.query("SELECT pg_database_size(current_database()) AS bytes"),
    ]);
    const used_mb = Math.round(Number(size.rows[0].bytes) / 1_048_576);
    const limit_mb = Number(process.env.REPORTS_DB_LIMIT_MB) || null;
    return {
      months: list.rows.map((m) => ({ month: m.month, created_at: new Date(m.created_at).toISOString() })),
      storage: { used_mb, limit_mb, warn: limit_mb !== null && used_mb >= limit_mb * 0.8 },
    };
  },
});
