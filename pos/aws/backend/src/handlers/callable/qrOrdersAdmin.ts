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
 */
import { dispatch } from "../../lib/callable";
import { HttpError, assertRole } from "../../lib/authz";
import { QR_STATUSES, legalQrTransition, MAX_REASON } from "../../lib/config";
import { withTransaction } from "../../lib/db";
import { broadcast, notifyWaiter } from "../../lib/broadcastClient";
import { auditInTx } from "../../lib/audit";
import { assertCancellable, cancelKitchenTicketInTx } from "../../lib/kitchenCancel";
import { appendLinesToOpenSession, sessionTotals, lockSessionById, TABLE_TX } from "../../lib/tableSession";
import { cleanText } from "../../lib/cleanText";

const OPERATIONAL = ["billing", "manager", "admin"] as const;

/** Guest statuses a guest order may be put on the bill from: everything it
 * could be pushed from before, as an allow-list (security R2). */
const GUEST_PUSHABLE = ["NEW", "ACCEPTED", "PREPARING", "READY", "SERVED"];

/** Is this session line exactly the order line it was added as? */
const sameLine = (a: any, b: any) =>
  String(a?.itemId ?? "") === String(b?.itemId ?? "") && Number(a?.qty) === Number(b?.qty) &&
  Number(a?.price) === Number(b?.price) && Number(a?.lineTotal) === Number(b?.lineTotal);

const requiredReason = (raw: unknown, what: string): string => {
  const r = cleanText(raw, MAX_REASON, "The reason");
  if (!r) throw new HttpError(422, "invalid-argument", `A reason is required to ${what}.`);
  return r;
};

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
      if (!legalQrTransition(from, status)) throw new HttpError(409, "failed-precondition", `Cannot move an order from ${from} to ${status}`);

      let removed: { lines: number; amount: number } | null = null;
      if (status === "CANCELLED") {
        assertCancellable(order.kitchen_status);
        if (isWaiter && order.pushed_to_bill) {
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
        items,
      );
      await client.query("UPDATE qr_orders SET pushed_to_bill=true, table_session_id=$2, status='SERVED', updated_at=now() WHERE public_ref=$1", [ref, sessionId]);
      const after = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref]);
      return { ref, table_session_id: sessionId, ...after.rows[0] };
    }, TABLE_TX);
  },
});

/**
 * Take a cancelled waiter order's lines back off its open table bill, in the
 * cancel's transaction (approved rule, WAITER_ORDERING_PLAN.md):
 *   all of its tagged lines still there exactly as added -> remove them;
 *   none left (the till already took them off)           -> remove nothing;
 *   some left, or edited                                  -> 409, change nothing;
 *   the bill already settled                              -> 409: void the bill.
 * The session row is locked, so a settle racing this waits or wins cleanly.
 */
async function takeOffTheBill(client: any, order: any): Promise<{ lines: number; amount: number }> {
  // The order is already locked; then the table, then the session (the one lock order).
  const sess = order.table_session_id ? await lockSessionById(client, order.table_session_id) : null;
  if (!sess || sess.status !== "open") {
    throw new HttpError(409, "failed-precondition", "This order is already on a settled bill. A manager can void that bill.");
  }
  const items: any[] = Array.isArray(sess.items) ? sess.items : [];
  const mine = items.filter((l) => l?.src?.kind === "qr" && l?.src?.ref === order.public_ref);
  if (mine.length === 0) return { lines: 0, amount: 0 };
  const added: any[] = Array.isArray(order.items) ? order.items : [];
  if (mine.length !== added.length || !mine.every((l, i) => sameLine(l, added[i]))) {
    throw new HttpError(409, "failed-precondition", "The table bill has been changed since this order was added. Remove its items on the table bill, then cancel.");
  }
  const rest = items.filter((l) => !(l?.src?.kind === "qr" && l?.src?.ref === order.public_ref));
  const t = sessionTotals(rest);
  await client.query("UPDATE table_sessions SET items=$2, subtotal=$3, tax=$4, grand_total=$5 WHERE id=$1",
    [sess.id, JSON.stringify(rest), t.subtotal, t.tax, t.grandTotal]);
  return { lines: mine.length, amount: sessionTotals(mine).grandTotal };
}
