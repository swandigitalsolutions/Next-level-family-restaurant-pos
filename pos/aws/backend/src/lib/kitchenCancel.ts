/**
 * What cancelling an accepted order does to the kitchen.
 *
 * Reception could cancel a QR or website order after sending it to the
 * kitchen, and only the order changed: its ticket stayed on the kitchen screen
 * and the cooks kept making it. And an order the kitchen had already handed
 * over could still be cancelled, after which it could never be put on a bill —
 * food served and not charged, with nothing in the audit log to say who did it.
 *
 * Both channels go through here, inside the cancel's own transaction:
 *   - refuse once the kitchen has handed the food over (ticket DONE);
 *   - otherwise close the live ticket as CANCELLED (migration 006), so it
 *     leaves every kitchen screen, and mirror that onto the order.
 * The caller broadcasts the returned ticket on the "kitchen" channel after the
 * transaction commits.
 */
import type { PoolClient } from "pg";
import { HttpError } from "./authz";

export type OrderSource = "qr" | "website";

/** Throws when the food has already been handed over. Call before cancelling. */
export function assertCancellable(kitchenStatus: unknown): void {
  if (String(kitchenStatus ?? "").toUpperCase() === "DONE") {
    throw new HttpError(
      409,
      "failed-precondition",
      "The kitchen has already handed this order over, so it cannot be cancelled. Add it to the table bill instead.",
    );
  }
}

/**
 * Close the order's live kitchen ticket, if it has one. Returns the closed
 * ticket's id (for the broadcast), or null when there was nothing to close.
 */
export async function cancelKitchenTicketInTx(client: PoolClient, source: OrderSource, sourceId: string): Promise<string | null> {
  const res = await client.query(
    `UPDATE kitchen_tickets SET status='CANCELLED', updated_at=now()
      WHERE source=$1 AND source_id=$2 AND status IN ('QUEUED','PREPARING','READY')
      RETURNING id`,
    [source, sourceId],
  );
  if (!res.rowCount) return null;
  const table = source === "qr" ? "qr_orders" : "website_orders";
  const idCol = source === "qr" ? "public_ref" : "id";
  await client.query(`UPDATE ${table} SET kitchen_status='CANCELLED' WHERE ${idCol}=$1`, [sourceId]);
  return res.rows[0].id as string;
}
