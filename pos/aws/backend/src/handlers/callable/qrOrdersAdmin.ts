/**
 * Staff-side QR order management — Lambda port of
 * firebase/functions/src/callable/qrOrdersAdmin.ts. A cancel is audited and
 * reaches the kitchen (lib/kitchenCancel); other status steps are not audited
 * (matches the Firebase version).
 */
import { dispatch } from "../../lib/callable";
import { HttpError, assertRole } from "../../lib/authz";
import { QR_STATUSES, legalQrTransition } from "../../lib/config";
import { withTransaction } from "../../lib/db";
import { broadcast } from "../../lib/broadcastClient";
import { auditInTx } from "../../lib/audit";
import { assertCancellable, cancelKitchenTicketInTx } from "../../lib/kitchenCancel";
import { appendLinesToOpenSession } from "../../lib/tableSession";

const OPERATIONAL = ["billing", "manager", "admin"] as const;


export const handler = dispatch({
  async setQrOrderStatus(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const ref = String(body?.ref ?? "");
    const status = String(body?.status ?? "").toUpperCase();
    if (!ref) throw new HttpError(422, "invalid-argument", "ref is required");
    if (!(QR_STATUSES as readonly string[]).includes(status)) throw new HttpError(422, "invalid-argument", "Unknown status");

    let closedTicket: string | null = null;
    const out = await withTransaction(async (client) => {
      const snap = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [ref]);
      if (!snap.rowCount) throw new HttpError(404, "not-found", "Order not found");
      const order = snap.rows[0];
      const from = String(order.status ?? "NEW");
      if (from === status) return { ref, ...order };
      if (!legalQrTransition(from, status)) throw new HttpError(409, "failed-precondition", `Cannot move an order from ${from} to ${status}`);
      if (status === "CANCELLED") {
        assertCancellable(order.kitchen_status);
        closedTicket = await cancelKitchenTicketInTx(client, "qr", ref);
      }
      await client.query("UPDATE qr_orders SET status=$2, updated_at=now() WHERE public_ref=$1", [ref, status]);
      if (status === "CANCELLED") {
        await auditInTx(client, {
          actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role,
          action: "qr_order.cancel", entityType: "qr_order", entityId: ref,
          details: { order_no: order.order_no, table_no: order.table_no, from, kitchen_status: order.kitchen_status ?? null, grand_total: Number(order.grand_total) },
        });
      }
      const after = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1", [ref]);
      return { ref, ...after.rows[0] };
    });
    await broadcast("live_orders", { type: "qr_order.status", ref, status }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    if (closedTicket) {
      await broadcast("kitchen", { type: "ticket.updated", ticket: { id: closedTicket, status: "CANCELLED" } }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    }
    return out;
  },

  async pushQrOrderToBill(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const ref = String(body?.ref ?? "");
    if (!ref) throw new HttpError(422, "invalid-argument", "ref is required");

    return withTransaction(async (client) => {
      const orderSnap = await client.query("SELECT * FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [ref]);
      if (!orderSnap.rowCount) throw new HttpError(404, "not-found", "Order not found");
      const order = orderSnap.rows[0];
      if (order.status === "CANCELLED") throw new HttpError(409, "failed-precondition", "This order is cancelled");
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
    });
  },
});
