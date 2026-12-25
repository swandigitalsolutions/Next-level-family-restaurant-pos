/**
 * The sales CSV, streamed.
 *
 * The export used to build the whole file in memory and refused any range
 * over 20,000 bills (EXPORT_MAX_ROWS) — at 20,000 orders a day, a single
 * day. That cap existed for the AWS Lambda track (6 MB response limit) and
 * stays there; the self-hosted server streams instead:
 *
 *   - bills are read BATCH_ROWS at a time in a stable order
 *     (date_key, created_at, id) using a keyset cursor, never OFFSET;
 *   - each batch is formatted and handed to a Node stream, which waits for
 *     the client to take it (backpressure), so memory stays flat whatever the
 *     range;
 *   - the bytes are exactly those the old handler produced: same header, same
 *     columns, same formula-injection guard, CRLF between rows and none after
 *     the last.
 */
import { Readable } from "stream";
import type { Pool } from "pg";
import { RESTAURANT_TZ } from "./config";

export const CSV_HEADER = ["Type", "Bill No", "Date", "Customer", "Phone", "Subtotal", "Discount", "CGST", "SGST", "Tax", "Round Off", "Grand Total", "Payment Method", "Status", "Cancelled By", "Cancel Reason",
  // 25 Dec 2026 (migration 023): appended last, so a sheet reading columns by position is unaffected.
  "AC Hall Charges", "Packing Charges"];
export const BATCH_ROWS = 1000;

export function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  // Neutralise spreadsheet formula injection. Customer names arrive from the
  // till exactly as typed; Excel and Sheets execute a cell that starts with
  // =, +, - or @, so a "customer" named =HYPERLINK(...) turns the owner's own
  // sales report into a live attack the moment they open it. A leading
  // apostrophe keeps the text readable and inert.
  // A plain number (a negative round-off) stays a number.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  // A bare \r is a row break to Excel too (the file uses \r\n), so it must
  // be quoted like \n or one customer name splits into two rows.
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/* One formatter for the process: building an Intl.DateTimeFormat per row was
   most of the cost of an export, and that work blocks every till served by
   this one Node process. */
const STAMP = new Intl.DateTimeFormat("en-CA", { timeZone: RESTAURANT_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export function localStamp(d: Date): string {
  const p = STAMP.formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value || "00";
  // Some ICU versions print midnight as 24 with hour12:false.
  const hour = g("hour") === "24" ? "00" : g("hour");
  return `${g("year")}-${g("month")}-${g("day")} ${hour}:${g("minute")}:${g("second")}`;
}

/** #43: food and cafe tax is GST, shown as CGST + SGST (CGST takes an odd
 * paisa, as on the receipt); the bar's tax is one figure. A walk-in reads "Walk-in". */
export function csvLine(r: any): string {
  const taxP = Math.round(Number(r.tax) * 100);
  const cgstP = r.type === "ALCOHOL" ? null : Math.ceil(taxP / 2);
  const rs = (p: number | null) => (p == null ? "" : (p / 100).toFixed(2));
  const given = (v: unknown) => (v == null || /^[\s-]*$/.test(String(v)) ? "" : v);
  return [r.type, r.bill_no, localStamp(new Date(r.created_at)), given(r.customer_name) || "Walk-in", given(r.customer_phone), r.subtotal, r.discount,
    rs(cgstP), rs(cgstP == null ? null : taxP - cgstP), rs(taxP), r.round_off, r.grand_total, r.payment_method,
    r.voided_at ? "cancelled" : r.status, r.voided_by_username ?? "", r.void_reason ?? "",
    rs(Math.round(Number(r.ac_charge ?? 0) * 100)), rs(Math.round(Number(r.packing_charge ?? 0) * 100))].map(csvCell).join(",");
}

export interface ExportFilter { type: string; from: string; to: string }

/** The CSV as a stream. `onEnd` gets the number of bills written.
 *
 * Walks one restaurant day at a time. The order is (date_key, created_at, id)
 * ascending, while the indexes hold created_at DESC within a day, so a single
 * query over a long range would re-sort everything left for every batch.
 * Within one day the index serves the order directly. */
export function billsCsvStream(pool: Pick<Pool, "query">, f: ExportFilter, onEnd?: (rows: number) => void, batch = BATCH_ROWS): Readable {
  const typeParam = f.type !== "all" ? f.type.toUpperCase() : null;

  async function nextDay(after: string | null): Promise<string | null> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (typeParam) { params.push(typeParam); where.push(`type = $${params.length}`); }
    if (after !== null) { params.push(after); where.push(`date_key > $${params.length}`); }
    else if (f.from) { params.push(f.from); where.push(`date_key >= $${params.length}`); }
    if (f.to) { params.push(f.to); where.push(`date_key <= $${params.length}`); }
    const r = await pool.query(`SELECT date_key FROM bills ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY date_key LIMIT 1`, params);
    return r.rows[0]?.date_key ?? null;
  }

  async function* lines() {
    yield CSV_HEADER.join(",");
    let rows = 0;
    for (let day = await nextDay(null); day !== null; day = await nextDay(day)) {
      let after: { ts: string; id: string } | null = null;
      for (;;) {
        const params: unknown[] = [day];
        const where = ["b.date_key = $1"];
        if (typeParam) { params.push(typeParam); where.push(`b.type = $${params.length}`); }
        if (after) {
          params.push(after.ts, after.id);
          where.push(`(b.created_at, b.id) > ($${params.length - 1}::timestamptz, $${params.length})`);
        }
        params.push(batch);
        /* Cancelled bills are EXPORTED, not filtered out, with the cancellation
           in its own columns: an accountant reconciling against the bill-number
           series must see why a number is missing from the takings. */
        const res = await pool.query(
          `SELECT b.type, b.bill_no, b.created_at, b.created_at::text AS cursor_ts, b.id, b.customer_name, b.customer_phone,
                  b.subtotal, b.discount, b.tax, b.round_off, b.grand_total, b.payment_method, b.status, b.ac_charge, b.packing_charge,
                  v.reason AS void_reason, v.voided_at, v.voided_by_username
           FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id
           WHERE ${where.join(" AND ")}
           ORDER BY b.created_at, b.id LIMIT $${params.length}`,
          params,
        );
        if (!res.rows.length) break;
        // The first data row follows the header; CRLF between rows, none after the last.
        yield res.rows.map((r: any) => "\r\n" + csvLine(r)).join("");
        rows += res.rows.length;
        const last = res.rows[res.rows.length - 1];
        after = { ts: last.cursor_ts, id: last.id };
        if (res.rows.length < batch) break;
      }
    }
    onEnd?.(rows);
  }
  return Readable.from(lines(), { objectMode: false });
}
