/**
 * Read endpoints — the AWS analogue of what the Firebase frontend did with
 * DIRECT Firestore reads (getDocs/getDoc), gated by Firestore Security
 * Rules. Postgres has no client-readable surface, so every one of those
 * reads becomes an authenticated callable here. Role gates mirror the rules
 * each collection had (see firebase/firestore.rules / FIRESTORE-SCHEMA.md):
 * catalog/categories/tables -> isOps(), bills -> isBillingOrCafe(),
 * websiteOrders -> isBilling(), kitchenTickets -> isKitchen(),
 * auditLog -> isAuditReader(), stats -> isOwnerOrOps(). All queries are
 * bounded (LIMIT) — no unbounded table scans, matching the qlimit() caps
 * already used in the Firestore-era api-shim.js.
 */
import { dispatch } from "../../lib/callable";
import { assertRole, HttpError } from "../../lib/authz";
import { OPS_ROLES, CATALOG_READ_ROLES, MANAGE_ROLES, DASHBOARD_ROLES, BILLING_ROLES, CAFE_ROLES, KITCHEN_ROLES, AUDIT_ROLES, WAITER_ACTIVITY_ROLES, RESTAURANT_TZ, MAX_BILL_LINES, MAX_BILL_LINE_QTY, MAX_REASON, ORDER_ESCALATE_MIN } from "../../lib/config";
import { dateKey, round2, toPaise, toFloat, toPositiveInt, ValidationError, MAX_BILL_AMOUNT } from "../../lib/money";
import { getPool, withTransaction } from "../../lib/db";
import { broadcast } from "../../lib/broadcastClient";
import { randomUUID } from "crypto";
import { computeRolling } from "../../lib/statsService";
import { posImageUrl } from "../../lib/assetUrl";
import { priceFromCatalog } from "../../lib/catalogPrices";
import { taxOf, payable, lockSessionById, releaseIdleTables, TABLE_TX, STALE_TABLE } from "../../lib/tableSession";
import { guestStatus } from "../http/qrApi";
import { listOrders as listOrdersQuery } from "../../lib/billSearch";
import { dayRange } from "../../lib/days";
import { kitchenTicketRow } from "../../lib/ticketRow";
import { nextKotNo } from "../../lib/counters";
import { closePreviousDay } from "../../lib/dayClose";
import { auditInTx } from "../../lib/audit";
import { cleanText } from "../../lib/cleanText";
import { diffOrderLines, orderTotals } from "../../lib/orderChange";


const channelOf = (kind: string, salesChannel: string) => salesChannel || (kind === "cafe" ? "OUTSIDE_CAFE" : "RESTAURANT");
const catRow = (r: any) => ({ id: r.id, name: r.name, status: r.status, sort_order: r.sort_order, kind: r.kind, sales_channel: channelOf(r.kind, r.sales_channel) });
const itemRow = (r: any) => ({
  id: r.id, name: r.name, category_id: r.category_id, category_name: r.category_name, price: Number(r.price),
  stock_qty: r.stock_qty === null ? null : Number(r.stock_qty), description: r.description ?? null, brand: r.brand ?? null,
  bottle_size: r.bottle_size ?? null, tax_rate: Number(r.tax_rate) || 0, status: r.status, kind: r.kind, sales_channel: channelOf(r.kind, r.sales_channel),
  image_url: posImageUrl(r.image_path),
});
const billRow = (r: any) => ({
  id: r.id, bill_no: r.bill_no, type: r.type, source: r.source ?? null, table_id: r.table_id ?? null, table_session_id: r.table_session_id ?? null,
  website_order_id: r.website_order_id ?? null, website_order_no: r.website_order_no ?? null, customer_name: r.customer_name, customer_phone: r.customer_phone,
  subtotal: Number(r.subtotal), discount: Number(r.discount), tax: Number(r.tax), round_off: Number(r.round_off ?? 0), grand_total: Number(r.grand_total),
  ac_charge: Number(r.ac_charge ?? 0), packing_charge: Number(r.packing_charge ?? 0),
  payment_method: r.payment_method, status: r.status, created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
  items: (r.items || []).map((it: any) => ({ item_name: it.itemName, brand: it.brand ?? "", bottle_size: it.bottleSize ?? "", price: Number(it.price), qty: Number(it.qty), tax_rate: Number(it.taxRate) || 0, line_total: Number(it.lineTotal) })),
});
/* A bill plus whether it has been cancelled. `voided` is a plain boolean so
   no screen has to know that a void lives in its own table. */
const withVoid = (r: any) => ({
  ...billRow(r),
  voided: Boolean(r.voided_at),
  void_reason: r.void_reason ?? null,
  voided_at: r.voided_at ? new Date(r.voided_at).toISOString() : null,
  voided_by: r.voided_by_username ?? null,
});
const sessionRow = (r: any) => {
  // order_ref: the waiter order a line came from (FEAT-W), so a save keeps it
  // and a cancel can find the order's lines. The till never prints it.
  const items = (r.items || []).map((it: any) => ({ item_kind: it.kind, item_id: it.itemId ?? null, item_name: it.itemName, brand: it.brand ?? "", bottle_size: it.bottleSize ?? "", price: Number(it.price), qty: Number(it.qty), tax_rate: Number(it.taxRate) || 0, line_total: Number(it.lineTotal), order_ref: it.src?.kind === "qr" ? it.src.ref ?? null : null }));
  const subtotal = round2(items.reduce((s: number, i: any) => s + i.line_total, 0));
  const tax = taxOf(items.map((i: any) => ({ lineTotal: i.line_total, taxRate: i.tax_rate })));
  return { id: r.id, table_id: r.table_id, table_no: r.table_no, customer_name: r.customer_name, customer_phone: r.customer_phone, status: r.status, opened_at: r.opened_at ? new Date(r.opened_at).toISOString() : null, settled_at: r.settled_at ? new Date(r.settled_at).toISOString() : null, items, subtotal, tax, grand_total: round2(subtotal + tax), version: Number(r.version ?? 0) };
};
const websiteOrderRow = (r: any) => ({
  id: r.id, ref: r.ref, order_no: r.ref, status: r.status, payment_status: r.payment_status,
  customer: r.customer || {}, customer_name: r.customer?.name ?? "", customer_phone: r.customer?.phone ?? "", customer_email: r.customer?.email ?? "",
  fulfillment: { type: r.fulfillment?.type ?? "pickup", pickup_at: r.fulfillment?.pickupAt ?? null, notes: r.fulfillment?.notes ?? "" },
  items: (r.items || []).map((it: any) => ({ item_id: it.itemId, item_name: it.name, kind: it.kind, brand: it.brand ?? "", bottle_size: it.bottleSize ?? "", unit_price_paise: Number(it.unitPricePaise) || 0, qty: Number(it.qty) || 0, tax_rate: Number(it.taxRatePct) || 0, line_total_paise: Number(it.lineTotalPaise) || 0 })),
  subtotal_paise: Number(r.subtotal_paise) || 0, tax_paise: Number(r.tax_paise) || 0, total_paise: Number(r.total_paise) || 0,
  advance_paise: Number(r.advance_paise) || 0, balance_paise: Number(r.balance_paise) || 0, paid_paise: Number(r.paid_paise) || 0,
  settled_bill_ids: r.settled_bill_ids || [], settled_bill_nos: r.settled_bill_nos || [], bill_status: (r.settled_bill_nos || []).length ? "billed" : "unbilled",
  kitchen_ticket_id: r.kitchen_ticket_id ?? null, kitchen_status: r.kitchen_status ?? null,
  created_at: r.created_at ? new Date(r.created_at).toISOString() : null, confirmed_at: r.confirmed_at ? new Date(r.confirmed_at).toISOString() : null,
});
/** The longest waiterActivity range, in days (security L2). */
const MAX_ACTIVITY_DAYS = 92;
/** #75: which NEW (unaccepted) QR orders a role sees. Billing: all. The manager:
 *  only those waiting ORDER_ESCALATE_MIN or more. Admin: none (not floor work).
 *  Every later status is visible to all three. A constant, never caller input. */
const newOrdersFor = (role: string) =>
  role === "billing" ? "TRUE"
  : role === "manager" ? `(status <> 'NEW' OR created_at <= now() - interval '${ORDER_ESCALATE_MIN} minutes')`
  : "status <> 'NEW'";
const qrOrderRow = (r: any) => ({
  id: r.public_ref, order_no: r.order_no, public_ref: r.public_ref, table_id: r.table_id, table_label: r.table_no,
  customer_name: r.customer_name, note: r.note ?? null, status: r.status, kitchen_ticket_id: r.kitchen_ticket_id ?? null, kitchen_status: r.kitchen_status ?? null,
  /* Where the order really is. The kitchen moves its ticket and leaves
     qr_orders.status at ACCEPTED, so the reception board's Cooking / Ready /
     Served tabs stayed empty all night. Same rule as the guest's phone. */
  effective_status: guestStatus(r.status, r.kitchen_status),
  subtotal: Number(r.subtotal), tax: Number(r.tax), grand_total: Number(r.grand_total), pushed_to_bill: r.pushed_to_bill ? 1 : 0,
  table_session_id: r.table_session_id ?? null, created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
  edited_at: r.edited_at ? new Date(r.edited_at).toISOString() : null,
  updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
  items: (r.items || []).map((it: any) => ({ item_kind: it.kind, item_name: it.itemName, brand: it.brand ?? "", bottle_size: it.bottleSize ?? "", price: Number(it.price), qty: Number(it.qty), tax_rate: Number(it.taxRate) || 0, line_total: Number(it.lineTotal), note: it.note ?? null })),
  // FEAT-W: who placed it, and what happened to a waiter order.
  origin: r.origin ?? "guest", waiter_username: r.waiter_username ?? null,
  reject_reason: r.status === "REJECTED" ? r.reject_reason ?? null : null,
  resubmitted_from: r.resubmitted_from ?? null,
});
/** A paging argument clamped to [min, max]. `parseInt("abc")` is NaN, and
 * Math.min/Math.max pass NaN straight through to `LIMIT $n`, which Postgres
 * rejects — a 500 for a typo in a query string. */
const intArg = (v: unknown, dflt: number, min: number, max: number) => {
  const n = parseInt(String(v ?? dflt), 10);
  return Math.min(Math.max(Number.isFinite(n) ? n : dflt, min), max);
};
const MAX_OFFSET = 1_000_000;
const suffix = (s: string) => parseInt(String(s || "").match(/(\d+)\s*$/)?.[1] || "0", 10);

export const handler = dispatch({
  async listCategories(body, event) {
    assertRole(event as any, OPS_ROLES as any);
    const pool = await getPool();
    const kind = body?.kind === "alcohol" ? "alcohol" : body?.kind === "cafe" ? "cafe" : "food";
    const res = await pool.query("SELECT * FROM categories WHERE kind=$1 AND status='active' ORDER BY sort_order, name LIMIT 500", [kind]);
    return res.rows.map(catRow);
  },

  async listCatalogItems(body, event) {
    const caller = assertRole(event as any, CATALOG_READ_ROLES as any);
    const pool = await getPool();
    const kind = body?.kind === "alcohol" ? "alcohol" : body?.kind === "cafe" ? "cafe" : "food";
    /* The menu editor needs the dishes that are switched OFF too — it has an
       "Off / Put back on" toggle for exactly them. Returning active rows only
       meant a dish marked unavailable vanished from the editor and could not
       be put back without SQL. Tills never ask, so they still see only what
       can be sold; only the roles that can edit the menu may ask. */
    const withInactive = body?.include_inactive === true && (MANAGE_ROLES as string[]).includes(caller.role);
    const statusSql = withInactive ? "status IN ('active','inactive')" : "status='active'";
    const res = body?.category_id
      ? await pool.query(`SELECT * FROM catalog WHERE ${statusSql} AND category_id=$1 ORDER BY name_lower LIMIT 3000`, [body.category_id])
      : await pool.query(`SELECT * FROM catalog WHERE kind=$1 AND ${statusSql} ORDER BY category_sort, name_lower LIMIT 3000`, [kind]);
    return res.rows.map(itemRow).filter((r) => !body?.category_id || r.kind === kind);
  },

  async listTables(_body, event) {
    // Guest names, phones and running totals: the restaurant tills only. The
    // kitchen never sees money (README rule 4) and the cafe till has no tables.
    assertRole(event as any, BILLING_ROLES as any);
    await releaseIdleTables(); // #11
    const pool = await getPool();
    const [tables, sessions, waiting] = await Promise.all([
      pool.query("SELECT * FROM restaurant_tables WHERE NOT archived ORDER BY table_no LIMIT 500"),
      pool.query("SELECT * FROM table_sessions WHERE status='open'"),
      pool.query("SELECT table_id, count(*)::int AS n FROM qr_orders WHERE status='NEW' GROUP BY table_id"), // R1-18
    ]);
    const byTable = new Map(sessions.rows.map((s) => [s.table_id, s]));
    const pendingOn = new Map(waiting.rows.map((r) => [r.table_id, r.n as number]));
    return tables.rows.map((t) => {
      const s = byTable.get(t.id);
      const items = s ? s.items || [] : [];
      const subtotal = round2(items.reduce((a: number, i: any) => a + Number(i.price) * Number(i.qty), 0));
      const tax = taxOf(items.map((i: any) => ({ lineTotal: round2(Number(i.price) * Number(i.qty)), taxRate: Number(i.taxRate) || 0 })));
      return { id: t.id, table_no: t.table_no, seats: t.seats, status: s ? "open" : "available", session_id: s ? s.id : null, customer_name: s ? s.customer_name : null, customer_phone: s ? s.customer_phone : null, opened_at: s ? new Date(s.opened_at).toISOString() : null, subtotal, tax, grand_total: round2(subtotal + tax), payable: payable(items), item_count: items.reduce((a: number, i: any) => a + Number(i.qty), 0), pending: pendingOn.get(t.id) ?? 0 };
    });
  },

  async getTableSession(body, event) {
    assertRole(event as any, BILLING_ROLES as any);
    const pool = await getPool();
    const res = await pool.query("SELECT * FROM table_sessions WHERE id=$1", [String(body?.id ?? "")]);
    if (!res.rowCount) throw new HttpError(404, "not-found", "Table session not found");
    // #71: per item id, how many are served - the till locks that part of the line.
    // order_nos: each order's number, so the till can label a line's round (WTR-000002).
    const nos = await pool.query("SELECT public_ref, order_no FROM qr_orders WHERE table_session_id=$1", [res.rows[0].id]);
    return { ...sessionRow(res.rows[0]), served: res.rows[0].served ?? {}, order_nos: Object.fromEntries(nos.rows.map((r: any) => [r.public_ref, r.order_no])) };
  },

  async saveTableSession(body, event) {
    const caller = assertRole(event as any, BILLING_ROLES as any);
    const id = String(body?.id ?? "");
    const sent = Array.isArray(body?.items) ? body.items : [];
    if (sent.length > MAX_BILL_LINES) throw new HttpError(422, "invalid-argument", `A table bill cannot have more than ${MAX_BILL_LINES} lines`);
    if (sent.some((it: any) => !it || typeof it !== "object")) throw new ValidationError("That table contains an invalid line.");
    /* Price, name, kind and tax come from the menu, never from the till (see
       lib/catalogPrices). A table holds restaurant food and bar items only. */
    const items = await priceFromCatalog(await getPool(), sent, ["food", "alcohol"]);
    /* Validated with the same rules as a counter bill: a negative price here
       used to be stored as-is and settled into a bill that paid the guest.
       Food is never taxed (README rule 2) — the old default of 5% applied to
       any line the client sent without a rate, food included. */
    const clean = items.map((it: any) => {
      if (!it || typeof it !== "object") throw new ValidationError("That table contains an invalid line.");
      const kind = it.item_kind === "alcohol" ? "alcohol" : "food";
      const price = toFloat(it.price, "price");
      const qty = it.qty == null || it.qty === "" ? 1 : toPositiveInt(it.qty, "qty");
      if (qty > MAX_BILL_LINE_QTY) throw new ValidationError(`qty cannot exceed ${MAX_BILL_LINE_QTY}`);
      const taxRate = kind === "alcohol" ? toFloat(it.tax_rate ?? 5, "tax_rate") : 0;
      return { kind, itemId: it.item_id != null ? String(it.item_id) : null, itemName: String(it.name || it.item_name || "").trim(), brand: String(it.brand || "").trim(), bottleSize: String(it.bottle_size || "").trim(), price, qty, taxRate, lineTotal: round2(price * qty) };
    });
    const totals = (lines: any[]) => {
      const subtotal = round2(lines.reduce((a: number, i: any) => a + i.lineTotal, 0));
      // Per line, as the settled bill is taxed (lib/money taxAfterDiscount). No
      // discount exists yet while a table is open, so this is the full-value tax.
      // Half-up in whole paise per line (T-12), the rule every order on the
      // table was priced by, so the bill equals the sum of its orders.
      const tax = taxOf(lines);
      if (subtotal + tax > MAX_BILL_AMOUNT) throw new ValidationError("This table's bill is too large — please check the prices and quantities");
      return { subtotal, tax };
    };
    totals(clean);
    // The version of the bill the till loaded (migration 017). No version, no save.
    const version = body?.version;
    if (!Number.isInteger(version)) throw new HttpError(409, "failed-precondition", STALE_TABLE);

    /* Locked, and only while the table is still open. Without the lock a save
       that raced a settle landed AFTER it, rewriting the lines of a session
       whose bills had already been printed; without the status check a stale
       tab could do the same at leisure. */
    // READ COMMITTED in the one lock order (lib/tableSession): the table, then
    // the session. SERIALIZABLE made saves on unrelated tables conflict (QA-C9).
    const out = await withTransaction(async (client) => {
      const locked = await lockSessionById(client, id);
      const cur = { rowCount: locked ? 1 : 0, rows: locked ? [locked] : [] };
      if (!cur.rowCount) throw new HttpError(404, "not-found", "Table session not found");
      if (cur.rows[0].status !== "open") throw new HttpError(409, "failed-precondition", "This table has already been settled");
      // Anything changed since the till loaded it (an accept, another till): refuse (R1-17).
      if (locked.version !== version) throw new HttpError(409, "failed-precondition", STALE_TABLE);
      /* A QR order's lines (waiter or guest) are kept exactly as stored, whatever the till
         sends: they leave the bill only through a reasoned cancel. The till's
         lines are the rest; what it sends against an order's tag beyond the
         order's own qty (or with a forged tag) is the till's own, so it goes to
         the kitchen below and a cancel of the order never takes it off. */
      const ours = new Set((await client.query("SELECT public_ref FROM qr_orders WHERE table_session_id=$1", [id])).rows.map((r: any) => r.public_ref));
      const keyOf = (l: any) => `${l.src.ref}|${l.itemId}`;
      const stored: any[] = (locked.items || []).filter((l: any) => l.src && ours.has(l.src.ref));
      const tagged = new Map<string, number>(); // "ref|itemId" -> the order's qty, not yet matched
      for (const l of stored) tagged.set(keyOf(l), (tagged.get(keyOf(l)) ?? 0) + Number(l.qty));
      // In the till's order, so the line numbers it moves by stay the server's.
      const lines: any[] = [];
      clean.forEach((line: any, i: number) => {
        const key = `${sent[i]?.order_ref}|${line.itemId}`;
        const n = Math.min(line.qty, tagged.get(key) ?? 0);
        if (n) tagged.set(key, tagged.get(key)! - n);
        for (const l of stored) if (keyOf(l) === key && !lines.includes(l)) lines.push(l);
        if (line.qty > n) lines.push({ ...line, qty: line.qty - n, lineTotal: toPaise(line.price) * (line.qty - n) / 100 });
      });
      for (const l of stored) if (!lines.includes(l)) lines.push(l); // omitted by the till: kept
      const { subtotal, tax } = totals(lines);
      /* #71: a saved line has gone to the kitchen (or is bar stock): taking it
         off is a void - a reason, audited. What the kitchen has served stays. */
      const tillQty = (ls: any[]) => {
        const m = new Map<string, { l: any; qty: number }>();
        for (const l of ls) if (!(l.src && ours.has(l.src.ref))) m.set(String(l.itemId), { l, qty: (m.get(String(l.itemId))?.qty ?? 0) + Number(l.qty) });
        return m;
      };
      const kept = tillQty(lines);
      const voids = [...tillQty(locked.items || [])].flatMap(([k, b]) => { const left = kept.get(k)?.qty ?? 0; return left < b.qty ? [{ l: b.l, qty: b.qty - left, left }] : []; });
      if (voids.length) {
        for (const v of voids) if (v.left < Number(locked.served?.[String(v.l.itemId)] ?? 0)) throw new HttpError(422, "invalid-argument", `${v.l.itemName} has been served and can't be taken off the bill.`);
        const reason = cleanText(body?.void_reason, MAX_REASON, "The reason");
        if (!reason) throw new HttpError(422, "invalid-argument", "A reason is needed to take sent items off the bill.");
        for (const v of voids) await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.item_void", entityType: "table_session", entityId: id, details: { item: v.l.itemName, qty: v.qty, amount: round2(v.l.price * v.qty), reason } });
      }
      /* F1: food newly saved at the counter goes to the kitchen (a KOT, like an
         accepted QR order). `kot` is the qty already sent per line; a line saved
         before it existed counts as sent, and a waiter line has its own KOT. */
      const sentBefore = new Map<string, number>();
      const add = (itemId: string, n: number) => sentBefore.set(itemId, (sentBefore.get(itemId) ?? 0) + n);
      for (const l of locked.items || []) if (l.kind === "food" && !(l.src && ours.has(l.src.ref))) add(String(l.itemId), Number(l.kot ?? l.qty));
      const kot: Array<{ name: string; item_id: string; kind: string; qty: number; note: string; rate: number }> = [];
      for (const l of lines) {
        if (l.kind !== "food" || l.src) continue;
        const covered = Math.min(l.qty, sentBefore.get(String(l.itemId)) ?? 0);
        sentBefore.set(String(l.itemId), (sentBefore.get(String(l.itemId)) ?? 0) - covered);
        if (l.qty > covered) kot.push({ name: l.itemName, item_id: String(l.itemId), kind: "food", qty: l.qty - covered, note: "", rate: l.price });
        l.kot = l.qty;
      }
      const ticketId = "kt_" + randomUUID();
      const today = dateKey(new Date(), RESTAURANT_TZ);
      const ticket = kot.length ? (await client.query(
        `INSERT INTO kitchen_tickets (id, source, source_id, ref, table_label, customer_name, items, accepted_by_uid, accepted_by_username, date_key, kot_no)
         VALUES ($1,'counter',$2,'COUNTER',$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [ticketId, `${id}:${ticketId}`, locked.table_no, locked.customer_name ?? "", JSON.stringify(kot), caller.uid, caller.username || null, today, await nextKotNo(client, today)],
      )).rows[0] : null;
      await client.query("UPDATE table_sessions SET items=$2, customer_name=$3, customer_phone=$4, subtotal=$5, tax=$6, grand_total=$7 WHERE id=$1", [id, JSON.stringify(lines), String(body?.customer_name || "Walk-in").trim() || "Walk-in", String(body?.customer_phone || "-").trim() || "-", subtotal, tax, round2(subtotal + tax)]);
      const res = await client.query("SELECT * FROM table_sessions WHERE id=$1", [id]);
      return { session: sessionRow(res.rows[0]), ticket };
    }, TABLE_TX);
    // After commit: ring the kitchen, as an accepted QR order does.
    if (out.ticket) await broadcast("kitchen", { type: "ticket.created", ticket: kitchenTicketRow(out.ticket) }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    return out.session;
  },

  async listBills(body, event) {
    const caller = assertRole(event as any, [...BILLING_ROLES, ...CAFE_ROLES] as any);
    const pool = await getPool();
    const kind = String(body?.kind ?? "FOOD").toUpperCase();
    // The cafe till sees its own CAFE series and nothing of the restaurant's.
    if (caller.role === "cafe_billing" && kind !== "CAFE") throw new HttpError(403, "permission-denied", "You do not have permission to perform this action.");
    /* One restaurant day (date_key, YYYY-MM-DD) is bounded, so it may ask for
       all of it: the cafe counter totals its day from this list, and the old
       cap of the latest 200 bills silently undercounted a busy afternoon. */
    const date = typeof body?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
    const lim = date ? intArg(body?.limit, 2000, 1, 2000) : intArg(body?.limit, 200, 1, 500);
    /* Bill history is the one place a cancelled bill must still be VISIBLE —
       it is the record of what happened, and hiding it would make the void
       untraceable from the screen people actually look at. The sales figures
       exclude it (lib/statsService.ts); this list marks it instead. */
    const res = await pool.query(
      `SELECT b.*, v.reason AS void_reason, v.voided_at, v.voided_by_username
       FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id
       WHERE b.type=$1 ${date ? "AND b.date_key=$3" : ""} ORDER BY b.created_at DESC LIMIT $2`,
      date ? [kind, lim, date] : [kind, lim],
    );
    return res.rows.map(withVoid);
  },

  /* A till's day in figures, computed by the database over the WHOLE day.
     The cafe counter used to sum the bills it had downloaded (at most
     2,000) — on a busier day its total would silently come up short.
     Same access as listBills: the cafe till sees only the CAFE series. */
  async dayTotals(body, event) {
    const caller = assertRole(event as any, [...BILLING_ROLES, ...CAFE_ROLES] as any);
    const kind = String(body?.kind ?? "CAFE").toUpperCase();
    if (!["FOOD", "ALCOHOL", "CAFE"].includes(kind)) throw new HttpError(422, "invalid-argument", "kind must be FOOD, ALCOHOL or CAFE");
    if (caller.role === "cafe_billing" && kind !== "CAFE") throw new HttpError(403, "permission-denied", "You do not have permission to perform this action.");
    const date = typeof body?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : dateKey(new Date(), RESTAURANT_TZ);
    const pool = await getPool();
    const r = (await pool.query(
      `SELECT count(*) FILTER (WHERE v.bill_id IS NULL)::int AS bills, count(v.bill_id)::int AS voided,
              coalesce(sum(round(b.grand_total * 100)) FILTER (WHERE v.bill_id IS NULL), 0)::bigint AS paise
       FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id
       WHERE b.type = $1 AND b.date_key = $2`,
      [kind, date],
    )).rows[0];
    return { kind, date, bills: r.bills, voided: r.voided, gross: round2(Number(r.paise) / 100) };
  },

  async getBill(body, event) {
    /* The owner is shown Bill history (web nav.ts, /orders) and opens a bill
       from it, so read access follows listOrders. The cafe till reads only
       CAFE bills; any other bill is "not found" to it, not "forbidden", so it
       cannot probe for which ids exist. */
    const caller = assertRole(event as any, [...BILLING_ROLES, ...CAFE_ROLES, "owner"] as any);
    const pool = await getPool();
    // The table and the cashier print on the tax invoice.
    const res = await pool.query(
      `SELECT b.*, v.reason AS void_reason, v.voided_at, v.voided_by_username,
              s.table_no, coalesce(nullif(u.full_name, ''), u.username) AS cashier,
              EXISTS (SELECT 1 FROM monthly_reports m WHERE m.month = left(b.date_key::text, 7)) AS month_closed
       FROM bills b LEFT JOIN bill_voids v ON v.bill_id = b.id
       LEFT JOIN table_sessions s ON s.id = b.table_session_id LEFT JOIN users u ON u.uid = b.created_by_uid
       WHERE b.id=$1`,
      [String(body?.id ?? "")],
    );
    if (!res.rowCount || (caller.role === "cafe_billing" && res.rows[0].type !== "CAFE")) throw new HttpError(404, "not-found", "Bill not found");
    return { ...withVoid(res.rows[0]), table_no: res.rows[0].table_no ?? null, cashier: res.rows[0].cashier ?? null, month_closed: res.rows[0].month_closed };
  },

  async listOrders(body, event) {
    assertRole(event as any, [...BILLING_ROLES, "owner"] as any);
    /* Bounded by the date index, the search windows or a cursor - never by
       a scan or a count over all history (lib/billSearch). Cancelled bills
       stay in the list, flagged: dropping them would leave a hole in the bill
       numbers with nothing to explain it. */
    return listOrdersQuery(await getPool(), {
      type: body?.type, date: body?.date, search: body?.search, cursor: body?.cursor,
      limit: intArg(body?.limit, 25, 1, 200), offset: intArg(body?.offset, 0, 0, MAX_OFFSET),
    });
  },

  async auditLog(body, event) {
    assertRole(event as any, AUDIT_ROLES as any);
    const pool = await getPool();
    const lim = intArg(body?.limit, 100, 1, 500);
    const offset = intArg(body?.offset, 0, 0, MAX_OFFSET);
    const entityType = body?.entity_type || "";
    const action = body?.action || "";
    const where: string[] = []; const params: any[] = [];
    if (entityType) { params.push(entityType); where.push(`entity_type = $${params.length}`); }
    if (action) { params.push(action + "%"); where.push(`action LIKE $${params.length}`); }
    const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
    /* No total: counting the whole log on every page grew with every bill
       ever written (one audit row each). One extra row says whether there is
       an older page. */
    params.push(lim + 1, offset);
    const found = (await pool.query(`SELECT * FROM audit_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
    const rows = found.slice(0, lim);
    return { entries: rows.map((d) => ({ id: d.id, actor_id: d.actor_uid, actor_username: d.actor_username, actor_role: d.actor_role, action: d.action, entity_type: d.entity_type, entity_id: d.entity_id, details: d.details, created_at: new Date(d.created_at).toISOString() })), has_more: found.length > lim, total: null, limit: lim, offset };
  },

  /** Waiter activity (FEAT-W) for admin, owner and manager: per-waiter order
   * counts and the waiter_order.* audit entries over a date range (default
   * today). Deliberately NOT the general audit log, which the manager may not
   * read (AUDIT_ROLES). */
  async waiterActivity(body, event) {
    assertRole(event as any, WAITER_ACTIVITY_ROLES as any);
    const pool = await getPool();
    const { from, to } = dayRange(body, MAX_ACTIVITY_DAYS);
    const [counts, entries] = await Promise.all([
      pool.query(
        `SELECT o.waiter_uid, max(o.waiter_username) AS username, max(u.full_name) AS full_name,
                count(*)::int AS orders,
                count(*) FILTER (WHERE o.kitchen_ticket_id IS NOT NULL)::int AS accepted,
                count(*) FILTER (WHERE o.status = 'REJECTED')::int AS rejected,
                count(*) FILTER (WHERE o.status = 'CANCELLED')::int AS cancelled,
                count(*) FILTER (WHERE o.status = 'NEW')::int AS pending
           FROM qr_orders o LEFT JOIN users u ON u.uid = o.waiter_uid
          WHERE o.origin = 'waiter' AND o.date_key BETWEEN $1 AND $2
          GROUP BY o.waiter_uid ORDER BY max(o.waiter_username)`,
        [from, to],
      ),
      pool.query(
        `SELECT * FROM audit_log
          WHERE action LIKE 'waiter\\_order.%' ESCAPE '\\'
            AND created_at >= ($1::date::timestamp AT TIME ZONE $3) AND created_at < (($2::date + 1)::timestamp AT TIME ZONE $3)
          ORDER BY created_at DESC, id DESC LIMIT 500`,
        [from, to, RESTAURANT_TZ],
      ),
    ]);
    return {
      from, to,
      waiters: counts.rows.map((r) => ({ uid: r.waiter_uid, username: r.username, full_name: r.full_name ?? "", orders: r.orders, accepted: r.accepted, rejected: r.rejected, cancelled: r.cancelled, pending: r.pending })),
      entries: entries.rows.map((d) => ({ id: d.id, actor_username: d.actor_username, action: d.action, entity_id: d.entity_id, details: d.details, created_at: new Date(d.created_at).toISOString() })),
    };
  },

  async dashboard(_body, event) {
    // Takings: the roles the Dashboard screen is shown to (web nav.ts). Not
    // the kitchen (README rule 4) and not the cafe till.
    assertRole(event as any, DASHBOARD_ROLES as any);
    const pool = await getPool();
    const res = await pool.query("SELECT * FROM stats_rolling WHERE id='rolling'");
    let r = res.rows[0] || {};
    /* The snapshot is only rebuilt when a bill is written, so the first look
       at the dashboard after midnight used to show yesterday's takings under
       "today" until the first sale of the morning. A snapshot from another
       day (or none at all) is rebuilt before it is shown. */
    if (!r.updated_at || dateKey(new Date(r.updated_at), RESTAURANT_TZ) !== dateKey(new Date(), RESTAURANT_TZ)) {
      await computeRolling();
      r = (await pool.query("SELECT * FROM stats_rolling WHERE id='rolling'")).rows[0] || {};
    }
    const t = r.today || {};
    return {
      food_sales_today: t.foodSales || 0, alcohol_sales_today: t.alcoholSales || 0, cafe_sales_today: t.cafeSales || 0, total_sales_today: t.totalSales || 0,
      food_bills_today: t.foodBills || 0, alcohol_bills_today: t.alcoholBills || 0, cafe_bills_today: t.cafeBills || 0, total_bills_today: t.totalBills || 0,
      trend: r.trend || [], payment_mix: r.payment_mix || [], top_items: r.top_items || [], hourly_flow: r.hourly_flow || [], recent_orders: r.recent_orders || [],
      menu_summary: {
        food_items: r.menu_summary?.foodItems || 0, alcohol_items: r.menu_summary?.alcoholItems || 0, cafe_items: r.menu_summary?.cafeItems || 0,
        food_categories: r.menu_summary?.foodCategories || 0, alcohol_categories: r.menu_summary?.alcoholCategories || 0, cafe_categories: r.menu_summary?.cafeCategories || 0,
      },
    };
  },

  async listWebsiteOrders(body, event) {
    assertRole(event as any, BILLING_ROLES as any);
    const pool = await getPool();
    const orderNo = String(body?.order_no ?? "").trim();
    if (orderNo) {
      const norm = /^web/i.test(orderNo) ? orderNo.toUpperCase().replace(/^WEB-?/, "WEB-") : orderNo;
      const rows = (await pool.query("SELECT * FROM website_orders WHERE ref=$1 LIMIT 1", [norm])).rows;
      return { orders: rows.map(websiteOrderRow) };
    }
    const status = String(body?.status ?? "").toUpperCase();
    const TERMINAL = ["COMPLETED", "CANCELLED", "PAYMENT_FAILED"];
    const valid = ["PENDING_PAYMENT", "CONFIRMED", "PREPARING", "READY", ...TERMINAL];
    const where = valid.includes(status) ? "WHERE status=$1" : "";
    const params = valid.includes(status) ? [status] : [];
    const rows = (await pool.query(`SELECT * FROM website_orders ${where} ORDER BY created_at DESC LIMIT 200`, params)).rows;
    let orders = rows.map(websiteOrderRow);
    if (String(body?.scope ?? "").toLowerCase() === "active") orders = orders.filter((o) => !TERMINAL.includes(o.status) && o.status !== "PENDING_PAYMENT");
    const cust = String(body?.customer ?? "").trim().toLowerCase();
    if (cust) orders = orders.filter((o) => `${o.customer_name} ${o.customer_phone}`.toLowerCase().includes(cust));
    return { orders };
  },

  async getWebsiteOrder(body, event) {
    assertRole(event as any, BILLING_ROLES as any);
    const pool = await getPool();
    const res = await pool.query("SELECT * FROM website_orders WHERE id=$1", [String(body?.id ?? "")]);
    if (!res.rowCount) throw new HttpError(404, "not-found", "Website order not found");
    return websiteOrderRow(res.rows[0]);
  },

  async listKitchenTickets(body, event) {
    assertRole(event as any, KITCHEN_ROLES as any);
    await closePreviousDay(); // #27/#34
    const pool = await getPool();
    const scope = String(body?.scope ?? "open").toLowerCase();
    const rows = scope === "all"
      ? (await pool.query("SELECT * FROM kitchen_tickets ORDER BY created_at ASC LIMIT 200")).rows
      // #30: a ticket cancelled in the last 10 minutes stays up, marked, so the cook stops.
      : (await pool.query(`SELECT * FROM kitchen_tickets WHERE status = ANY($1) OR (status = 'CANCELLED' AND updated_at > now() - interval '10 minutes')
           ORDER BY created_at ASC LIMIT 200`, [["QUEUED", "PREPARING", "READY"]])).rows;
    return { tickets: rows.map(kitchenTicketRow) };
  },

  async qrAdminTables(_body, event) {
    assertRole(event as any, BILLING_ROLES as any);
    await releaseIdleTables(); // #11
    await closePreviousDay(); // #34
    const pool = await getPool();
    const today = dateKey(new Date(), RESTAURANT_TZ);
    const [tables, orders, open] = await Promise.all([
      pool.query("SELECT * FROM restaurant_tables WHERE NOT archived ORDER BY table_no LIMIT 500"),
      pool.query("SELECT * FROM qr_orders WHERE date_key=$1 LIMIT 1000", [today]),
      pool.query("SELECT table_id, grand_total FROM table_sessions WHERE status='open'"),
    ]);
    const bills = new Map(open.rows.map((r) => [r.table_id, Number(r.grand_total)]));
    return tables.rows.map((t) => {
      const mine = orders.rows.filter((o) => o.table_id === t.id);
      // Open = still holds the table: pending, or on its open bill. Not rejected, cancelled or settled.
      return { id: t.id, table_no: t.table_no, seats: t.seats, status: t.status, qr_token: t.qr_token, open_orders: mine.filter((o) => o.status === "NEW" || (t.open_session_id && ["ACCEPTED", "PREPARING", "READY"].includes(o.status))).length, new_orders: mine.filter((o) => o.status === "NEW").length, menu_url: `/menu/${t.qr_token}`, bill: bills.get(t.id) ?? null };
    });
  },

  async qrAdminOrders(body, event) {
    const { role } = assertRole(event as any, BILLING_ROLES as any);
    await closePreviousDay(); // #34
    const pool = await getPool();
    const status = String(body?.status ?? "").toUpperCase();
    const scope = String(body?.scope ?? "").toLowerCase();
    const dateF = body?.date || "";
    const where: string[] = []; const params: any[] = [];
    if (["NEW", "ACCEPTED", "PREPARING", "READY", "SERVED", "CANCELLED", "REJECTED"].includes(status)) { params.push(status); where.push(`status = $${params.length}`); }
    const origin = String(body?.origin ?? "").toLowerCase();
    if (origin === "waiter" || origin === "guest") { params.push(origin); where.push(`origin = $${params.length}`); }
    if (dateF) { params.push(dateF); where.push(`date_key = $${params.length}`); }
    else if (scope !== "all") { params.push(dateKey(new Date(), RESTAURANT_TZ)); where.push(`date_key = $${params.length}`); }
    where.push(newOrdersFor(role));
    const whereSql = "WHERE " + where.join(" AND ");
    const rows = (await pool.query(`SELECT * FROM qr_orders ${whereSql} ORDER BY created_at DESC LIMIT 500`, params)).rows;
    // escalated_at: when a manager was (or will be) called, for their catch-up read.
    let orders = rows.map((r) => ({ ...qrOrderRow(r), escalated_at: new Date(new Date(r.created_at).getTime() + ORDER_ESCALATE_MIN * 60_000).toISOString() }));
    if (scope === "active") orders = orders.filter((o) => o.status !== "SERVED" && o.status !== "CANCELLED" && o.status !== "REJECTED");
    // 25 Dec 2026: waiters' edit and delete requests still waiting for billing, any day.
    const reqRows = (await pool.query(
      `SELECT r.*, o.order_no, o.table_no, o.items AS order_items FROM order_change_requests r
         JOIN qr_orders o ON o.public_ref = r.order_ref
        WHERE r.status = 'PENDING' ORDER BY r.requested_at LIMIT 100`)).rows;
    const change_requests = reqRows.map((r) => {
      const d = r.kind === "edit" ? diffOrderLines(r.order_items || [], r.items || []) : { added: [], removed: [] };
      return {
        id: r.id, kind: r.kind, order_ref: r.order_ref, order_no: r.order_no, table_no: r.table_no,
        waiter: r.requested_by_username ?? null, reason: r.reason ?? null,
        requested_at: r.requested_at ? new Date(r.requested_at).toISOString() : null,
        added: d.added.map((x) => ({ name: x.name, qty: x.qty, note: x.note })),
        removed: d.removed.map((x) => ({ name: x.name, qty: x.qty })),
        new_total: r.kind === "edit" ? orderTotals(r.items || []).grandTotal : null,
      };
    });
    return { orders, change_requests, status_flow: ["NEW", "ACCEPTED", "PREPARING", "READY", "SERVED", "CANCELLED"] };
  },

  async qrPulse(body, event) {
    const { role } = assertRole(event as any, BILLING_ROLES as any);
    const pool = await getPool();
    const after = body?.after || "";
    const rows = (await pool.query(`SELECT * FROM qr_orders WHERE ${newOrdersFor(role)} ORDER BY created_at DESC LIMIT 50`)).rows.map(qrOrderRow);
    const latest = rows.reduce((m, o) => Math.max(m, suffix(o.order_no)), 0);
    return {
      latest_id: latest, new_count: rows.filter((o) => o.status === "NEW").length, active_count: rows.filter((o) => o.status !== "SERVED" && o.status !== "CANCELLED").length,
      new: after ? rows.filter((o) => suffix(o.order_no) > Number(after)).map((o) => ({ id: o.id, order_no: o.order_no, table_label: o.table_label, grand_total: o.grand_total, item_count: (o.items || []).reduce((a: number, i: any) => a + i.qty, 0) })) : [],
    };
  },
});
