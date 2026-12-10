/**
 * The waiter tablet (FEAT-W, docs/features/WAITER_ORDERING_PLAN.md).
 *
 * A waiter order IS a qr_orders row with origin='waiter': it rings reception's
 * Live Orders board like a guest order, is accepted through the same
 * kitchen.acceptOrderToKitchen (which also puts it on the table bill), and is
 * priced and offered by the same lib/qrLines. This module only adds what a
 * signed-in waiter needs on top: their tables, the menu, placing an order,
 * their own orders, cancelling a pending one, and resubmitting a rejected one.
 *
 * Ownership is always part of the SQL (waiter_uid = the caller), never a
 * filter after the fetch, and another waiter's order answers 404 - the same as
 * one that does not exist.
 */
import { createHash, randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { dispatch } from "../../lib/callable";
import { assertRole, HttpError, type Caller } from "../../lib/authz";
import { WAITER_ROLES, WAITER_SUPPORT_ROLES, MAX_QR_LINES, MAX_WAITER_ORDER_NOTE, MAX_REASON, RESTAURANT_TZ } from "../../lib/config";
import { dateKey } from "../../lib/money";
import { getPool, withTransaction } from "../../lib/db";
import { peekCounter, commitCounter } from "../../lib/counters";
import { broadcast, notifyWaiter } from "../../lib/broadcastClient";
import { auditInTx } from "../../lib/audit";
import { buildQrMenu, priceQrLines, QrLineError } from "../../lib/qrLines";
import { waiterDisplayStatus } from "../../lib/waiterStatus";
import { kitchenTicketRow } from "../../lib/ticketRow";
import { cleanText } from "../../lib/cleanText";
import { releaseIdleTables, TABLE_TX } from "../../lib/tableSession";
import { cancelKitchenTicketInTx } from "../../lib/kitchenCancel";
import { takeOffTheBill } from "./qrOrdersAdmin";

/** The tablet's retry key for one submit: the same shape as a guest phone's. */
const CLIENT_REF_RE = /^[A-Za-z0-9_-]{22,128}$/;

const unprocessable = (message: string) => new HttpError(422, "invalid-argument", message);
const notFound = () => new HttpError(404, "not-found", "Order not found");

/** What the tablet shows for one of its orders. Money is the waiter's own
 * order total (they quote it to the table); nothing about the table bill. */
export function waiterOrderView(r: any) {
  return {
    ref: r.public_ref, order_no: r.order_no, table_id: r.table_id, table_no: r.table_no,
    status: r.status, kitchen_status: r.kitchen_status ?? null, display_status: waiterDisplayStatus(r),
    items: (r.items || []).map((l: any) => ({ id: l.itemId, name: l.itemName, kind: l.kind, qty: Number(l.qty), price: Number(l.price), tax_rate: Number(l.taxRate) || 0, line_total: Number(l.lineTotal), note: l.note ?? null })),
    note: r.note ?? null,
    subtotal: Number(r.subtotal), tax: Number(r.tax), grand_total: Number(r.grand_total),
    reject_reason: r.status === "REJECTED" ? r.reject_reason : null,
    resubmitted_from: r.resubmitted_from ?? null,
    resubmitted_from_no: r.resubmitted_from_no ?? null,
    created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
  };
}

interface NewOrder { tableId: string; items: unknown; note: unknown; clientRef: unknown; resubmittedFrom?: string }

/** Validate, price and insert one waiter order. Shared by createOrder and
 * resubmitOrder; a repeat of the same submit returns the first order. */
async function placeOrder(caller: Caller, input: NewOrder): Promise<Record<string, unknown>> {
  const pool = await getPool();
  const clientRef = String(input.clientRef ?? "").trim();
  if (!CLIENT_REF_RE.test(clientRef)) throw unprocessable("clientRef is required (22-128 letters, digits, - or _).");
  const rawItems = Array.isArray(input.items) ? input.items : null;
  if (!rawItems || rawItems.length === 0) throw unprocessable("The order is empty.");
  if (rawItems.length > MAX_QR_LINES) throw unprocessable(`An order can have at most ${MAX_QR_LINES} different items.`);
  // The tablet sends numbers. A quantity as text ("2") is not coerced here,
  // unlike the older guest page (security R8).
  if ((rawItems as any[]).some((r) => typeof r?.qty !== "number")) throw unprocessable("Each quantity must be a whole number.");
  const note = cleanText(input.note, MAX_WAITER_ORDER_NOTE, "The order note");
  const tableId = String(input.tableId ?? "").trim();
  if (!tableId) throw unprocessable("Choose a table.");
  const table = (await pool.query("SELECT id, table_no, archived FROM restaurant_tables WHERE id=$1", [tableId])).rows[0];
  if (!table) throw unprocessable("That table does not exist.");
  if (table.archived) throw unprocessable("That table is no longer in use.");

  /* Waiter keys share qr_orders' one unique client_ref index with guest
     phones, so they are stored as w:<uid>:<key>. A guest key cannot contain
     ':', so the two can never meet; and one waiter's key never finds another
     waiter's order. */
  const storedRef = `w:${caller.uid}:${clientRef}`;
  const lines = (rawItems as any[]).map((r) => [String(r?.id ?? ""), r?.qty, r?.note ?? null]);
  const requestHash = createHash("sha256").update(JSON.stringify([tableId, lines, note, input.resubmittedFrom ?? null])).digest("hex");

  const replay = async (): Promise<Record<string, unknown> | null> => {
    const prior = (await pool.query("SELECT * FROM qr_orders WHERE client_ref=$1", [storedRef])).rows[0];
    if (!prior) return null;
    // Not this waiter's (cannot happen through the namespace, but never
    // answer with someone else's order), or a different order under the
    // same key: refuse, and say nothing about the earlier one.
    if (prior.origin !== "waiter" || prior.waiter_uid !== caller.uid || prior.request_hash !== requestHash) {
      throw new HttpError(409, "already-exists", "This order was already sent with different items. Check My orders before sending again.");
    }
    return { ...waiterOrderView(prior), deduplicated: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  let priced;
  try {
    priced = await priceQrLines(pool, rawItems, { notes: true });
  } catch (e) {
    if (e instanceof QrLineError) throw unprocessable(e.message);
    throw e;
  }
  // More than the tracked stock (a sold-out item is already refused above).
  const wanted = new Map<string, number>();
  for (const l of priced.lines) wanted.set(l.itemId, (wanted.get(l.itemId) ?? 0) + l.qty);
  const stock = (await pool.query("SELECT id, name, stock_qty FROM catalog WHERE id = ANY($1::text[])", [[...wanted.keys()]])).rows;
  for (const s of stock) {
    if (s.stock_qty !== null && Number(s.stock_qty) < (wanted.get(s.id) ?? 0)) {
      throw unprocessable(`Only ${Number(s.stock_qty)} ${s.name} left. Please lower the quantity.`);
    }
  }

  const me = (await pool.query("SELECT username, full_name FROM users WHERE uid=$1", [caller.uid])).rows[0];
  const username = me?.username || caller.username || "waiter";
  const displayName = String(me?.full_name || "").trim() || username;
  const publicRef = randomUUID().replace(/-/g, "");
  const now = new Date();

  let created: boolean;
  try {
    created = await withTransaction(async (client: PoolClient) => {
      if ((await client.query("SELECT 1 FROM qr_orders WHERE client_ref=$1", [storedRef])).rowCount) return false;
      if (input.resubmittedFrom) {
        // Still the caller's, still REJECTED, and not yet resubmitted - under a row lock.
        const from = (await client.query("SELECT status FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2 FOR UPDATE", [input.resubmittedFrom, caller.uid])).rows[0];
        if (!from) throw notFound();
        if (from.status !== "REJECTED") throw new HttpError(409, "failed-precondition", "Only a rejected order can be resubmitted.");
        if ((await client.query("SELECT 1 FROM qr_orders WHERE resubmitted_from=$1", [input.resubmittedFrom])).rowCount) {
          throw new HttpError(409, "failed-precondition", "This order has already been resubmitted.");
        }
      }
      // #51: held against a delete (FOR UPDATE there) until this order commits.
      if (!(await client.query("SELECT 1 FROM restaurant_tables WHERE id=$1 AND NOT archived FOR SHARE", [table.id])).rowCount) {
        throw new HttpError(409, "failed-precondition", "That table is no longer in use.");
      }
      const cur = await peekCounter(client, "waiterOrder");
      const orderNo = await commitCounter(client, "waiterOrder", cur + 1);
      await client.query(
        `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, customer_name, note, status, subtotal, tax, grand_total, pushed_to_bill,
           created_at, updated_at, date_key, items, client_ref, request_hash, origin, waiter_uid, waiter_username, resubmitted_from)
         VALUES ($1,$2,$3,$4,$5,$6,'NEW',$7,$8,$9,false,$10,$10,$11,$12,$13,$14,'waiter',$15,$16,$17)`,
        [publicRef, orderNo, table.id, table.table_no, displayName, note, priced.subtotal, priced.tax, priced.grandTotal, now,
          dateKey(now, RESTAURANT_TZ), JSON.stringify(priced.lines), storedRef, requestHash, caller.uid, username, input.resubmittedFrom ?? null],
      );
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: username, actorRole: caller.role,
        action: input.resubmittedFrom ? "waiter_order.resubmit" : "waiter_order.create",
        entityType: "qr_order", entityId: publicRef,
        details: { order_no: orderNo, table_no: table.table_no, waiter_uid: caller.uid, grand_total: priced.grandTotal, lines: priced.lines.length, ...(input.resubmittedFrom ? { resubmitted_from: input.resubmittedFrom } : {}) },
      });
      return true;
      // READ COMMITTED, as QR orders and counter bills run (QA-D3): the counter
      // row lock queues simultaneous orders instead of aborting them.
    }, { isolation: "READ COMMITTED" });
  } catch (e: any) {
    // Two copies of one submit raced and this one lost on the unique key.
    if (e?.code === "23505" && String(e?.constraint ?? "").includes("client_ref")) created = false;
    else if (e?.code === "23505" && String(e?.constraint ?? "").includes("resubmitted_from")) {
      throw new HttpError(409, "failed-precondition", "This order has already been resubmitted.");
    } else throw e;
  }
  if (!created) {
    const again = await replay();
    if (again) return again;
    throw new HttpError(409, "already-exists", "This order was already sent. Check My orders.");
  }
  await broadcast("live_orders", { type: "qr_order.created", ref: publicRef }).catch((e) => console.error("broadcast failed (non-fatal)", e));
  // The same waiter's other tablets refetch their orders (FW-03). Only a
  // genuinely new order: a retry returned above and tells no one.
  await notifyWaiter(caller.uid, "waiter_order.created", publicRef);
  const row = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1", [publicRef])).rows[0];
  return waiterOrderView(row);
}

export const handler = dispatch({
  /** The floor: each table, whether it is free, has pending orders or an open
   * bill, and the caller's own orders on it. No money, no QR code, no guest
   * details, nothing about other waiters' orders (security R5). */
  async listTables(_body, event) {
    const caller = assertRole(event as any, WAITER_SUPPORT_ROLES);
    await releaseIdleTables(); // #11
    const pool = await getPool();
    const today = dateKey(new Date(), RESTAURANT_TZ);
    const [tables, open, pending, mine] = await Promise.all([
      pool.query("SELECT id, table_no, seats FROM restaurant_tables WHERE NOT archived ORDER BY table_no LIMIT 500"),
      pool.query("SELECT table_id FROM table_sessions WHERE status='open'"),
      // Today's pending orders only: a NEW order left from another day must not
      // mark a table pending for ever, nor make this a scan of history (L6).
      pool.query("SELECT DISTINCT table_id FROM qr_orders WHERE status='NEW' AND date_key=$1", [today]),
      pool.query("SELECT * FROM qr_orders WHERE waiter_uid=$1 AND date_key=$2 ORDER BY created_at", [caller.uid, today]),
    ]);
    const openSet = new Set(open.rows.map((r) => r.table_id));
    const pendingSet = new Set(pending.rows.map((r) => r.table_id));
    const myByTable = new Map<string, Array<{ ref: string; order_no: string; display_status: string }>>();
    for (const o of mine.rows) {
      // Only what still holds the table: a pending order, or one on its open
      // bill. Rejected, cancelled and completed orders, and those on a bill
      // already settled, stay in My orders and never stick to the tile.
      const ds = waiterDisplayStatus(o);
      if (!(ds === "PENDING" || (openSet.has(o.table_id) && ["ACCEPTED", "PREPARING", "READY"].includes(ds)))) continue;
      const list = myByTable.get(o.table_id) ?? [];
      list.push({ ref: o.public_ref, order_no: o.order_no, display_status: ds });
      myByTable.set(o.table_id, list);
    }
    // Natural order, as the floor is numbered: T1, T2 ... T10 (N4).
    const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    tables.rows.sort((a, b) => natural.compare(String(a.table_no), String(b.table_no)));
    return {
      tables: tables.rows.map((t) => ({
        id: t.id, table_no: t.table_no, seats: Number(t.seats),
        state: openSet.has(t.id) ? "occupied" : pendingSet.has(t.id) ? "pending" : "free",
        my_orders: myByTable.get(t.id) ?? [],
      })),
    };
  },

  /** The table menu: exactly what a guest's QR menu offers. */
  async getMenu(_body, event) {
    assertRole(event as any, WAITER_SUPPORT_ROLES);
    return { categories: await buildQrMenu(await getPool()) };
  },

  async createOrder(body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    return placeOrder(caller, { tableId: body?.tableId, items: body?.items, note: body?.note, clientRef: body?.clientRef });
  },

  /** V16: what is already on a table - every KOT on its open bill (any
   * waiter's, the guest's or the till's) with its kitchen status, and today's
   * orders still waiting for billing. Dish names and quantities, no money. */
  async tableOrders(body, event) {
    assertRole(event as any, WAITER_SUPPORT_ROLES);
    const tableId = String(body?.tableId ?? "");
    const pool = await getPool();
    const lines = (items: any[]) => (items || []).map((i: any) => ({ name: String(i.name ?? i.itemName ?? ""), qty: Number(i.qty), note: i.note || null }));
    const [kots, waiting] = await Promise.all([
      pool.query(
        `SELECT k.* FROM table_sessions s
           JOIN kitchen_tickets k ON (k.source = 'counter' AND k.source_id LIKE s.id || ':%')
             OR k.id IN (SELECT kitchen_ticket_id FROM qr_orders WHERE table_session_id = s.id)
          WHERE s.table_id = $1 AND s.status = 'open' ORDER BY k.created_at LIMIT 100`, [tableId]),
      pool.query("SELECT * FROM qr_orders WHERE table_id=$1 AND status='NEW' AND date_key=$2 ORDER BY created_at LIMIT 50", [tableId, dateKey(new Date(), RESTAURANT_TZ)]),
    ]);
    return {
      kots: kots.rows.map((k) => ({ kot_no: kitchenTicketRow(k).kot_no, status: k.status, by: k.source === "counter" ? "Counter" : k.ordered_by_username || "Guest QR", items: lines(k.items) })),
      waiting: waiting.rows.map((o) => ({ order_no: o.order_no, by: o.origin === "waiter" ? o.waiter_username : "Guest QR", items: lines(o.items) })),
    };
  },

  /** The caller's own orders today, newest first. Any uid or filter in the
   * body is ignored. */
  async listMyOrders(_body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    const pool = await getPool();
    const rows = (await pool.query(
      `SELECT o.*, f.order_no AS resubmitted_from_no FROM qr_orders o
         LEFT JOIN qr_orders f ON f.public_ref = o.resubmitted_from
        WHERE o.waiter_uid=$1 AND o.date_key=$2 ORDER BY o.created_at DESC LIMIT 200`,
      [caller.uid, dateKey(new Date(), RESTAURANT_TZ)],
    )).rows;
    return { orders: rows.map(waiterOrderView) };
  },

  /** Edit & resubmit: a new order linked to the caller's REJECTED one, which
   * is kept unchanged. At most one resubmission per rejected order. */
  async resubmitOrder(body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    const ref = String(body?.ref ?? "");
    if (!ref) throw unprocessable("ref is required");
    const pool = await getPool();
    const from = (await pool.query("SELECT table_id, status FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2", [ref, caller.uid])).rows[0];
    if (!from) throw notFound();
    if (from.status !== "REJECTED") throw new HttpError(409, "failed-precondition", "Only a rejected order can be resubmitted.");
    return placeOrder(caller, { tableId: from.table_id, items: body?.items, note: body?.note, clientRef: body?.clientRef, resubmittedFrom: ref });
  },

  /** Cancel the caller's own order while it is still pending: nothing has
   * reached the kitchen. One conditional UPDATE, so an accept racing it
   * either wins (409 here) or finds it CANCELLED (409 there). */
  async cancelOrder(body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    const ref = String(body?.ref ?? "");
    if (!ref) throw unprocessable("ref is required");
    const reason = cleanText(body?.reason, MAX_REASON, "The reason");
    let closedTicket: string | null = null;
    /* Pending: cancel freely. Accepted: only with a reason and while the KOT is
       still QUEUED (#10) - its lines come off the bill and the KOT is cancelled.
       Locks: the order, then its ticket, then the table and session (as the
       kitchen's own status change does), so a cook's tap and this queue. */
    const out = await withTransaction(async (client) => {
      const o = (await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2 FOR UPDATE", [ref, caller.uid])).rows[0];
      if (!o) throw notFound();
      let removed: { lines: number; amount: number } | null = null;
      if (o.status === "ACCEPTED") {
        // 409, not 422: it is the order that moved on (a pending cancel racing an accept).
        if (!reason) throw new HttpError(409, "failed-precondition", "This order has been accepted. Give a reason to cancel it.");
        const t = (await client.query("SELECT status FROM kitchen_tickets WHERE id=$1 FOR UPDATE", [o.kitchen_ticket_id])).rows[0];
        if (t?.status !== "QUEUED") throw new HttpError(409, "failed-precondition", "The kitchen has started this order. Ask billing to cancel it.");
        removed = await takeOffTheBill(client, o);
        closedTicket = await cancelKitchenTicketInTx(client, "qr", ref);
      } else if (o.status !== "NEW" || o.kitchen_ticket_id) {
        throw new HttpError(409, "failed-precondition", "This order can no longer be cancelled here. Ask billing to cancel it.");
      }
      await client.query("UPDATE qr_orders SET status='CANCELLED', updated_at=now() WHERE public_ref=$1", [ref]);
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
        action: "waiter_order.cancel", entityType: "qr_order", entityId: ref,
        details: { order_no: o.order_no, table_no: o.table_no, waiter_uid: caller.uid, from: o.status, reason, grand_total: Number(o.grand_total), ...(removed ? { lines_removed: removed.lines, amount_removed: removed.amount } : {}) },
      });
      return { ref, status: "CANCELLED" };
    }, TABLE_TX);
    // Billing's card goes away; the type does not ring. The kitchen drops the ticket.
    await broadcast("live_orders", { type: "qr_order.status", ref, status: "CANCELLED" }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    if (closedTicket) await broadcast("kitchen", { type: "ticket.updated", ticket: { id: closedTicket, status: "CANCELLED" } }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    // The same waiter's other tablets update too.
    await notifyWaiter(caller.uid, "waiter_order.cancelled", ref);
    return out;
  },
});
