/**
 * Staff-side QR order management — Lambda port of
 * firebase/functions/src/callable/qrOrdersAdmin.ts. A cancel is audited and
 * reaches the kitchen (lib/kitchenCancel); other status steps are not audited
 * (matches the Firebase version).
 *
 * Waiter orders (origin='waiter', FEAT-W) are qr_orders rows too, with three
 * differences: accept puts them on the table bill (kitchen.ts), so they are
 * never pushed here by hand; they are never stepped forward here, only
 * cancelled; and cancelling one that is already on the bill takes its lines
 * back off, or refuses. Only billing can REJECT one (rejectQrOrder), and that
 * is the only way into REJECTED.
 *
 * Since 25 Dec 2026 billing also decides a waiter's request to edit or delete
 * an accepted order (order_change_requests, migration 024; waiter.ts files them).
 */
import { dispatch } from "../../lib/callable";
import { HttpError, assertRole } from "../../lib/authz";
import { QR_STATUSES, legalQrTransition, MAX_REASON, BILLING_ROLES } from "../../lib/config";
import { withTransaction } from "../../lib/db";
import { broadcast, notifyWaiter } from "../../lib/broadcastClient";
import { auditInTx } from "../../lib/audit";
import { assertCancellable, cancelKitchenTicketInTx } from "../../lib/kitchenCancel";
import { appendLinesToOpenSession, sessionTotals, lockSessionById, releaseIfIdle, TABLE_TX } from "../../lib/tableSession";
import { cleanText } from "../../lib/cleanText";
import { kitchenTicketRow } from "../../lib/ticketRow";
import { diffOrderLines, orderTotals, type OrderDiff, type OrderLine } from "../../lib/orderChange";

const OPERATIONAL = ["billing", "manager", "admin"] as const;

/** Guest statuses a guest order may be put on the bill from: everything it
 * could be pushed from before, as an allow-list (security R2). */
const GUEST_PUSHABLE = ["NEW", "ACCEPTED", "PREPARING", "READY", "SERVED"];

const requiredReason = (raw: unknown, what: string): string => {
  const r = cleanText(raw, MAX_REASON, "The reason");
  if (!r) throw new HttpError(422, "invalid-argument", `A reason is required to ${what}.`);
  return r;
};

const MOVED = "Part of this order was moved to another table. Change it there.";

/** Under the locks: why an accepted order can no longer take this change, or null. */
function closedBecause(order: any, ticket: any, sess: any): string | null {
  if (order.status === "CANCELLED" || ticket?.status === "CANCELLED") return "Order cancelled";
  if (!ticket || ticket.status === "DONE") return "Already served";
  if (!sess || sess.status !== "open") return "Table already settled";
  if (order.status !== "ACCEPTED") return "Order cancelled";
  return null;
}

/**
 * The table bill after an approved edit: the order's tagged lines rebuilt from
 * the new list, everything else untouched and in place. A part of the order
 * moved to another table is untagged and stays there, so only what is still
 * tagged here can be taken off; asking for more is refused.
 */
function rebuildTagged(items: any[], ref: string, before: OrderLine[], after: OrderLine[]): any[] {
  const isMine = (l: any) => l?.src?.kind === "qr" && l?.src?.ref === ref;
  const sum = (ls: Array<{ itemId: string; qty: number }>) => {
    const m = new Map<string, number>();
    for (const l of ls) m.set(String(l.itemId), (m.get(String(l.itemId)) ?? 0) + Number(l.qty));
    return m;
  };
  const onBill = sum(items.filter(isMine));
  const was = sum(before);
  const now = sum(after);
  const target = new Map<string, number>();
  for (const id of new Set([...onBill.keys(), ...was.keys(), ...now.keys()])) {
    const q = (onBill.get(id) ?? 0) + (now.get(id) ?? 0) - (was.get(id) ?? 0);
    if (q < 0) throw new HttpError(409, "failed-precondition", MOVED);
    if (q > 0) target.set(id, q);
  }
  const rebuilt: any[] = [];
  for (const l of after) {
    const left = target.get(String(l.itemId)) ?? 0;
    const qty = Math.min(left, Number(l.qty));
    if (qty <= 0) continue;
    target.set(String(l.itemId), left - qty);
    rebuilt.push({ ...l, qty, lineTotal: Math.round(Number(l.price) * qty * 100) / 100, src: { kind: "qr", ref } });
  }
  const at = items.findIndex(isMine);
  const rest = items.filter((l) => !isMine(l));
  const cut = at < 0 ? rest.length : items.slice(0, at).filter((l) => !isMine(l)).length;
  return [...rest.slice(0, cut), ...rebuilt, ...rest.slice(cut)];
}

type Decided = { id: string; status: "APPROVED"; order_ref: string; kind: string };

export const handler = dispatch({
  async setQrOrderStatus(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const ref = String(body?.ref ?? "");
    const status = String(body?.status ?? "").toUpperCase();
    if (!ref) throw new HttpError(422, "invalid-argument", "ref is required");
    if (!(QR_STATUSES as readonly string[]).includes(status)) throw new HttpError(422, "invalid-argument", "Unknown status");
    const reasonText = cleanText(body?.reason, MAX_REASON, "The reason");

    let closedTicket: string | null = null;
    let waiterUid: string | null = null;
    const out = await withTransaction(async (client) => {
      const snap = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [ref]);
      if (!snap.rowCount) throw new HttpError(404, "not-found", "Order not found");
      const order = snap.rows[0];
      const from = String(order.status ?? "NEW");
      const isWaiter = order.origin === "waiter";
      if (from === status) return { ref, ...order };
      // A waiter order moves forward only through accept (KOT + table bill) and
      // the kitchen; stepping it here would skip both.
      if (isWaiter && status !== "CANCELLED") {
        throw new HttpError(409, "failed-precondition", "A waiter order moves on through Accept and the kitchen, not here.");
      }
      // A guest order on the bill (SERVED) can still be cancelled with a reason, taking its lines off.
      if (!legalQrTransition(from, status) && !(status === "CANCELLED" && order.pushed_to_bill)) throw new HttpError(409, "failed-precondition", `Cannot move an order from ${from} to ${status}`);

      let removed: { lines: number; amount: number } | null = null;
      if (status === "CANCELLED") {
        assertCancellable(order.kitchen_status);
        if (order.pushed_to_bill) {
          // Food may already be cooking: say why.
          if (!reasonText) throw new HttpError(422, "invalid-argument", "A reason is required to cancel an accepted order.");
          removed = await takeOffTheBill(client, order);
        }
        closedTicket = await cancelKitchenTicketInTx(client, "qr", ref);
      }
      await client.query("UPDATE qr_orders SET status=$2, updated_at=now() WHERE public_ref=$1", [ref, status]);
      if (status === "CANCELLED") {
        waiterUid = isWaiter ? order.waiter_uid : null;
        await auditInTx(client, {
          actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
          action: "qr_order.cancel", entityType: "qr_order", entityId: ref,
          details: {
            order_no: order.order_no, table_no: order.table_no, from, kitchen_status: order.kitchen_status ?? null, grand_total: Number(order.grand_total),
            ...(reasonText ? { reason: reasonText } : {}),
            ...(isWaiter ? { origin: "waiter", waiter_uid: order.waiter_uid } : {}),
            ...(removed ? { lines_removed: removed.lines, amount_removed: removed.amount } : {}),
          },
        });
      }
      const after = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref]);
      return { ref, ...after.rows[0] };
    }, TABLE_TX);
    await broadcast("live_orders", { type: "qr_order.status", ref, status }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    if (closedTicket) {
      await broadcast("kitchen", { type: "ticket.updated", ticket: { id: closedTicket, status: "CANCELLED" } }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    }
    if (waiterUid) await notifyWaiter(waiterUid, "waiter_order.cancelled", ref);
    return out;
  },

  /** Billing turns down a pending waiter order, with a reason the waiter sees.
   * One conditional UPDATE: it cannot overtake an accept (the KOT check), and
   * nothing else can make an order REJECTED (security R3). */
  async rejectQrOrder(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const ref = String(body?.ref ?? "");
    if (!ref) throw new HttpError(422, "invalid-argument", "ref is required");
    const reason = requiredReason(body?.reason, "reject an order");
    const out = await withTransaction(async (client) => {
      const upd = await client.query(
        `UPDATE qr_orders SET status='REJECTED', reject_reason=$2, rejected_by_uid=$3, rejected_at=now(), updated_at=now()
          WHERE public_ref=$1 AND origin='waiter' AND status='NEW' AND kitchen_ticket_id IS NULL
          RETURNING order_no, table_no, waiter_uid, grand_total`,
        [ref, reason, caller.uid],
      );
      if (!upd.rowCount) {
        const exists = (await client.query("SELECT origin FROM qr_orders WHERE public_ref=$1", [ref])).rows[0];
        if (!exists) throw new HttpError(404, "not-found", "Order not found");
        throw new HttpError(409, "failed-precondition", exists.origin === "waiter"
          ? "Only a pending order can be rejected."
          : "A guest order is cancelled, not rejected.");
      }
      const o = upd.rows[0];
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
        action: "qr_order.reject", entityType: "qr_order", entityId: ref,
        details: { order_no: o.order_no, table_no: o.table_no, waiter_uid: o.waiter_uid, from: "NEW", reason, grand_total: Number(o.grand_total) },
      });
      return { ref, status: "REJECTED", waiterUid: o.waiter_uid as string };
    }, TABLE_TX);
    await broadcast("live_orders", { type: "qr_order.status", ref, status: "REJECTED" }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    await notifyWaiter(out.waiterUid, "waiter_order.rejected", ref);
    return { ref: out.ref, status: out.status };
  },

  async pushQrOrderToBill(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const ref = String(body?.ref ?? "");
    if (!ref) throw new HttpError(422, "invalid-argument", "ref is required");

    return withTransaction(async (client) => {
      const orderSnap = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [ref]);
      if (!orderSnap.rowCount) throw new HttpError(404, "not-found", "Order not found");
      const order = orderSnap.rows[0];
      // A waiter order reaches the bill at accept, with its KOT, and only then.
      if (order.origin === "waiter") throw new HttpError(409, "failed-precondition", "A waiter order goes on the table bill when it is accepted.");
      if (order.status === "CANCELLED") throw new HttpError(409, "failed-precondition", "This order is cancelled");
      if (!GUEST_PUSHABLE.includes(order.status)) throw new HttpError(409, "failed-precondition", `A ${order.status} order cannot go on the bill`);
      if (order.pushed_to_bill) throw new HttpError(409, "failed-precondition", "This order is already on the table bill");
      const items: any[] = Array.isArray(order.items) ? order.items : [];
      if (items.length === 0) throw new HttpError(409, "failed-precondition", "This order has no items");

      const { sessionId } = await appendLinesToOpenSession(
        client,
        { tableId: order.table_id, tableNo: order.table_no ?? "", customerName: order.customer_name || "Walk-in", openedByUid: caller.uid },
        // Tagged like a waiter's: a till save cannot drop them, only a reasoned cancel.
        items.map((l) => ({ ...l, src: { kind: "qr", ref } })),
      );
      await client.query("UPDATE qr_orders SET pushed_to_bill=true, table_session_id=$2, status='SERVED', updated_at=now() WHERE public_ref=$1", [ref, sessionId]);
      await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "qr_order.push", entityType: "qr_order", entityId: ref, details: { order_no: order.order_no, table_no: order.table_no, grand_total: Number(order.grand_total) } }); // #73
      const after = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref]);
      return { ref, table_session_id: sessionId, ...after.rows[0] };
    }, TABLE_TX);
  },

  /** Approve a waiter's request to edit or delete an accepted order: the
   * table bill, the order and its KOT change in one transaction. A second
   * approve answers the same. Lock order: the request, the order, the table
   * and session, then the ticket. */
  async approveChangeRequest(body, event) {
    const caller = assertRole(event as any, BILLING_ROLES);
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    type Post = { kind: string; ref: string; waiterUid: string | null; ticket: any };
    // Set inside the transaction; read after it commits (the broadcasts).
    let post = null as Post | null;
    const out = await withTransaction(async (client): Promise<Decided | { autoRejected: string; ref: string; waiterUid: string | null }> => {
      const req = (await client.query("SELECT * FROM order_change_requests WHERE id=$1 FOR UPDATE", [id])).rows[0];
      if (!req) throw new HttpError(404, "not-found", "Request not found");
      if (req.status === "APPROVED") return { id, status: "APPROVED", order_ref: req.order_ref, kind: req.kind };
      if (req.status !== "PENDING") throw new HttpError(409, "failed-precondition", `This request was already ${String(req.status).toLowerCase()}.`);
      const order = (await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [req.order_ref])).rows[0];
      if (!order) throw new HttpError(404, "not-found", "Order not found");
      const sess = order.table_session_id ? await lockSessionById(client, order.table_session_id) : null;
      const ticket = order.kitchen_ticket_id ? (await client.query("SELECT * FROM kitchen_tickets WHERE id=$1 FOR UPDATE", [order.kitchen_ticket_id])).rows[0] : null;
      const decided = { by: caller.uid, name: caller.username || null };
      const auditBase = { order_no: order.order_no, table_no: order.table_no, request_id: id, waiter_uid: order.waiter_uid };

      const closed = closedBecause(order, ticket, sess);
      if (closed) {
        // Too late for this change: the request is closed, and billing and the waiter are told why.
        await client.query(
          "UPDATE order_change_requests SET status='REJECTED', decision_note=$2, decided_by_uid=$3, decided_by_username=$4, decided_at=now() WHERE id=$1",
          [id, closed, decided.by, decided.name],
        );
        await auditInTx(client, {
          actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
          action: req.kind === "edit" ? "waiter_order.edit_rejected" : "waiter_order.delete_rejected",
          entityType: "qr_order", entityId: order.public_ref, details: { ...auditBase, reason: closed, automatic: true },
        });
        return { autoRejected: closed, ref: order.public_ref, waiterUid: order.waiter_uid ?? null };
      }

      let diff: OrderDiff | null = null;
      let ticketAfter: any = null;
      if (req.kind === "edit") {
        const before: OrderLine[] = order.items || [];
        const after: OrderLine[] = req.items || [];
        diff = diffOrderLines(before, after);
        const items = rebuildTagged(Array.isArray(sess.items) ? sess.items : [], order.public_ref, before, after);
        const st = sessionTotals(items);
        await client.query("UPDATE table_sessions SET items=$2, subtotal=$3, tax=$4, grand_total=$5 WHERE id=$1", [sess.id, JSON.stringify(items), st.subtotal, st.tax, st.grandTotal]);
        const ot = orderTotals(after);
        // New food on a ticket already READY must be cooked: back to PREPARING.
        const back = diff.added.length > 0 && ticket.status === "READY";
        await client.query(
          `UPDATE qr_orders SET items=$2, subtotal=$3, tax=$4, grand_total=$5, updated_at=now()${back ? ", kitchen_status='PREPARING'" : ""} WHERE public_ref=$1`,
          [order.public_ref, JSON.stringify(after), ot.subtotal, ot.tax, ot.grandTotal],
        );
        const kitchenItems = after.map((l) => ({ name: l.itemName, kind: l.kind || "food", qty: Number(l.qty) || 0, note: l.note ?? "", rate: Number(l.price) || 0 }));
        ticketAfter = (await client.query(
          `UPDATE kitchen_tickets SET items=$2, edited_at=now(), edit_changes=$3, edit_seen_at=NULL, edit_printed_at=NULL, updated_at=now()
             ${back ? ", status='PREPARING', ready_at=NULL" : ""} WHERE id=$1 RETURNING *`,
          [ticket.id, JSON.stringify(kitchenItems), JSON.stringify(diff)],
        )).rows[0];
      } else {
        assertCancellable(ticket.status);
        await takeOffTheBill(client, order);
        await cancelKitchenTicketInTx(client, "qr", order.public_ref);
        await client.query("UPDATE qr_orders SET status='CANCELLED', updated_at=now() WHERE public_ref=$1", [order.public_ref]);
      }
      await client.query(
        "UPDATE order_change_requests SET status='APPROVED', decided_by_uid=$2, decided_by_username=$3, decided_at=now() WHERE id=$1",
        [id, decided.by, decided.name],
      );
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
        action: req.kind === "edit" ? "waiter_order.edit_approved" : "waiter_order.delete_approved",
        entityType: "qr_order", entityId: order.public_ref,
        details: { ...auditBase, ...(diff ? { diff } : { reason: req.reason, grand_total: Number(order.grand_total) }) },
      });
      post = { kind: req.kind, ref: order.public_ref, waiterUid: order.waiter_uid ?? null, ticket: ticketAfter ?? { id: ticket.id } };
      return { id, status: "APPROVED", order_ref: order.public_ref, kind: req.kind };
    }, TABLE_TX);

    const log = (e: unknown) => console.error("broadcast failed (non-fatal)", e);
    if ("autoRejected" in out) {
      await broadcast("live_orders", { type: "qr_order.status", ref: out.ref }).catch(log);
      await notifyWaiter(out.waiterUid, "waiter_order.status", out.ref);
      throw new HttpError(409, "failed-precondition", `${out.autoRejected}. This request was turned down and the waiter has been told.`);
    }
    const p = post;
    if (p) {
      if (p.kind === "edit") await broadcast("kitchen", { type: "ticket.edited", ref: id, ticket: kitchenTicketRow(p.ticket) }).catch(log);
      else await broadcast("kitchen", { type: "ticket.updated", ticket: { id: p.ticket.id, status: "CANCELLED" } }).catch(log);
      await broadcast("live_orders", { type: "qr_order.status", ref: p.ref, ...(p.kind === "delete" ? { status: "CANCELLED" } : {}) }).catch(log);
      await notifyWaiter(p.waiterUid, "waiter_order.status", p.ref);
    }
    return out;
  },

  /** Turn down a waiter's request, with a reason the waiter sees. */
  async rejectChangeRequest(body, event) {
    const caller = assertRole(event as any, BILLING_ROLES);
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const reason = requiredReason(body?.reason, "turn down a request");
    const out = await withTransaction(async (client) => {
      const req = (await client.query("SELECT * FROM order_change_requests WHERE id=$1 FOR UPDATE", [id])).rows[0];
      if (!req) throw new HttpError(404, "not-found", "Request not found");
      if (req.status === "REJECTED") return { changed: false, ref: req.order_ref, waiterUid: null };
      if (req.status !== "PENDING") throw new HttpError(409, "failed-precondition", `This request was already ${String(req.status).toLowerCase()}.`);
      await client.query(
        "UPDATE order_change_requests SET status='REJECTED', decision_note=$2, decided_by_uid=$3, decided_by_username=$4, decided_at=now() WHERE id=$1",
        [id, reason, caller.uid, caller.username || null],
      );
      const o = (await client.query("SELECT order_no, table_no, waiter_uid FROM qr_orders WHERE public_ref=$1", [req.order_ref])).rows[0];
      await auditInTx(client, {
        actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
        action: req.kind === "edit" ? "waiter_order.edit_rejected" : "waiter_order.delete_rejected",
        entityType: "qr_order", entityId: req.order_ref,
        details: { order_no: o?.order_no ?? null, table_no: o?.table_no ?? null, request_id: id, reason },
      });
      return { changed: true, ref: req.order_ref as string, waiterUid: (o?.waiter_uid ?? null) as string | null };
    }, TABLE_TX);
    if (out.changed) {
      await broadcast("live_orders", { type: "qr_order.status", ref: out.ref }).catch((e) => console.error("broadcast failed (non-fatal)", e));
      await notifyWaiter(out.waiterUid, "waiter_order.status", out.ref);
    }
    return { id, status: "REJECTED" };
  },
});

/**
 * Take a cancelled order's lines back off its open table bill, in the cancel's
 * transaction: whatever still carries its tag comes off (a part moved to
 * another table went untagged and stays billed there, #40); a settled bill
 * -> 409: void the bill.
 * The session row is locked, so a settle racing this waits or wins cleanly.
 */
export async function takeOffTheBill(client: any, order: any): Promise<{ lines: number; amount: number }> {
  // The order is already locked; then the table, then the session (the one lock order).
  const sess = order.table_session_id ? await lockSessionById(client, order.table_session_id) : null;
  if (!sess || sess.status !== "open") {
    throw new HttpError(409, "failed-precondition", "This order is already on a settled bill. A manager can void that bill.");
  }
  const items: any[] = Array.isArray(sess.items) ? sess.items : [];
  const mine = items.filter((l) => l?.src?.kind === "qr" && l?.src?.ref === order.public_ref);
  const rest = items.filter((l) => !(l?.src?.kind === "qr" && l?.src?.ref === order.public_ref));
  if (mine.length) {
    const t = sessionTotals(rest);
    await client.query("UPDATE table_sessions SET items=$2, subtotal=$3, tax=$4, grand_total=$5 WHERE id=$1",
      [sess.id, JSON.stringify(rest), t.subtotal, t.tax, t.grandTotal]);
  }
  // #29: the last order off an empty bill frees the table there and then.
  await releaseIfIdle(client, { ...sess, items: rest }, order.public_ref);
  return { lines: mine.length, amount: mine.length ? sessionTotals(mine).grandTotal : 0 };
}
