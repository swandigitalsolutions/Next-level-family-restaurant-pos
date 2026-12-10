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
import { round2, lineTaxPaise, toPaise, splitSettlement, ValidationError, type SessionLine } from "./money";
import { HttpError } from "./authz";
import { getPool, withTransaction } from "./db";
import { auditInTx } from "./audit";
import { tablesChanged } from "./broadcastClient";

export const sumOf = (rows: any[], f: string) => round2(rows.reduce((s, r) => s + Number(r[f] || 0), 0));
/** Per line, half-up in whole paise (T-12): the rule the orders on the bill
 * were priced by, so the running bill equals the sum of its orders. */
export const taxOf = (rows: any[]) => rows.reduce((p, r) => p + lineTaxPaise(toPaise(Number(r.lineTotal || 0)), Number(r.taxRate || 0)), 0) / 100;

/** A stored session line as settle reads it. */
export const toSessionLine = (i: any): SessionLine => ({
  itemKind: i.kind === "alcohol" ? "alcohol" : "food",
  itemId: i.itemId ?? i.item_id ?? null,
  itemName: i.itemName ?? i.item_name ?? "",
  brand: i.brand ?? "",
  bottleSize: i.bottleSize ?? i.bottle_size ?? "",
  price: Number(i.price) || 0,
  qty: Number(i.qty) || 0,
  // splitSettlement replaces a food line's rate with the GST chosen at settle.
  taxRate: Number(i.taxRate ?? i.tax_rate) || 0,
  lineTotal: Number(i.lineTotal ?? i.line_total) || 0,
});

/** The till's default food GST (web lib/billMath DEFAULT_GST_PERCENT). */
export const DEFAULT_GST_PERCENT = 5;

/** V3: what Settle would charge, at the default GST and no discount — the
 *  table tile's figure. A line settle would refuse leaves the plain total. */
export function payable(items: any[]): number {
  if (!items.length) return 0;
  try { return splitSettlement(items.map(toSessionLine), 0, DEFAULT_GST_PERCENT).grandTotal; } catch (e) {
    if (e instanceof ValidationError) return sessionTotals(items).grandTotal;
    throw e;
  }
}

/** subtotal / tax / grand_total of a session's lines. */
export function sessionTotals(items: any[]): { subtotal: number; tax: number; grandTotal: number } {
  const subtotal = sumOf(items, "lineTotal");
  const tax = taxOf(items);
  return { subtotal, tax, grandTotal: round2(subtotal + tax) };
}

/*
 * ONE LOCK ORDER for everything that touches a table's bill:
 *     the order (qr_orders)  ->  the table (restaurant_tables)  ->  its session
 * Accept, push-to-bill, cancel, open, save, settle and release all take them
 * in this order, so two of them can only queue, never deadlock. They run at
 * READ COMMITTED with these explicit row locks: each waits for the row, then
 * reads its latest committed state - a session the winner just opened or
 * settled is visible - instead of failing a SERIALIZABLE check and retrying.
 */

/** Lock a table row, then its open session (if any). Throws 404 if the table is gone. */
/** #18: nothing goes onto an archived table. */
export function assertLive(table: { archived?: boolean }): void {
  if (table.archived) throw new HttpError(409, "failed-precondition", "That table is no longer in use");
}

export async function lockTableAndOpenSession(client: PoolClient, tableId: string) {
  const t = await client.query("SELECT archived FROM restaurant_tables WHERE id=$1 FOR UPDATE", [tableId]);
  if (!t.rowCount) throw new HttpError(404, "not-found", "Table not found");
  assertLive(t.rows[0]);
  return client.query("SELECT * FROM table_sessions WHERE table_id=$1 AND status='open' LIMIT 1 FOR UPDATE", [tableId]);
}

/**
 * Lock a session by id in the one lock order: its table first, then the
 * session itself. Returns the session's latest row, or null if it is gone.
 */
export async function lockSessionById(client: PoolClient, sessionId: string): Promise<any | null> {
  const peek = await client.query("SELECT table_id FROM table_sessions WHERE id=$1", [sessionId]);
  if (!peek.rowCount) return null;
  await client.query("SELECT id FROM restaurant_tables WHERE id=$1 FOR UPDATE", [peek.rows[0].table_id]);
  const row = (await client.query("SELECT * FROM table_sessions WHERE id=$1 FOR UPDATE", [sessionId])).rows[0];
  return row ?? null;
}

/** Isolation for every transaction above (see the lock order). */
export const TABLE_TX = { isolation: "READ COMMITTED" as const };

/** Orders that still hold a table (#46); cancelled, rejected and served ones do not. */
const LIVE_ORDER = ["NEW", "ACCEPTED", "PREPARING", "READY"];

/** #29/#11/#46: free a table whose open bill is empty and that no live order
 * is on (`except`: the order being cancelled right now). Call with the session
 * locked (lockSessionById). The orders left on it are finished: unlinked. */
export async function releaseIfIdle(client: PoolClient, sess: { id: string; table_id: string; items: unknown }, except: string | null = null): Promise<boolean> {
  if (Array.isArray(sess.items) && sess.items.length) return false;
  if ((await client.query("SELECT 1 FROM qr_orders WHERE table_session_id=$1 AND status = ANY($2) AND public_ref IS DISTINCT FROM $3 LIMIT 1", [sess.id, LIVE_ORDER, except])).rowCount) return false;
  await client.query("UPDATE qr_orders SET table_session_id=NULL WHERE table_session_id=$1", [sess.id]);
  await client.query("UPDATE restaurant_tables SET status='available', open_session_id=NULL, updated_at=now() WHERE id=$1 AND open_session_id=$2", [sess.table_id, sess.id]);
  await client.query("DELETE FROM table_sessions WHERE id=$1", [sess.id]);
  return true;
}

/** #11: a table opened by mistake (nothing on it, no order) frees itself
 * 10 minutes after its last change (#53). Lazy: run before a table listing. */
export async function releaseIdleTables(): Promise<void> {
  const idle = (await (await getPool()).query(
    `SELECT s.id FROM table_sessions s WHERE s.status='open' AND s.items='[]'::jsonb AND s.updated_at < now() - interval '10 minutes'
       AND NOT EXISTS (SELECT 1 FROM qr_orders o WHERE o.table_session_id=s.id AND o.status = ANY($1)) LIMIT 50`, [LIVE_ORDER])).rows;
  let released = false;
  for (const { id } of idle) {
    released = (await withTransaction(async (client) => {
      // Re-checked under the lock (releaseIfIdle): an item or an order may have landed since.
      const s = await lockSessionById(client, id);
      if (s?.status !== "open" || !(await releaseIfIdle(client, s))) return false;
      await auditInTx(client, { actorUid: null, actorUsername: null, actorRole: "system", action: "table.auto_release", entityType: "table_session", entityId: id, details: { table_no: s.table_no } });
      return true;
    }, TABLE_TX)) || released;
  }
  if (released) await tablesChanged(); // #53: a read freed a table, so the wrapper will not say so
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
  const openSnap = await lockTableAndOpenSession(client, target.tableId);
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

/** R1-17: the bill moved on since the till loaded it (migration 017 version). */
export const STALE_TABLE = "This table changed on another device; the bill has been reloaded.";
/** The till must name the version it loaded (moveItems' indexes come from it). */
export function assertFresh(locked: { version: number }, version: unknown): void {
  if (!Number.isInteger(version) || locked.version !== version) throw new HttpError(409, "failed-precondition", STALE_TABLE);
}
/** Settle and moveTable check the version only when the till sends one. */
export function assertFreshIfGiven(locked: { version: number }, version: unknown): void {
  if (version !== undefined) assertFresh(locked, version);
}
