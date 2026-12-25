/**
 * Kitchen tickets — Lambda port of firebase/functions/src/callable/kitchen.ts.
 *
 *   acceptOrderToKitchen   billing/manager/admin "accepts" a QR-table order or
 *                          a paid website order -> a kitchen_tickets row.
 *                          Idempotent per source order (unique index
 *                          (source, source_id)).
 *   setKitchenTicketStatus kitchen/manager/admin steps QUEUED -> PREPARING ->
 *                          READY -> DONE.
 *
 * After each commit, broadcastKitchenEvent fans the change out over the
 * WebSocket API (realtime-stack.ts) to every connected Kitchen screen — the
 * direct replacement for Firestore onSnapshot. The kitchen role never sees
 * prices or the bill, only what to cook.
 */
import { randomUUID } from "crypto";
import { dispatch } from "../../lib/callable";
import { kitchenTicketRow } from "../../lib/ticketRow";
import { nextKotNo } from "../../lib/counters";
import { HttpError, assertRole } from "../../lib/authz";
import { BILLING_ROLES, KITCHEN_ROLES, KITCHEN_TICKET_STATUSES, legalKitchenTicketTransition, RESTAURANT_TZ, KOT } from "../../lib/config";
import { dateKey, round2 } from "../../lib/money";
import { auditInTx, writeAudit } from "../../lib/audit";
import { getPool, withTransaction } from "../../lib/db";
import { broadcast, notifyWaiter } from "../../lib/broadcastClient";
import { appendLinesToOpenSession, lockSessionById, TABLE_TX } from "../../lib/tableSession";

/** rate: for the printed KOT only (#13); kitchenTicketRow never passes it to the screen. */
interface TicketItem { name: string; kind: string; qty: number; note: string; rate: number }

const ticketRow = (id: string, d: any) => kitchenTicketRow({ ...d, id });

export const handler = dispatch({
  async acceptOrderToKitchen(body, event) {
    const caller = assertRole(event as any, BILLING_ROLES);
    const source = String(body?.source ?? "").toLowerCase();
    const id = String(body?.id ?? "");
    if (source !== "qr" && source !== "website") throw new HttpError(422, "invalid-argument", "source must be 'qr' or 'website'");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const table = source === "qr" ? "qr_orders" : "website_orders";
    const idCol = source === "qr" ? "public_ref" : "id";

    const out = await withTransaction(async (client) => {
      const snap = await client.query(`SELECT * FROM ${table} WHERE ${idCol}=$1 FOR UPDATE`, [id]);
      if (!snap.rowCount) throw new HttpError(404, "not-found", "Order not found");
      const order = snap.rows[0];

      if (order.kitchen_ticket_id) {
        const existing = await client.query("SELECT * FROM kitchen_tickets WHERE id=$1", [order.kitchen_ticket_id]);
        // Already accepted. Return the same ticket and flag that nothing was
        // created, so the caller does not ring the kitchen a second time for
        // an order the cooks are already working on.
        if (existing.rowCount) return { ticket: ticketRow(existing.rows[0].id, existing.rows[0]), created: false };
      }

      let items: TicketItem[]; let ref: string; let tableLabel: string | null = null; let customerName = "";
      const now = new Date();
      if (source === "qr") {
        // Allow-lists (security R1): a waiter order only from NEW; a guest
        // order from exactly the statuses it could be accepted from before.
        const acceptable = order.origin === "waiter" ? ["NEW"] : ["NEW", "ACCEPTED", "PREPARING", "READY"];
        if (!acceptable.includes(order.status)) throw new HttpError(409, "failed-precondition", `Cannot send a ${order.status} order to the kitchen`);
        items = (order.items || []).map((l: any) => ({ name: l.itemName, kind: l.kind || "food", qty: Number(l.qty) || 0, note: l.note ?? "", rate: Number(l.price) || 0 }));
        ref = order.order_no; tableLabel = order.table_no ?? null; customerName = order.customer_name ?? "";
        if (order.status === "NEW") await client.query("UPDATE qr_orders SET status='ACCEPTED', updated_at=$2 WHERE public_ref=$1", [id, now]);
      } else {
        if (!["CONFIRMED", "PREPARING", "READY"].includes(order.status)) throw new HttpError(409, "failed-precondition", `A website order must be paid/confirmed before kitchen (is ${order.status})`);
        items = (order.items || []).map((l: any) => ({ name: l.name, kind: l.kind || "food", qty: Number(l.qty) || 0, note: "", rate: (Number(l.unitPricePaise) || 0) / 100 }));
        ref = order.ref; customerName = order.customer?.name ?? "";
        if (order.status === "CONFIRMED") await client.query("UPDATE website_orders SET status='PREPARING', updated_at=$2 WHERE id=$1", [id, now]);
      }
      if (items.length === 0) throw new HttpError(409, "failed-precondition", "That order has no items");
      const isWaiter = source === "qr" && order.origin === "waiter";

      const ticketId = "kt_" + randomUUID();
      const dayKey = order.date_key || dateKey(now, RESTAURANT_TZ);
      await client.query(
        `INSERT INTO kitchen_tickets (id, source, source_id, ref, table_label, customer_name, items, status, note,
           accepted_by_uid, accepted_by_username, created_at, updated_at, date_key, ordered_by_username)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'QUEUED',$8,$9,$10,$11,$11,$12,$13)`,
        [ticketId, source, id, ref, tableLabel, customerName, JSON.stringify(items), order.note ?? "", caller.uid, caller.username || null, now, dayKey, isWaiter ? order.waiter_username ?? null : null],
      );
      /* The order goes on the table's running bill with its KOT, in this
         transaction: both or neither (FEAT-W change 2). Each line is tagged
         with the order it came from, so a later cancel can take exactly these
         lines back off. */
      let sessionId: string | null = null;
      if (source === "qr" && !order.pushed_to_bill) {
        const tagged = (order.items || []).map((l: any) => ({ ...l, src: { kind: "qr", ref: id } }));
        // A waiter order's guest is a walk-in: the waiter's name is on the order
        // (and the KOT), never on the bill a session prints (security L5).
        sessionId = (await appendLinesToOpenSession(client,
          { tableId: order.table_id, tableNo: order.table_no ?? "", customerName: (!isWaiter && order.customer_name) || "Walk-in", openedByUid: caller.uid },
          tagged)).sessionId;
        await client.query("UPDATE qr_orders SET pushed_to_bill=true, table_session_id=$2 WHERE public_ref=$1", [id, sessionId]);
      }
      await client.query(`UPDATE ${table} SET kitchen_ticket_id=$2, kitchen_status='QUEUED' WHERE ${idCol}=$1`, [id, ticketId]);
      // #39: numbered last, after the table and its bill (the lock order).
      const kotNo = await nextKotNo(client, dayKey);
      await client.query("UPDATE kitchen_tickets SET kot_no=$2 WHERE id=$1", [ticketId, kotNo]);
      await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "kitchen.accept", entityType: "kitchen_ticket", entityId: ticketId, details: { source, ref, source_id: id, items: items.length } });

      const orderStatus = source === "qr"
        ? (order.status === "NEW" ? "ACCEPTED" : order.status)
        : (order.status === "CONFIRMED" ? "PREPARING" : order.status);
      return { ticket: ticketRow(ticketId, { source, source_id: id, ref, table_label: tableLabel, customer_name: customerName, items, status: "QUEUED", note: order.note ?? "", accepted_by_username: caller.username || null, ordered_by_username: isWaiter ? order.waiter_username ?? null : null, created_at: now, kot_no: kotNo }), created: true, orderStatus, waiterUid: isWaiter ? (order.waiter_uid as string) : null };
      // READ COMMITTED with explicit locks, in the one lock order (lib/tableSession):
      // the order row first (re-read after the lock: a ticket another accept just
      // made is visible, so a repeat returns it), then the table, then its session.
    }, TABLE_TX);

    // Ring the kitchen only for a ticket that is genuinely new. Accepting is
    // idempotent, and a cashier double-tapping "Accept" on a slow tablet must
    // not put a second alarm through to the cooks for the same food.
    if (out.created) {
      await broadcast("kitchen", { type: "ticket.created", ticket: out.ticket }).catch((e) => console.error("broadcast failed (non-fatal)", e));
      // Reception's board (never subscribed to `kitchen`) must leave NEW too.
      // A status type, not a *.created one: it refreshes the board, never rings.
      await broadcastBoardStatus(source, id, "QUEUED", out.orderStatus);
      await notifyWaiter((out as any).waiterUid, "waiter_order.accepted", id);
    }
    return out.ticket;
  },

  /** #13: one ticket as the printed KOT. With KOT_SHOW_PRICES (default on)
   * each line has its rate and amount and the KOT its total; off, or on a
   * ticket from before rates were stored (#58), no money. A reprint is
   * marked and audited (#56): a second KOT can cook food off the bill. */
  async printKot(body, event) {
    const caller = assertRole(event as any, KITCHEN_ROLES);
    const pool = await getPool();
    const r = (await pool.query("SELECT * FROM kitchen_tickets WHERE id=$1", [String(body?.id ?? "")])).rows[0];
    if (!r) throw new HttpError(404, "not-found", "Ticket not found");
    const ticket = { ...kitchenTicketRow(r), items: undefined }; // the slip has its own lines
    if (body?.edit === true) {
      // 25 Dec 2026: the revised KOT of an approved waiter edit lists only the
      // changes. Claimed once per edit: a later edit prints new again.
      if (!r.edited_at || !r.edit_changes) throw new HttpError(409, "failed-precondition", "This ticket has not been edited.");
      const claimed = (await pool.query(
        "UPDATE kitchen_tickets SET edit_printed_at=now() WHERE id=$1 AND (edit_printed_at IS NULL OR edit_printed_at < edited_at) RETURNING id", [r.id])).rowCount;
      if (!claimed) await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "kot.reprint", entityType: "kitchen_ticket", entityId: r.id, details: { kot_no: ticket.kot_no, ref: r.ref, edit: true } });
      const ch = r.edit_changes as { added?: any[]; removed?: any[] };
      const lines = [
        ...(ch.added ?? []).map((x) => ({ name: String(x.name), qty: Number(x.qty) || 0, note: x.note ?? "", sign: "+" })),
        ...(ch.removed ?? []).map((x) => ({ name: String(x.name), qty: Number(x.qty) || 0, note: "", sign: "−" })),
      ];
      return { ...ticket, reprint: !claimed, edited: true, lines };
    }
    // #63: the server decides. The first print claims the ticket; any later one is a reprint.
    const reprint = !(await pool.query("UPDATE kitchen_tickets SET kot_printed_at=now() WHERE id=$1 AND kot_printed_at IS NULL RETURNING id", [r.id])).rowCount;
    if (reprint) await writeAudit({ actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "kot.reprint", entityType: "kitchen_ticket", entityId: r.id, details: { kot_no: ticket.kot_no, ref: r.ref } });
    const stored = r.items as TicketItem[];
    const lines = stored.map((it) => ({ name: it.name, qty: Number(it.qty) || 0, note: it.note ?? "" }));
    if (!KOT.showPrices || stored.some((it) => it.rate == null)) return { ...ticket, reprint, lines };
    const priced = lines.map((l, i) => ({ ...l, rate: Number(stored[i].rate), amount: round2(Number(stored[i].rate) * l.qty) }));
    return { ...ticket, reprint, lines: priced, total: round2(priced.reduce((a, l) => a + l.amount, 0)) };
  },

  /** A cook has seen what a waiter's approved edit changed: the banner goes. Idempotent. */
  async markEditSeen(body, event) {
    assertRole(event as any, KITCHEN_ROLES);
    const id = String(body?.id ?? "");
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    const pool = await getPool();
    const upd = (await pool.query(
      "UPDATE kitchen_tickets SET edit_seen_at=now() WHERE id=$1 AND edited_at IS NOT NULL AND (edit_seen_at IS NULL OR edit_seen_at < edited_at) RETURNING *", [id])).rows[0];
    const row = upd ?? (await pool.query("SELECT * FROM kitchen_tickets WHERE id=$1", [id])).rows[0];
    if (!row) throw new HttpError(404, "not-found", "Ticket not found");
    const ticket = kitchenTicketRow(row);
    if (upd) await broadcast("kitchen", { type: "ticket.updated", ticket }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    return ticket;
  },

  async setKitchenTicketStatus(body, event) {
    assertRole(event as any, KITCHEN_ROLES);
    const id = String(body?.id ?? "");
    const to = String(body?.status ?? "").toUpperCase();
    if (!id) throw new HttpError(422, "invalid-argument", "id is required");
    if (!(KITCHEN_TICKET_STATUSES as readonly string[]).includes(to) || to === "QUEUED") {
      throw new HttpError(422, "invalid-argument", "status must be PREPARING, READY or DONE");
    }

    let waiterUid: string | null = null;
    const out = await withTransaction(async (client) => {
      // The order before its ticket, as every cancel takes them, so a cook's
      // tap and a waiter's or till's cancel queue instead of deadlocking.
      const src = (await client.query("SELECT source, source_id FROM kitchen_tickets WHERE id=$1", [id])).rows[0];
      if (src?.source === "qr") await client.query("SELECT 1 FROM qr_orders WHERE public_ref=$1 FOR UPDATE", [src.source_id]);
      else if (src?.source === "website") await client.query("SELECT 1 FROM website_orders WHERE id=$1 FOR UPDATE", [src.source_id]);
      // A counter ticket's table bill, locked first too: DONE marks its dishes served (#71/#77).
      const sess = src?.source === "counter" ? await lockSessionById(client, String(src.source_id).split(":")[0]) : null;
      const snap = await client.query("SELECT * FROM kitchen_tickets WHERE id=$1 FOR UPDATE", [id]);
      if (!snap.rowCount) throw new HttpError(404, "not-found", "Ticket not found");
      const t = snap.rows[0];
      const from = String(t.status ?? "");
      if (from === to) return { ticket: ticketRow(id, t), changed: false, source: t.source as string | null, sourceId: t.source_id as string | null };
      if (!legalKitchenTicketTransition(from, to)) throw new HttpError(409, "failed-precondition", `Cannot move a ticket from ${from} to ${to}`);
      const now = new Date();
      const readyAt = to === "READY" ? now : t.ready_at;
      const doneAt = to === "DONE" ? now : t.done_at;
      await client.query("UPDATE kitchen_tickets SET status=$2, updated_at=$3, ready_at=$4, done_at=$5 WHERE id=$1", [id, to, now, readyAt, doneAt]);
      if (to === "DONE" && sess?.status === "open") {
        const tillLines = (sess.items || []).filter((l: any) => !l.src);
        const served: Record<string, number> = { ...(sess.served || {}) };
        for (const it of t.items || []) {
          const itemId = it.item_id ?? tillLines.find((l: any) => l.itemName === it.name)?.itemId; // older tickets name the dish only
          if (!itemId) continue;
          const onBill = tillLines.filter((l: any) => String(l.itemId) === String(itemId)).reduce((a: number, l: any) => a + Number(l.qty), 0);
          served[itemId] = Math.min(onBill, (served[itemId] ?? 0) + Number(it.qty));
        }
        await client.query("UPDATE table_sessions SET served=$2 WHERE id=$1", [sess.id, JSON.stringify(served)]);
      }
      if (t.source !== "counter") { // a counter ticket has no order row
        const table = t.source === "qr" ? "qr_orders" : "website_orders";
        const idCol = t.source === "qr" ? "public_ref" : "id";
        const upd = await client.query(`UPDATE ${table} SET kitchen_status=$2, updated_at=$3 WHERE ${idCol}=$1 RETURNING ${t.source === "qr" ? "waiter_uid" : "NULL AS waiter_uid"}`, [t.source_id, to, now]);
        waiterUid = upd.rows[0]?.waiter_uid ?? null;
      }
      return { ticket: ticketRow(id, { ...t, status: to, ready_at: readyAt, done_at: doneAt }), changed: true, source: t.source as string | null, sourceId: t.source_id as string | null };
    });

    await broadcast("kitchen", { type: "ticket.updated", ticket: out.ticket }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    if (out.changed && out.source !== "counter" && out.source && out.sourceId) await broadcastBoardStatus(out.source, out.sourceId, to);
    if (out.changed && out.sourceId) await notifyWaiter(waiterUid, "waiter_order.status", out.sourceId);
    return out.ticket;
  },
});

/**
 * Tell the reception board an order moved (accepted, or the kitchen progressed
 * it). QR orders go on live_orders, website orders on website_orders — the
 * channels the cashier actually holds. Only ids and statuses: no items, no
 * money. The event types (`qr_order.status`, `order.status`) are the ones the
 * boards already treat as quiet refreshes (web/src/lib/realtime.ts ALARM_FOR).
 */
async function broadcastBoardStatus(source: string, sourceId: string, kitchenStatus: string, status?: string): Promise<void> {
  const payload = source === "qr"
    ? { type: "qr_order.status", ref: sourceId, kitchen_status: kitchenStatus, ...(status ? { status } : {}) }
    : { type: "order.status", id: sourceId, kitchen_status: kitchenStatus, ...(status ? { status } : {}) };
  await broadcast(source === "qr" ? "live_orders" : "website_orders", payload).catch((e) => console.error("broadcast failed (non-fatal)", e));
}
