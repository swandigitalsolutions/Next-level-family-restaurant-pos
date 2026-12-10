/**
 * #75: a QR order still NEW ORDER_ESCALATE_MIN minutes after it was placed is
 * escalated to the manager. The server sweeps on a timer; each sweep covers
 * (since, now], so every order crosses the line in exactly one sweep. A
 * screen that was offline then reads it back on reconnect (qrAdminOrders).
 */
import { broadcast } from "./broadcastClient";
import { ORDER_ESCALATE_MIN } from "./config";
import type { Pool } from "./monthReport";

export async function escalateDue(pool: Pool, since: Date, now: Date): Promise<void> {
  const { rows } = await pool.query(
    `SELECT public_ref FROM qr_orders
      WHERE status = 'NEW' AND created_at + make_interval(mins => $1) > $2 AND created_at + make_interval(mins => $1) <= $3
      ORDER BY created_at`,
    [ORDER_ESCALATE_MIN, since, now],
  );
  for (const r of rows) await broadcast("escalation", { type: "qr_order.escalated", ref: r.public_ref }).catch((e) => console.error("escalation broadcast failed (non-fatal)", e));
}
