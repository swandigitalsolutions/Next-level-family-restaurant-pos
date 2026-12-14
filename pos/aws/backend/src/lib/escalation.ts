/**
 * #75: a QR order still NEW ORDER_ESCALATE_MIN minutes after it was placed is
 * escalated to the manager. The server sweeps on a timer. Each sweep claims the
 * due orders it has not escalated yet (escalated_at IS NULL) in one UPDATE, so
 * an order that came due while the server was down is still escalated, and two
 * sweeps (or two servers) never escalate it twice. A screen that was offline
 * reads it back on reconnect (qrAdminOrders).
 */
import { broadcast } from "./broadcastClient";
import { ORDER_ESCALATE_MIN } from "./config";
import type { Pool } from "./monthReport";

export async function escalateDue(pool: Pool): Promise<void> {
  const { rows } = await pool.query(
    `UPDATE qr_orders SET escalated_at = now()
      WHERE status = 'NEW' AND escalated_at IS NULL AND created_at <= now() - make_interval(mins => $1)
      RETURNING public_ref`,
    [ORDER_ESCALATE_MIN],
  );
  for (const r of rows) await broadcast("escalation", { type: "qr_order.escalated", ref: r.public_ref }).catch((e) => console.error("escalation broadcast failed (non-fatal)", e));
}
