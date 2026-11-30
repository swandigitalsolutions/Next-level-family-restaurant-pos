/**
 * Bill history: filtering, search and paging that stay fast with years of
 * history (docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md, P-1 to P-3).
 *
 * What was wrong, measured on 3.65 million bills:
 *   - Search ran `ORDER BY created_at DESC LIMIT n` over all history. For a
 *     rare term the planner walked the newest-first index and discarded ~2 M
 *     rows (up to 15 s, then a statement timeout); for a common term the
 *     opposite plan was fast. Plans flipped with the statistics.
 *   - Phone search ran a regular expression over every bill (2–3 s, linear).
 *   - Every page counted every bill in history for a "total".
 *   - The day view showed the latest 100 bills and the screen summed those 100
 *     as the day's takings — wrong on any day with more than 100 bills.
 *
 * Now:
 *   - A day view (date given) is bounded by the date index; its summary (bill
 *     count, takings excluding cancellations, cancelled count) is computed in
 *     SQL over the WHOLE day, whatever is shown.
 *   - A search without a date looks at the newest 7 days first, then 30, 90,
 *     365, then all older history, stopping as soon as a page is full. Within
 *     each window the matches are found through the indexes first
 *     (MATERIALIZED, so the planner cannot walk the whole history instead) and
 *     sorted afterwards. Cost follows the number of matches in the windows
 *     actually visited, not the size of the history, and every bill is still
 *     reachable: older windows are visited when the newer ones run out.
 *   - Paging is by cursor (created_at, id), not OFFSET, and there is no
 *     count over all history. The cursor carries PostgreSQL's own timestamp
 *     text (microseconds); a JS Date would lose them and skip or repeat bills
 *     created in the same millisecond.
 *   - Phone digits match through a trigram index (migration 009).
 */
import type { Pool } from "pg";
import { ValidationError } from "./money";

export const SEARCH_WINDOWS_DAYS: ReadonlyArray<number | null> = [7, 30, 90, 365, null];

export interface ListOrdersInput {
  type?: unknown;
  date?: unknown;
  search?: unknown;
  limit: number;
  cursor?: unknown;
  /** Kept for older clients: page by offset when no cursor is given. */
  offset?: number;
}

export interface OrderSummaryRow {
  id: string; bill_no: string; type: string; customer_name: string; created_at: string; grand_total: number;
  payment_method: string; status: string; voided: boolean; void_reason: string | null; voided_by: string | null;
}

export interface ListOrdersResult {
  orders: OrderSummaryRow[];
  limit: number;
  offset: number;
  has_more: boolean;
  next_cursor: string | null;
  /** Bills matching the filters — only for a day view (bounded); null otherwise. */
  total: number | null;
  /** Whole-day figures for a day view; null otherwise. */
  summary: { bills: number; voided: number; gross: number } | null;
}

interface Cursor { ts: string; id: string }

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.ts, c.id])).toString("base64url");
}
export function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const [ts, id] = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof ts !== "string" || typeof id !== "string" || ts.length > 40 || id.length > 120 || Number.isNaN(Date.parse(ts))) throw 0;
    return { ts, id };
  } catch {
    throw new ValidationError("That page link is no longer valid. Please search again.");
  }
}

/** WHERE fragments (alias b) and their parameters for type, date and search. */
function filters(input: ListOrdersInput, params: unknown[]): string[] {
  const where: string[] = [];
  const type = String(input.type ?? "all").toUpperCase();
  if (type === "FOOD" || type === "ALCOHOL" || type === "CAFE") { params.push(type); where.push(`b.type = $${params.length}`); }
  const date = typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : "";
  if (date) { params.push(date); where.push(`b.date_key = $${params.length}`); }
  const search = String(input.search ?? "").trim().toLowerCase();
  if (search) {
    /* Every word typed must match (word prefixes up to 24 chars, lib/normalize). */
    const words = search.split(/[\s,]+/).filter(Boolean).slice(0, 8).map((w) => w.slice(0, 24));
    params.push(words);
    let cond = `b.search_tokens @> $${params.length}::text[]`;
    const digits = search.replace(/\D/g, "");
    if (/^[+\d\s-]+$/.test(search) && digits.length >= 4) {
      params.push(`%${digits}%`);
      /* Same expression as the index in migration 009, so the planner can use it. */
      cond = `(${cond} OR (b.customer_phone <> '-' AND regexp_replace(coalesce(b.customer_phone, ''), '\\D', '', 'g') LIKE $${params.length}))`;
    }
    where.push(cond);
  }
  return where;
}

const toRow = (b: any): OrderSummaryRow => ({
  id: b.id, bill_no: b.bill_no, type: b.type, customer_name: b.customer_name,
  created_at: new Date(b.created_at).toISOString(), grand_total: Number(b.grand_total), payment_method: b.payment_method,
  status: b.status, voided: Boolean(b.voided_at), void_reason: b.void_reason ?? null, voided_by: b.voided_by_username ?? null,
});

const SELECT_OUT = `b.id, b.bill_no, b.type, b.customer_name, b.created_at, b.created_at::text AS cursor_ts, b.grand_total,
       b.payment_method, b.status, v.reason AS void_reason, v.voided_at, v.voided_by_username`;

export async function listOrders(pool: Pick<Pool, "query">, input: ListOrdersInput): Promise<ListOrdersResult> {
  const lim = input.limit;
  const cursor = decodeCursor(input.cursor);
  const offset = cursor ? 0 : Math.max(0, input.offset ?? 0);
  const base: unknown[] = [];
  const where = filters(input, base);
  const isDay = typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date);
  const searching = String(input.search ?? "").trim() !== "";

  const cursorCond = (params: unknown[]) => {
    if (!cursor) return [];
    params.push(cursor.ts, cursor.id);
    return [`(b.created_at, b.id) < ($${params.length - 1}::timestamptz, $${params.length})`];
  };

  let rows: any[] = [];
  if (!searching || isDay) {
    /* A plain listing (newest first, optional type/day) or a search inside one
       day: both bounded by an index already. A search inside a day is still
       materialized first, so a rare term cannot send the planner down the
       newest-first index. */
    const params = [...base];
    const conds = [...where, ...cursorCond(params)];
    const whereSql = conds.length ? "WHERE " + conds.join(" AND ") : "";
    params.push(lim + 1, offset);
    const n = params.length;
    const sql = searching
      ? `WITH m AS MATERIALIZED (SELECT b.id, b.created_at FROM bills b ${whereSql}),
              top AS (SELECT id FROM m ORDER BY created_at DESC, id DESC LIMIT $${n - 1} OFFSET $${n})
         SELECT ${SELECT_OUT} FROM top JOIN bills b ON b.id = top.id LEFT JOIN bill_voids v ON v.bill_id = b.id
         ORDER BY b.created_at DESC, b.id DESC`
      : `SELECT ${SELECT_OUT} FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id ${whereSql}
         ORDER BY b.created_at DESC, b.id DESC LIMIT $${n - 1} OFFSET $${n}`;
    rows = (await pool.query(sql, params)).rows;
  } else {
    /* Search across history, newest windows first. */
    const anchor = cursor ? `$ANCHOR::timestamptz` : "now()";
    let upperDays: number | null = 0;
    let skip = offset;
    for (const days of SEARCH_WINDOWS_DAYS) {
      const params = [...base];
      const conds = [...where, ...cursorCond(params)];
      if (cursor) params.push(cursor.ts);
      const anchorSql = cursor ? anchor.replace("$ANCHOR", `$${params.length}`) : anchor;
      if (upperDays) conds.push(`b.created_at < ${anchorSql} - interval '${upperDays} days'`);
      if (days !== null) conds.push(`b.created_at >= ${anchorSql} - interval '${days} days'`);
      const need = lim + 1 - rows.length;
      params.push(need + skip);
      /* Sort the small (id, created_at) set and fetch full rows only for the
         page: joining every match back to `bills` first cost 100,000 lookups
         for a broad term, to keep 26 of them. */
      const sql = `WITH m AS MATERIALIZED (SELECT b.id, b.created_at FROM bills b WHERE ${conds.join(" AND ")}),
                        top AS (SELECT id FROM m ORDER BY created_at DESC, id DESC LIMIT $${params.length})
                   SELECT ${SELECT_OUT} FROM top JOIN bills b ON b.id = top.id LEFT JOIN bill_voids v ON v.bill_id = b.id
                   ORDER BY b.created_at DESC, b.id DESC`;
      let got = (await pool.query(sql, params)).rows;
      if (skip) { const s = Math.min(skip, got.length); got = got.slice(s); skip -= s; }
      rows.push(...got);
      if (rows.length > lim || days === null) break;
      upperDays = days;
    }
  }

  const hasMore = rows.length > lim;
  const page = rows.slice(0, lim);
  const last = page[page.length - 1];

  let summary: ListOrdersResult["summary"] = null;
  if (isDay) {
    const params: unknown[] = [];
    const conds = filters(input, params);
    const s = (await pool.query(
      `SELECT count(*)::int AS bills, count(v.bill_id)::int AS voided,
              coalesce(sum(b.grand_total) FILTER (WHERE v.bill_id IS NULL), 0) AS gross
       FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id WHERE ${conds.join(" AND ")}`,
      params,
    )).rows[0];
    summary = { bills: s.bills, voided: s.voided, gross: Math.round(Number(s.gross) * 100) / 100 };
  }

  return {
    orders: page.map(toRow),
    limit: lim,
    offset,
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ ts: last.cursor_ts, id: last.id }) : null,
    total: summary ? summary.bills : null,
    summary,
  };
}
