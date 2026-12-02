/**
 * The running bill of a restaurant table (`table_sessions`, status 'open').
 *
 * Shared by the manual "Add to table bill" of a guest QR order
 * (qrOrdersAdmin.pushQrOrderToBill) and the accept of a waiter order
 * (kitchen.acceptOrderToKitchen), which puts the lines on the bill in the same
 * transaction as the KOT. Both must open and fill a session the same way.
 *
 * Call inside a transaction: the open session is locked FOR UPDATE, so two
 * orders landing on one table at once queue behind each other and both are
 * kept, and a settle racing an append is serialised on the same row.
 */
import { randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { round2, lineTaxPaise, toPaise } from "./money";

export const sumOf = (rows: any[], f: string) => round2(rows.reduce((s, r) => s + Number(r[f] || 0), 0));
/** Per line, half-up in whole paise (T-12): the rule the orders on the bill
 * were priced by, so the running bill equals the sum of its orders. */
export const taxOf = (rows: any[]) => rows.reduce((p, r) => p + lineTaxPaise(toPaise(Number(r.lineTotal || 0)), Number(r.taxRate || 0)), 0) / 100;

/** subtotal / tax / grand_total of a session's lines. */
export function sessionTotals(items: any[]): { subtotal: number; tax: number; grandTotal: number } {
  const subtotal = sumOf(items, "lineTotal");
  const tax = taxOf(items);
  return { subtotal, tax, grandTotal: round2(subtotal + tax) };
}

export interface SessionTarget {
  tableId: string;
  tableNo: string;
  /** Shown on a session this call opens. */
  customerName: string;
  openedByUid: string;
}

/**
 * Append `lines` to the table's open session, opening one (and marking the
 * table occupied) if there is none. Returns the session id and whether it was
 * opened here.
 */
export async function appendLinesToOpenSession(client: PoolClient, target: SessionTarget, lines: any[]): Promise<{ sessionId: string; opened: boolean }> {
  const openSnap = await client.query("SELECT * FROM table_sessions WHERE table_id=$1 AND status='open' LIMIT 1 FOR UPDATE", [target.tableId]);
  if (!openSnap.rowCount) {
    const sessionId = "sess_" + randomUUID();
    const t = sessionTotals(lines);
    await client.query(
      `INSERT INTO table_sessions (id, table_id, table_no, customer_name, customer_phone, status, opened_at, opened_by_uid, items, subtotal, tax, grand_total)
       VALUES ($1,$2,$3,$4,'-','open',now(),$5,$6,$7,$8,$9)`,
      [sessionId, target.tableId, target.tableNo, target.customerName, target.openedByUid, JSON.stringify(lines), t.subtotal, t.tax, t.grandTotal],
    );
    await client.query("UPDATE restaurant_tables SET status='occupied', open_session_id=$2, updated_at=now() WHERE id=$1", [target.tableId, sessionId]);
    return { sessionId, opened: true };
  }
  const sessionId: string = openSnap.rows[0].id;
  const merged = [...(openSnap.rows[0].items || []), ...lines];
  const t = sessionTotals(merged);
  await client.query(
    "UPDATE table_sessions SET items=$2, subtotal=$3, tax=$4, grand_total=$5 WHERE id=$1",
    [sessionId, JSON.stringify(merged), t.subtotal, t.tax, t.grandTotal],
  );
  return { sessionId, opened: false };
}
