/**
 * #27 / #34 / #52: after the business day ends the kitchen screen and the
 * order boards start clean. Lazy, like the idle-table release: run before a
 * listing. A restaurant's day does not end at midnight, so it ends at
 * DAY_CLOSE_HOUR (04:00) restaurant time; and nothing younger than 6 hours is
 * ever closed, so a ticket cooking at 23:50 is never pulled off the screen.
 *   - the last day's live kitchen tickets close (DONE), mirrored on their orders;
 *   - its never-accepted QR orders expire (CANCELLED), audited.
 * Orders are written before tickets: the one lock order (an order, then its
 * ticket). The kitchen, the board and each waiter are told after the commit.
 */
import { withTransaction } from "./db";
import { auditInTx } from "./audit";
import { DAY_CLOSE_HOUR, RESTAURANT_TZ } from "./config";
import { broadcast, notifyWaiter } from "./broadcastClient";
import { kitchenTicketRow } from "./ticketRow";

const LIVE = ["QUEUED", "PREPARING", "READY"];

export async function closePreviousDay(now = new Date()): Promise<void> {
  const { tickets, expired } = await withTransaction(async (client) => {
    // Before the latest DAY_CLOSE_HOUR in the restaurant's zone, and 6 h old.
    const { cutoff } = (await client.query(
      `SELECT least($1::timestamptz - interval '6 hours',
         (date_trunc('day', ($1::timestamptz AT TIME ZONE $2) - make_interval(hours => $3)) + make_interval(hours => $3)) AT TIME ZONE $2) AS cutoff`,
      [now, RESTAURANT_TZ, DAY_CLOSE_HOUR],
    )).rows[0];
    const stale = `SELECT source_id FROM kitchen_tickets WHERE created_at < $1 AND status = ANY($2)`;
    await client.query(`UPDATE qr_orders SET kitchen_status='DONE', updated_at=now() WHERE public_ref IN (${stale} AND source='qr')`, [cutoff, LIVE]);
    await client.query(`UPDATE website_orders SET kitchen_status='DONE' WHERE id IN (${stale} AND source='website')`, [cutoff, LIVE]);
    const expired = (await client.query(
      "UPDATE qr_orders SET status='CANCELLED', updated_at=now() WHERE status='NEW' AND created_at < $1 RETURNING public_ref, waiter_uid", [cutoff],
    )).rows;
    const tickets = (await client.query(
      "UPDATE kitchen_tickets SET status='DONE', done_at=now(), updated_at=now() WHERE created_at < $1 AND status = ANY($2) RETURNING *", [cutoff, LIVE],
    )).rows;
    if (expired.length) {
      await auditInTx(client, { actorUid: null, actorUsername: null, actorRole: "system", action: "qr_order.expire", entityType: "qr_order", entityId: null, details: { refs: expired.map((o) => o.public_ref), reason: "expired at day close" } });
    }
    return { tickets, expired };
  });
  const quiet = (e: unknown) => console.error("broadcast failed (non-fatal)", e);
  for (const t of tickets) await broadcast("kitchen", { type: "ticket.updated", ticket: kitchenTicketRow(t) }).catch(quiet);
  for (const o of expired) {
    await broadcast("live_orders", { type: "qr_order.status", ref: o.public_ref, status: "CANCELLED" }).catch(quiet);
    await notifyWaiter(o.waiter_uid, "waiter_order.status", o.public_ref);
  }
}
