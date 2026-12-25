/**
 * The waiter tablet (FEAT-W, docs/features/WAITER_ORDERING_PLAN.md).
 *
 * A waiter order IS a qr_orders row with origin='waiter': it rings reception's
 * Live Orders board like a guest order, is accepted through the same
 * kitchen.acceptOrderToKitchen (which also puts it on the table bill), and is
 * priced and offered by the same lib/qrLines. This module only adds what a
 * signed-in waiter needs on top: their tables, the menu, placing an order,
 * their own orders, cancelling a pending one, and resubmitting a rejected one.
 * Since 25 Dec 2026 a waiter also edits a pending order in place, and asks
 * billing (order_change_requests, migration 024) to edit or delete one that
 * has been accepted, until its food is served.
 *
 * Ownership is always part of the SQL (waiter_uid = the caller), never a
 * filter after the fetch, and another waiter's order answers 404 - the same as
 * one that does not exist.
 */
import { createHash, randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { dispatch } from "../../lib/callable";
import { assertRole, HttpError, type Caller } from "../../lib/authz";
import { WAITER_ROLES, WAITER_SUPPORT_ROLES, MAX_QR_LINES, MAX_QR_LINE_QTY, MAX_WAITER_ORDER_NOTE, MAX_REASON, RESTAURANT_TZ } from "../../lib/config";
import { dateKey, round2 } from "../../lib/money";
import { getPool, withTransaction } from "../../lib/db";
import { peekCounter, commitCounter } from "../../lib/counters";
import { broadcast, notifyWaiter } from "../../lib/broadcastClient";
import { auditInTx } from "../../lib/audit";
import { buildQrMenu, cleanLineNote, priceQrLines, QrLineError, type QrLine } from "../../lib/qrLines";
import { diffOrderLines, isNoChange, keepOriginalPrices, orderTotals, type OrderDiff, type OrderLine } from "../../lib/orderChange";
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

const iso = (t: unknown) => (t ? new Date(t as string).toISOString() : null);

/** What the tablet shows for one of its orders. Money is the waiter's own
 * order total (they quote it to the table); nothing about the table bill.
 * `requests` are the order's order_change_requests rows, if any. */
export function waiterOrderView(r: any, requests: any[] = []) {
  const pending = requests.find((q) => q.status === "PENDING");
  const decided = requests
    .filter((q) => q.status === "APPROVED" || q.status === "REJECTED")
    .sort((a, b) => new Date(b.decided_at).getTime() - new Date(a.decided_at).getTime())[0];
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
    edited: !!r.edited_at,
    pending_request: pending ? { id: pending.id, kind: pending.kind, requested_at: iso(pending.requested_at) } : null,
    last_decision: decided ? { kind: decided.kind, status: decided.status, note: decided.decision_note ?? null, at: iso(decided.decided_at) } : null,
  };
}

/** The order_change_requests of these orders, by order ref: one query, not one per order. */
async function requestsByOrder(db: { query: PoolClient["query"] }, refs: string[]): Promise<Map<string, any[]>> {
  const out = new Map<string, any[]>();
  if (!refs.length) return out;
  const rows = (await db.query("SELECT * FROM order_change_requests WHERE order_ref = ANY($1::text[]) ORDER BY requested_at", [refs])).rows;
  for (const r of rows) out.set(r.order_ref, [...(out.get(r.order_ref) ?? []), r]);
  return out;
}

/** More than the tracked stock of a dish (a sold-out one is refused when priced). */
async function assertInStock(db: { query: PoolClient["query"] }, wanted: Map<string, number>): Promise<void> {
  if (!wanted.size) return;
  const stock = (await db.query("SELECT id, name, stock_qty FROM catalog WHERE id = ANY($1::text[])", [[...wanted.keys()]])).rows;
  for (const s of stock) {
    if (s.stock_qty !== null && Number(s.stock_qty) < (wanted.get(s.id) ?? 0)) {
      throw unprocessable(`Only ${Number(s.stock_qty)} ${s.name} left. Please lower the quantity.`);
    }
  }
}

const qtyById = (lines: Array<{ itemId: string; qty: number }>) => {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l.itemId, (m.get(l.itemId) ?? 0) + Number(l.qty));
  return m;
};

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
  await assertInStock(pool, qtyById(priced.lines));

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

/* ── 25 Dec 2026: editing and deleting an order ─────────────────────── */

const SERVED = "This order has been served. Ask billing to change the bill.";
const WAITING = "An edit or delete for this order is already waiting for billing.";
const MOVED_ON = "This order just changed. Check it and try again.";
const conflict = (message: string) => new HttpError(409, "failed-precondition", message);

/** Shared input checks for an edited item list (as placeOrder's). */
function editedItems(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) throw unprocessable("items must be a list.");
  if (raw.length === 0) throw unprocessable("To remove everything, delete the order instead.");
  if (raw.length > MAX_QR_LINES) throw unprocessable(`An order can have at most ${MAX_QR_LINES} different items.`);
  if (raw.some((r: any) => typeof r?.qty !== "number")) throw unprocessable("Each quantity must be a whole number.");
  return raw;
}

function clientRefOf(raw: unknown): string {
  const clientRef = String(raw ?? "").trim();
  if (!CLIENT_REF_RE.test(clientRef)) throw unprocessable("clientRef is required (22-128 letters, digits, - or _).");
  return clientRef;
}

/**
 * Price an edited item list against the order it edits. A dish already on the
 * order keeps its line (name, kind, price and tax rate as ordered) with the new
 * quantity and note, so a dish that has since sold out or left the menu can
 * still be lowered or removed. A new dish is priced from the menu as a new
 * order is. Only a quantity that goes UP must be available.
 */
async function priceEdit(db: { query: PoolClient["query"] }, current: OrderLine[], raw: unknown[]): Promise<OrderLine[]> {
  const first = new Map<string, OrderLine>();
  for (const l of current) if (!first.has(l.itemId)) first.set(l.itemId, l);
  const isKept = (r: any) => first.has(String(r?.id ?? ""));
  const out: OrderLine[] = [];
  try {
    const fresh = raw.some((r) => !isKept(r)) ? (await priceQrLines(db as any, raw.filter((r) => !isKept(r)), { notes: true })).lines : [];
    let k = 0;
    for (const r of raw as any[]) {
      if (!isKept(r)) { out.push(fresh[k++] as QrLine as OrderLine); continue; }
      const qty = Number(r.qty);
      if (!Number.isInteger(qty)) throw new QrLineError("That order contains an invalid item.");
      if (qty <= 0 || qty > MAX_QR_LINE_QTY) throw new QrLineError(`Quantity must be between 1 and ${MAX_QR_LINE_QTY}.`);
      const { note: _old, ...base } = first.get(String(r.id))!;
      const note = cleanLineNote(r.note);
      out.push({ ...base, qty, lineTotal: round2(Number(base.price) * qty), ...(note ? { note } : {}) });
    }
  } catch (e) {
    if (e instanceof QrLineError) throw unprocessable(e.message);
    throw e;
  }
  // A dish whose quantity goes up must still be on the menu and in stock.
  const before = qtyById(current);
  const up = new Map([...qtyById(out)].filter(([id, q]) => q > (before.get(id) ?? 0)));
  const keptUp = [...up.keys()].filter((id) => first.has(id));
  if (keptUp.length) {
    const gone = (await db.query("SELECT name FROM catalog WHERE id = ANY($1::text[]) AND status <> 'active'", [keptUp])).rows[0];
    if (gone) throw unprocessable(`${gone.name} is no longer on the menu. You can keep or lower its quantity.`);
  }
  await assertInStock(db, up);
  return keepOriginalPrices(current, out);
}

/** Under the order's row lock: may this accepted order still be changed through billing? */
async function assertRequestable(client: PoolClient, o: any): Promise<void> {
  if (o.status === "NEW" && !o.kitchen_ticket_id) throw conflict("This order is still pending. Change it directly.");
  if (o.status !== "ACCEPTED" || !o.kitchen_ticket_id) throw conflict("This order can no longer be changed.");
  const t = (await client.query("SELECT status FROM kitchen_tickets WHERE id=$1", [o.kitchen_ticket_id])).rows[0];
  if (!t || t.status === "DONE") throw conflict(SERVED);
  if (t.status === "CANCELLED") throw conflict("This order has been cancelled.");
  const s = o.table_session_id ? (await client.query("SELECT status FROM table_sessions WHERE id=$1", [o.table_session_id])).rows[0] : null;
  if (!s || s.status !== "open") throw conflict("This table's bill has been settled. Ask billing to change it.");
  if ((await client.query("SELECT 1 FROM order_change_requests WHERE order_ref=$1 AND status='PENDING'", [o.public_ref])).rowCount) throw conflict(WAITING);
}

/** The order as the tablet shows it, with its requests. */
async function viewOf(db: { query: PoolClient["query"] }, ref: string) {
  const row = (await db.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref])).rows[0];
  return waiterOrderView(row, (await requestsByOrder(db, [ref])).get(ref) ?? []);
}

/** A resend of a request already made with this key: its result again, or a refusal. */
async function replayRequest(retryKey: string, caller: Caller, ref: string, kind: "edit" | "delete") {
  const pool = await getPool();
  const prior = (await pool.query("SELECT * FROM order_change_requests WHERE retry_key=$1", [retryKey])).rows[0];
  if (!prior) return null;
  if (prior.order_ref !== ref || prior.requested_by_uid !== caller.uid || prior.kind !== kind) {
    throw new HttpError(409, "already-exists", "This request was already sent with different details. Check My orders.");
  }
  return { mode: "requested" as const, order: await viewOf(pool, ref), deduplicated: true };
}

/** Insert one PENDING request for an accepted order, under its row lock. */
async function fileRequest(
  caller: Caller,
  o: any,
  req: { kind: "edit" | "delete"; items: OrderLine[] | null; reason: string | null; retryKey: string; audit: Record<string, unknown> },
): Promise<string> {
  const ref = o.public_ref as string;
  let id: string;
  try {
    id = await withTransaction(async (client) => {
      const cur = (await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2 FOR UPDATE", [ref, caller.uid])).rows[0];
      if (!cur) throw notFound();
      await assertRequestable(client, cur);
      if (JSON.stringify(cur.items) !== JSON.stringify(o.items)) throw conflict(MOVED_ON);
      const row = (await client.query(
        `INSERT INTO order_change_requests (order_ref, kind, items, reason, requested_by_uid, requested_by_username, retry_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [ref, req.kind, req.items ? JSON.stringify(req.items) : null, req.reason, caller.uid, caller.username || null, req.retryKey],
      )).rows[0];
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
        action: req.kind === "edit" ? "waiter_order.edit_requested" : "waiter_order.delete_requested",
        entityType: "qr_order", entityId: ref,
        details: { order_no: cur.order_no, table_no: cur.table_no, request_id: row.id, ...req.audit },
      });
      return row.id as string;
    }, TABLE_TX);
  } catch (e: any) {
    const c = String(e?.constraint ?? "");
    if (e?.code === "23505" && c.includes("one_pending")) throw conflict(WAITING);
    if (e?.code === "23505" && c.includes("retry_key")) {
      const again = await replayRequest(req.retryKey, caller, ref, req.kind);
      if (again) return again.order.pending_request?.id ?? "";
    }
    throw e;
  }
  // Billing's board rings with the request; the ref is the request, so each one rings once.
  await broadcast("live_orders", { type: "qr_order.change_requested", ref: id }).catch((e) => console.error("broadcast failed (non-fatal)", e));
  await notifyWaiter(caller.uid, "waiter_order.change_requested", ref);
  return id;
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
    const reqs = await requestsByOrder(pool, rows.map((r) => r.public_ref));
    return { orders: rows.map((r) => waiterOrderView(r, reqs.get(r.public_ref) ?? [])) };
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

  /** Edit the caller's own order. Pending (billing has not acted): the order is
   * changed in place. Accepted, until served: a request goes to billing, and
   * nothing changes until billing approves it (qrOrdersAdmin). */
  async editOrder(body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    const ref = String(body?.ref ?? "");
    if (!ref) throw unprocessable("ref is required");
    const clientRef = clientRefOf(body?.clientRef);
    const raw = editedItems(body?.items);
    const note = body?.note === undefined ? undefined : cleanText(body.note, MAX_WAITER_ORDER_NOTE, "The order note");
    const retryKey = `w:${caller.uid}:${clientRef}`;
    const pool = await getPool();
    const o = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2", [ref, caller.uid])).rows[0];
    if (!o) throw notFound();
    const replayed = await replayRequest(retryKey, caller, ref, "edit");
    if (replayed) return replayed;
    const current: OrderLine[] = o.items || [];
    const lines = await priceEdit(pool, current, raw);
    const diff: OrderDiff = diffOrderLines(current, lines);
    const totals = orderTotals(lines);

    if (o.status === "NEW" && !o.kitchen_ticket_id) {
      const sameLines = JSON.stringify(lines.map((l) => [l.itemId, l.qty, l.note ?? null])) === JSON.stringify(current.map((l) => [l.itemId, Number(l.qty), l.note ?? null]));
      if (sameLines && (note === undefined || note === (o.note ?? null))) {
        // A resend of an edit that already landed answers as it did.
        const done = (await pool.query(
          "SELECT 1 FROM audit_log WHERE action='waiter_order.edit' AND entity_id=$1 AND details->>'retry_key'=$2 AND created_at > now() - interval '2 days' LIMIT 1",
          [ref, retryKey],
        )).rowCount;
        if (done) return { mode: "edited" as const, order: await viewOf(pool, ref), deduplicated: true };
        throw unprocessable("No changes to send.");
      }
      const row = await withTransaction(async (client) => {
        const cur = (await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2 FOR UPDATE", [ref, caller.uid])).rows[0];
        if (!cur) throw notFound();
        // Billing accepted it a moment ago: the edit did not land.
        if (cur.status === "ACCEPTED" || cur.kitchen_ticket_id) throw conflict("Billing just accepted this order. Send an edit request instead.");
        if (cur.status !== "NEW") throw conflict("This order can no longer be edited.");
        if (JSON.stringify(cur.items) !== JSON.stringify(o.items)) throw conflict(MOVED_ON);
        const upd = (await client.query(
          `UPDATE qr_orders SET items=$2, subtotal=$3, tax=$4, grand_total=$5, note=$6, edited_at=now(), updated_at=now()
            WHERE public_ref=$1 RETURNING *`,
          [ref, JSON.stringify(lines), totals.subtotal, totals.tax, totals.grandTotal, note === undefined ? cur.note : note],
        )).rows[0];
        await auditInTx(client, {
          actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
          action: "waiter_order.edit", entityType: "qr_order", entityId: ref,
          details: { order_no: cur.order_no, table_no: cur.table_no, diff, retry_key: retryKey, grand_total_before: Number(cur.grand_total), grand_total: totals.grandTotal },
        });
        return upd;
      }, TABLE_TX);
      // Billing's card updates and rings; the ref carries the edit's time so each edit rings once.
      await broadcast("live_orders", { type: "qr_order.edited", ref: `${ref}:${new Date(row.edited_at).getTime()}` }).catch((e) => console.error("broadcast failed (non-fatal)", e));
      await notifyWaiter(caller.uid, "waiter_order.edited", ref);
      return { mode: "edited" as const, order: waiterOrderView(row, (await requestsByOrder(pool, [ref])).get(ref) ?? []) };
    }

    if (isNoChange(diff)) throw unprocessable("No changes to send.");
    await fileRequest(caller, o, {
      kind: "edit", items: lines, reason: null, retryKey,
      audit: { diff, grand_total_before: Number(o.grand_total), grand_total: totals.grandTotal },
    });
    return { mode: "requested" as const, order: await viewOf(pool, ref) };
  },

  /** Ask billing to delete the caller's own accepted order, with a reason. */
  async requestDelete(body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    const ref = String(body?.ref ?? "");
    if (!ref) throw unprocessable("ref is required");
    const clientRef = clientRefOf(body?.clientRef);
    const reason = cleanText(body?.reason, MAX_REASON, "The reason");
    const pool = await getPool();
    const o = (await pool.query("SELECT * FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2", [ref, caller.uid])).rows[0];
    if (!o) throw notFound();
    if (!reason) throw unprocessable("Give a reason for deleting this order.");
    const retryKey = `w:${caller.uid}:${clientRef}`;
    const replayed = await replayRequest(retryKey, caller, ref, "delete");
    if (replayed) return replayed;
    await fileRequest(caller, o, { kind: "delete", items: null, reason, retryKey, audit: { reason, grand_total: Number(o.grand_total) } });
    return { mode: "requested" as const, order: await viewOf(pool, ref) };
  },

  /** Take back the caller's own request while billing has not decided it. */
  async withdrawRequest(body, event) {
    const caller = assertRole(event as any, WAITER_ROLES);
    const ref = String(body?.ref ?? "");
    if (!ref) throw unprocessable("ref is required");
    const pool = await getPool();
    const o = (await pool.query("SELECT order_no, table_no FROM qr_orders WHERE public_ref=$1 AND waiter_uid=$2", [ref, caller.uid])).rows[0];
    if (!o) throw notFound();
    await withTransaction(async (client) => {
      const r = (await client.query(
        `UPDATE order_change_requests SET status='WITHDRAWN', decided_at=now(), decided_by_uid=$2, decided_by_username=$3
          WHERE order_ref=$1 AND status='PENDING' AND requested_by_uid=$2 RETURNING id, kind`,
        [ref, caller.uid, caller.username || null],
      )).rows[0];
      if (!r) throw conflict("Nothing is waiting for billing on this order.");
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
        action: "waiter_order.change_withdrawn", entityType: "qr_order", entityId: ref,
        details: { order_no: o.order_no, table_no: o.table_no, request_id: r.id, kind: r.kind },
      });
    }, TABLE_TX);
    // Billing's request card goes away; the type does not ring.
    await broadcast("live_orders", { type: "qr_order.status", ref }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    await notifyWaiter(caller.uid, "waiter_order.change_withdrawn", ref);
    return { ok: true };
  },
});
