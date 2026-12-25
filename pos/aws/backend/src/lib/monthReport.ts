/**
 * #70: the owner's month report, built on the same sums as the day-end and
 * GST reports (so every figure agrees to the paisa), its PDF, and the closed
 * months saved once as PDFs in monthly_reports. Saved PDFs are never deleted.
 */
import PDFDocument from "pdfkit";
import { DAY_CLOSE_HOUR, RESTAURANT_NAME, RESTAURANT_TZ } from "./config";
import { withTransaction } from "./db";
import { dateKey, toPaise, taxAfterDiscount } from "./money";

export type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

export const NOT_VOIDED = "NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id = b.id)";
/** #76: a sale — not cancelled and not on the owner's account. Items made still count (NOT_VOIDED). */
export const IS_SALE = `${NOT_VOIDED} AND b.payment_method <> 'OWNER'`;

/** B17: bills cancelled over from..to - how many and their value. The dashboard uses the same sums. */
export async function cancelledFor(pool: Pool, from: string, to: string) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n, coalesce(sum(round(v.grand_total * 100)), 0)::bigint AS p
       FROM bill_voids v JOIN bills b ON b.id = v.bill_id WHERE b.date_key BETWEEN $1 AND $2`, [from, to]);
  return { bills: rows[0].n as number, value: rupees(rows[0].p) };
}

/** #76: Owner's account bills over from..to: how many and the value given (their items at full price). */
export async function ownerAccountFor(pool: Pool, from: string, to: string) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n, coalesce(sum(round(b.subtotal * 100)), 0)::bigint AS p
       FROM bills b WHERE b.date_key BETWEEN $1 AND $2 AND b.payment_method = 'OWNER' AND ${NOT_VOIDED}`, [from, to]);
  return { bills: rows[0].n as number, value: rupees(rows[0].p) };
}

/** #76: the Owner's account bills themselves, newest first: who settled each (their name), and
 *  a cancelled one stays listed with the reason and who cancelled it (L1). `newest` is the latest
 *  listed bill's exact time, for the owner's "seen" mark (I1). */
export async function ownerAccountBills(pool: Pool, from: string, to: string) {
  const { rows } = await pool.query(
    `SELECT b.id, b.bill_no, b.date_key, b.created_at, b.created_at::text AS at, b.items, b.note, round(b.subtotal * 100)::bigint AS p,
            coalesce(nullif(u.full_name, ''), u.username, '-') AS settled_by,
            v.reason, v.voided_at, coalesce(nullif(vu.full_name, ''), v.voided_by_username) AS voided_by
       FROM bills b LEFT JOIN users u ON u.uid = b.created_by_uid
       LEFT JOIN bill_voids v ON v.bill_id = b.id LEFT JOIN users vu ON vu.uid = v.voided_by_uid
      WHERE b.date_key BETWEEN $1 AND $2 AND b.payment_method = 'OWNER'
      ORDER BY b.created_at DESC LIMIT 1000`, [from, to]);
  return {
    newest: (rows[0]?.at as string | undefined) ?? null,
    bills: rows.map((r) => ({
      id: r.id as string, bill_no: r.bill_no as string, date: r.date_key as string, created_at: new Date(r.created_at).toISOString(),
      items: (r.items ?? []).map((i: any) => ({ itemName: i.itemName, qty: Number(i.qty), lineTotal: Number(i.lineTotal) })),
      value: rupees(r.p), settled_by: r.settled_by as string, note: (r.note as string | null) ?? null,
      cancelled: r.voided_at ? { reason: r.reason as string, by: (r.voided_by as string | null) ?? "-", at: new Date(r.voided_at).toISOString() } : null,
    })),
  };
}

export const rupees = (p: unknown) => Number(p) / 100;

/** A bill's lines as taxed: what the bill stored per line (GST food/cafe and
 * bar bills since T-06), else re-derived from its lines and discount (a bill
 * with no GST, a website bill). */
function taxedLines(bill: { type?: string; discount: unknown; items: any[]; ac_charge?: unknown; packing_charge?: unknown; charges_tax?: unknown }) {
  const items = bill.items || [];
  const lines = items.some((i) => i.taxableValue !== undefined)
    ? items.map((i) => ({ taxableValue: i.taxableValue ?? i.lineTotal, taxAmount: i.taxAmount ?? 0 }))
    : taxAfterDiscount(items, bill.discount, bill.type !== "ALCOHOL").perLine;
  const out = lines.map((l, k) => ({ rate: Number(items[k].taxRate) || 0, taxableP: toPaise(l.taxableValue), taxP: toPaise(l.taxAmount) }));
  // Migration 023: AC Hall and Packing charges are taxable at the bill's food rate.
  const chargesP = toPaise(bill.ac_charge) + toPaise(bill.packing_charge);
  if (chargesP > 0) out.push({ rate: Number(items[0]?.taxRate) || 0, taxableP: chargesP, taxP: toPaise(bill.charges_tax) });
  return out;
}

/** GST per group and rate over date_key from..to: food and cafe as CGST +
 * SGST (CGST takes each bill's odd paisa, as its receipt does), the bar as one
 * tax figure. Cancelled bills are left out. */
export async function gstFor(pool: Pool, from: string, to: string) {
  const bills = (await pool.query(`SELECT b.type, b.discount, b.items, b.ac_charge, b.packing_charge, b.charges_tax FROM bills b WHERE b.date_key BETWEEN $1 AND $2 AND ${IS_SALE}`, [from, to])).rows;
  const acc = new Map<string, { group: string; rate: number; taxableP: number; cgstP: number; taxP: number }>();
  for (const bill of bills) {
    const group = bill.type === "ALCOHOL" ? "ALCOHOL" : "FOOD_CAFE";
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
  return { bills: bills.length, rows, totals: { taxable: total("taxable"), cgst: total("cgst"), sgst: total("sgst"), tax: total("tax") } };
}

/** Sales totals over date_key from..to, overall, by bill type and by payment mode. */
export async function salesFor(pool: Pool, from: string, to: string) {
  const { rows } = await pool.query(
    `SELECT b.type, b.payment_method, GROUPING(b.type, b.payment_method) AS g, count(*)::int AS bills,
            sum(round(b.subtotal * 100))::bigint AS gross, sum(round(b.discount * 100))::bigint AS discount,
            sum(round(b.tax * 100))::bigint AS tax, sum(round(b.round_off * 100))::bigint AS round_off,
            sum(round(b.ac_charge * 100))::bigint AS ac_charge, sum(round(b.packing_charge * 100))::bigint AS packing_charge,
            sum(round(b.grand_total * 100))::bigint AS net
       FROM bills b WHERE b.date_key BETWEEN $1 AND $2 AND ${IS_SALE}
      GROUP BY GROUPING SETS ((), (b.type), (b.payment_method))`,
    [from, to],
  );
  // GROUPING bits: 3 = the whole range, 1 = by type, 2 = by payment mode.
  const t = rows.find((r) => r.g === 3);
  const split = (g: number, key: string) => rows.filter((r) => r.g === g)
    .map((r) => ({ key: r[key] as string, bills: r.bills, net: rupees(r.net) }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return {
    totals: {
      bills: t?.bills ?? 0, gross: rupees(t?.gross ?? 0), discount: rupees(t?.discount ?? 0),
      tax: rupees(t?.tax ?? 0), round_off: rupees(t?.round_off ?? 0), net: rupees(t?.net ?? 0),
      ac_charge: rupees(t?.ac_charge ?? 0), packing_charge: rupees(t?.packing_charge ?? 0),
    },
    by_payment: split(2, "payment_method"),
    by_type: split(1, "type"),
  };
}

/** "YYYY-MM" → its first and last day. */
export function monthDays(month: string) {
  const [y, m] = month.split("-").map(Number);
  return { from: `${month}-01`, to: `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}` };
}

/** The restaurant's month now: the 1st only starts at DAY_CLOSE_HOUR. */
export const openMonth = (now = new Date()) => dateKey(new Date(now.getTime() - DAY_CLOSE_HOUR * 3_600_000), RESTAURANT_TZ).slice(0, 7);

/** #70-b: the "All bills" list stops here, so one huge month cannot exhaust memory. */
export const BILLS_CAP = 10_000;

export async function monthReport(pool: Pool, month: string, cap = BILLS_CAP) {
  const { from, to } = monthDays(month);
  const range = `b.date_key BETWEEN $1 AND $2 AND ${IS_SALE}`;
  const [sales, gst, days, items, bills, owner, cancelled] = await Promise.all([
    salesFor(pool, from, to),
    gstFor(pool, from, to),
    pool.query(
      `SELECT b.date_key, count(*)::int AS bills, sum(round(b.grand_total * 100))::bigint AS net, sum(round(b.tax * 100))::bigint AS tax
         FROM bills b WHERE ${range} GROUP BY b.date_key ORDER BY b.date_key`, [from, to]),
    pool.query(
      `SELECT i->>'itemName' AS name, sum((i->>'qty')::numeric) AS qty, sum(round((i->>'lineTotal')::numeric * 100))::bigint AS amount
         FROM bills b, jsonb_array_elements(b.items) i WHERE b.date_key BETWEEN $1 AND $2 AND ${NOT_VOIDED}
        GROUP BY 1 ORDER BY amount DESC, name LIMIT 20`, [from, to]), // items made, Owner's account included
    pool.query(
      `SELECT b.bill_no, b.created_at, b.grand_total, b.payment_method, b.source, t.table_no
         FROM bills b LEFT JOIN restaurant_tables t ON t.id = b.table_id WHERE ${range} ORDER BY b.created_at LIMIT ${cap + 1}`, [from, to]),
    ownerAccountFor(pool, from, to),
    cancelledFor(pool, from, to),
  ]);
  const ownerBills = (await ownerAccountBills(pool, from, to)).bills;
  return {
    month,
    totals: { ...sales.totals, cgst: gst.totals.cgst, sgst: gst.totals.sgst },
    by_payment: sales.by_payment,
    gst: gst.rows,
    by_day: days.rows.map((d) => ({ date: d.date_key, bills: d.bills, net: rupees(d.net), tax: rupees(d.tax) })),
    top_items: items.rows.map((r) => ({ name: r.name, qty: Number(r.qty), amount: rupees(r.amount) })),
    owner_account: owner,
    cancelled,
    owner_bills: ownerBills,
    bills_capped: bills.rows.length > cap,
    bills: bills.rows.slice(0, cap).map((b) => ({
      bill_no: b.bill_no, created_at: new Date(b.created_at).toISOString(), grand_total: Number(b.grand_total),
      payment_method: b.payment_method ?? null, source: b.source, table_no: b.table_no ?? null,
    })),
  };
}

const rs = (n: number) => `Rs ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** A "N bills, Rs X" line of the month PDF (#76 owner's account, B17 cancelled). */
export const billsTotal = (o: { bills: number; value: number }) => `${o.bills} bill${o.bills === 1 ? "" : "s"}, ${rs(o.value)}`;

/** The month report as an A4 PDF (the built-in Helvetica has no ₹, so "Rs"). */
export function monthPdf(r: Awaited<ReturnType<typeof monthReport>>, now = new Date()): Promise<Buffer> {
  const stamp = `Generated ${now.toLocaleString("en-IN", { timeZone: RESTAURANT_TZ, dateStyle: "medium", timeStyle: "short" })}`;
  const doc = new PDFDocument({ size: "A4", margin: 40, info: { Title: `${RESTAURANT_NAME} - ${r.month}`, Subject: stamp } });
  const parts: Buffer[] = [];
  doc.on("data", (b: Buffer) => parts.push(b));
  const done = new Promise<Buffer>((ok, fail) => { doc.on("end", () => ok(Buffer.concat(parts))); doc.on("error", fail); });
  const W = doc.page.width - 80;
  const table = (title: string, head: string[], rows: string[][]) => {
    doc.moveDown().font("Helvetica-Bold").fontSize(12).text(title, 40).fontSize(9);
    const col = W / head.length;
    for (const [k, cells] of [head, ...rows].entries()) {
      if (doc.y > doc.page.height - 60) doc.addPage();
      const y = doc.y;
      doc.font(k ? "Helvetica" : "Helvetica-Bold");
      cells.forEach((c, i) => doc.text(c, 40 + i * col, y, { width: col - 6, align: i ? "right" : "left", lineBreak: false }));
      doc.y = y + 13;
    }
  };
  doc.font("Helvetica-Bold").fontSize(16).text(RESTAURANT_NAME.toUpperCase());
  doc.font("Helvetica").fontSize(11).text(`Month report ${r.month}. Cancelled bills are not counted as sales.`).fontSize(9).text(stamp);
  const t = r.totals;
  table("Totals", ["", "Amount"], [
    ["Bills", String(t.bills)], ["Gross sales", rs(t.gross)], ["Discounts", rs(t.discount)],
    ...(t.ac_charge ? [["AC Hall Charges", rs(t.ac_charge)]] : []), ...(t.packing_charge ? [["Packing Charges", rs(t.packing_charge)]] : []),
    ["Tax", rs(t.tax)],
    ["CGST", rs(t.cgst)], ["SGST", rs(t.sgst)], ["Round off", rs(t.round_off)], ["Net sales", rs(t.net)],
    ...r.by_payment.map((p) => [`Paid by ${p.key} (${p.bills})`, rs(p.net)]),
    ["Owner's account, not charged (not in sales)", billsTotal(r.owner_account)],
    ["Cancelled bills (not in sales)", billsTotal(r.cancelled)],
  ]);
  const na = (n: number | null) => (n === null ? "-" : rs(n));
  table("GST by rate", ["Bills", "Rate", "Taxable", "CGST", "SGST", "Tax"],
    r.gst.map((g) => [g.group === "ALCOHOL" ? "Bar" : "Food & cafe", `${g.rate}%`, rs(g.taxable), na(g.cgst), na(g.sgst), rs(g.tax)]));
  table("Day by day", ["Day", "Bills", "Tax", "Net sales"], r.by_day.map((d) => [d.date, String(d.bills), rs(d.tax), rs(d.net)]));
  table("Top items", ["Item", "Qty", "Amount"], r.top_items.map((i) => [i.name, String(i.qty), rs(i.amount)]));
  if (r.owner_bills.length) table("Owner's account (not charged)", ["Day", "Bill", "Value", "Settled by"],
    r.owner_bills.map((b) => [b.date, b.bill_no, b.cancelled ? `Cancelled (${rs(b.value)})` : rs(b.value), b.settled_by]));
  if (r.bills_capped) doc.moveDown().font("Helvetica-Bold").fontSize(10).text(`All bills: the first ${r.bills.length.toLocaleString("en-IN")} only.`, 40);
  table("All bills", ["Bill", "Time", "Where", "Paid by", "Amount"], r.bills.map((b) => [
    b.bill_no,
    new Date(b.created_at).toLocaleString("en-IN", { timeZone: RESTAURANT_TZ, dateStyle: "short", timeStyle: "short" }),
    b.table_no ? `Table ${b.table_no}` : b.source,
    b.payment_method ?? "-",
    rs(b.grand_total),
  ]));
  doc.end();
  return done;
}

/** The month's PDF: the saved copy if there is one, else built now; a closed
 * month's is saved (once) so it never changes after. */
async function buildPdf(pool: Pool, month: string, now: Date): Promise<Buffer> {
  const saved = await pool.query("SELECT pdf FROM monthly_reports WHERE month = $1", [month]);
  if (saved.rows[0]) return saved.rows[0].pdf;
  if (month >= openMonth(now)) {
    const pdf = await monthPdf(await monthReport(pool, month), now);
    cached = { month, at: now.getTime(), pdf };
    return pdf;
  }
  // Closing a month: read and save under the month lock voidBill takes, both
  // SERIALIZABLE, so a void racing the archive retries and finds the month closed.
  return withTransaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext('month:' || $1))", [month]);
    const pdf = await monthPdf(await monthReport(c, month), now);
    await c.query("INSERT INTO monthly_reports (month, pdf) VALUES ($1, $2) ON CONFLICT (month) DO NOTHING", [month, pdf]);
    return pdf;
  });
}

/* #70-b: one build at a time (a second request for the same month shares it),
   and the open month's PDF is reused for 5 minutes. */
const building = new Map<string, Promise<Buffer>>();
let last: Promise<unknown> = Promise.resolve();
let cached: { month: string; at: number; pdf: Buffer } | null = null;

export function monthPdfFor(pool: Pool, month: string, now = new Date()): Promise<Buffer> {
  if (cached?.month === month && now.getTime() - cached.at < 5 * 60_000) return Promise.resolve(cached.pdf);
  let p = building.get(month);
  if (!p) {
    p = last.catch(() => {}).then(() => buildPdf(pool, month, now)).finally(() => building.delete(month));
    building.set(month, p);
    last = p;
  }
  return p;
}

/** Saves last month's PDF once it has closed (DAY_CLOSE_HOUR on the 1st). */
export async function archiveClosedMonths(pool: Pool, now = new Date()): Promise<void> {
  const [y, m] = openMonth(now).split("-").map(Number);
  const last = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  const { from, to } = monthDays(last);
  const has = await pool.query("SELECT 1 FROM bills WHERE date_key BETWEEN $1 AND $2 LIMIT 1", [from, to]);
  if (has.rowCount) await monthPdfFor(pool, last, now);
}
