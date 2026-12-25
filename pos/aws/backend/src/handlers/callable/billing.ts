/**
 * Billing — Lambda port of firebase/functions/src/callable/billing.ts.
 * Every mutation runs in ONE Postgres SERIALIZABLE transaction (all-or-
 * nothing, invariant I1). Numbers come from `counters` via row lock
 * (gap-safe, I2). Stock decrements floor at 0, untracked items untouched
 * (I3). Food/alcohol/cafe always land in separate bill rows with separate
 * number series (I4). Table-settle discount splits pro-rata with the
 * remainder on the last group (I5), via lib/money.ts splitSettlement —
 * copied verbatim from the Firestore version, so the math is byte-identical.
 */
import { randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { dispatch } from "../../lib/callable";
import { HttpError, assertRole } from "../../lib/authz";
import { computeFoodBill, computeAlcoholBill, splitSettlement, mergeLines, CleanFoodLine, round2, toPaise, paymentMethodOf, isOwnerAccount, OWNER_ACCOUNT, dateKey, billChargesOf, NO_CHARGES, type BillCharges } from "../../lib/money";
import { peekCounter, commitCounter, nextKotNo, CounterName } from "../../lib/counters";
import { readStockSnapshots, applyStockWrites } from "../../lib/stock";
import { buildBillRow, insertBill } from "../../lib/billDoc";
import { auditInTx } from "../../lib/audit";
import { getPool, withTransaction } from "../../lib/db";
import { toSessionLine, lockSessionById, TABLE_TX, appendLinesToOpenSession, sessionTotals, assertFresh, assertFreshIfGiven, assertLive, releaseIfIdle } from "../../lib/tableSession";
import { priceFromCatalog, Kind } from "../../lib/catalogPrices";
import { MANAGE_ROLES, MAX_BILL_LINES, MAX_TILL_DISCOUNT_PCT, RESTAURANT_TZ } from "../../lib/config";
import { refreshRollingSoon } from "../../lib/statsService";
import { broadcast, notifyWaiter } from "../../lib/broadcastClient";
import { kitchenTicketRow } from "../../lib/ticketRow";

const OPERATIONAL = ["billing", "manager", "admin"] as const;

/** #76: the optional note on an Owner's account bill — trimmed, at most 200 characters, never cut. */
function ownerNote(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (s.length > 200) throw new HttpError(422, "invalid-argument", "The note can be at most 200 characters");
  return s || null;
}

/** Shape of a caller-supplied retry key. Deliberately the same alphabet and
 * length window as the website channel's Idempotency-Key, so there is one rule
 * to remember. Anything that does not match is ignored rather than rejected:
 * an old till build that sends nothing keeps working exactly as before. */
const CLIENT_REF_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function normalizeClientRef(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  return CLIENT_REF_RE.test(s) ? s : null;
}

/** The bill a previous attempt with this key already created, if any. */
async function findBillByClientRef(clientRef: string) {
  const pool = await getPool();
  const res = await pool.query(
    "SELECT id, type, bill_no, created_by_uid FROM bills WHERE client_ref = $1 LIMIT 1",
    [clientRef],
  );
  const row = res.rows[0];
  return row ? { id: row.id, type: row.type, bill_no: row.bill_no, created_by_uid: row.created_by_uid as string } : null;
}

/** A retry key replays only the bill its own cashier rang up (managers: any).
 * Anyone else holding the key learns nothing about that bill. */
function replayFor(existing: { id: string; type: string; bill_no: string; created_by_uid: string }, caller: { uid: string; role: string }) {
  if (existing.created_by_uid !== caller.uid && caller.role !== "manager" && caller.role !== "admin") {
    throw new HttpError(409, "failed-precondition", "This sale key was already used. Start a new sale.");
  }
  return { id: existing.id, type: existing.type, bill_no: existing.bill_no, deduplicated: true };
}

/* Bill-writing transactions run at READ COMMITTED, not the SERIALIZABLE
   default. Everything they read-modify-write is row-locked first — stock rows
   (readStockSnapshots, FOR UPDATE, in id order), the bill counter (peekCounter,
   FOR UPDATE) and the table session (FOR UPDATE) — and under READ COMMITTED a
   locked row is re-read at its latest committed value, so numbering stays
   gap-free and stock stays exact. Under SERIALIZABLE the same lock wait ended
   in "could not serialize access" instead: every simultaneous bill of one type
   aborted and retried, and a burst of them ran out of retries — a third of the
   bills failed in a 30-till load test. */
const BILL_TX = { isolation: "READ COMMITTED" as const };

/** What a settle created, read back from its bills - the answer to a retry. */
async function settledResult(client: { query: (q: string, p: unknown[]) => Promise<any> }, sess: any) {
  const res = await client.query(
    "SELECT id, type, bill_no, subtotal, tax, discount, grand_total, payment_method FROM bills WHERE id = ANY($1::text[]) ORDER BY array_position($1::text[], id)",
    [sess.settled_bill_ids ?? []],
  );
  const sum = (k: string) => round2(res.rows.reduce((a: number, b: any) => a + Number(b[k]), 0));
  return {
    table_no: sess.table_no, session_id: sess.id,
    bills: res.rows.map((b: any) => ({ type: b.type, id: b.id, bill_no: b.bill_no })),
    subtotal: sum("subtotal"), tax: sum("tax"), discount: sum("discount"), grand_total: sum("grand_total"),
    payment_method: res.rows[0]?.payment_method ?? null,
  };
}

/** 25 Dec 2026: the AC Hall / Packing charges a till asked for (migration 023).
 * Food bills only: any other bill that asks for a real charge is refused, so a
 * bar or cafe till can never add one by mistake; an explicit off / 0 is fine. */
function chargesFor(body: any, isFood: boolean): BillCharges {
  if (isFood) return billChargesOf(body?.ac_hall, body?.packing_charge);
  const p = body?.packing_charge;
  const asksPacking = p != null && p !== "" && Number(p) !== 0;
  if (body?.ac_hall === true || asksPacking) {
    throw new HttpError(422, "invalid-argument", "AC Hall and Packing charges are for food bills only.");
  }
  return NO_CHARGES;
}

/** Audit detail for the charges, only when a bill carries any. */
const chargeDetails = (c: { acCharge?: number; packingCharge?: number }) =>
  (c.acCharge || c.packingCharge) ? { ac_charge: c.acCharge ?? 0, packing_charge: c.packingCharge ?? 0 } : {};

/** A food or cafe line as stored on a bill; the GST fields only when the bill carries GST. */
/** #36/#50: a till may take at most MAX_TILL_DISCOUNT_PCT of the bill before
 * tax, compared in paise; more needs a manager or admin. */
function assertDiscountAllowed(role: string, discount: number, subtotal: number) {
  if (role === "manager" || role === "admin") return;
  if (Math.round(discount * 100) * 100 > Math.round(subtotal * 100) * MAX_TILL_DISCOUNT_PCT) {
    throw new HttpError(403, "permission-denied", `Discounts over ${MAX_TILL_DISCOUNT_PCT}% need a manager`);
  }
}

function foodBillLine({ itemName, price, qty, lineTotal, taxRate, discount, taxableValue, taxAmount }: CleanFoodLine) {
  return taxRate ? { itemName, price, qty, lineTotal, taxRate, discount, taxableValue, taxAmount } : { itemName, price, qty, lineTotal };
}

/**
 * Lock for a table transfer in the one lock order, order → table → session:
 * the bill's waiter orders, both tables in id order, then the session and the
 * target's open session - so a move only queues behind an accept or a cancel,
 * and two moves can only queue. A move that waited and finds the bill settled
 * or already moved is refused.
 */
async function lockMove(client: PoolClient, sessionId: string, toTableId: string) {
  await client.query("SELECT public_ref FROM qr_orders WHERE table_session_id=$1 ORDER BY public_ref FOR UPDATE", [sessionId]);
  const from = (await client.query("SELECT table_id FROM table_sessions WHERE id=$1", [sessionId])).rows[0];
  if (!from) throw new HttpError(404, "not-found", "Table session not found");
  if (from.table_id === toTableId) throw new HttpError(422, "invalid-argument", "Choose a different table");
  const tables = (await client.query("SELECT id, table_no, status, archived FROM restaurant_tables WHERE id = ANY($1) ORDER BY id FOR UPDATE", [[from.table_id, toTableId]])).rows;
  const to = tables.find((t: any) => t.id === toTableId);
  if (!to) throw new HttpError(404, "not-found", "Table not found");
  assertLive(to);
  const sess = (await client.query("SELECT * FROM table_sessions WHERE id=$1 FOR UPDATE", [sessionId])).rows[0];
  if (sess?.status !== "open" || sess.table_id !== from.table_id) throw new HttpError(409, "failed-precondition", "This table's bill has changed. Reload and try again.");
  const target = (await client.query("SELECT id FROM table_sessions WHERE table_id=$1 AND status='open' LIMIT 1 FOR UPDATE", [toTableId])).rows[0];
  return { sess, to, target };
}

/** #47: after a move commits, the kitchen gets each changed ticket (its new
 * table, or #48's note), the board a quiet refresh and each waiter their frame.
 * The tills and every waiter get tables.changed from the module wrapper. */
async function announceMove(tickets: any[], orders: Array<{ public_ref: string; waiter_uid: string | null; status: string }>) {
  const quiet = (e: unknown) => console.error("broadcast failed (non-fatal)", e);
  for (const t of tickets) await broadcast("kitchen", { type: "ticket.updated", ticket: kitchenTicketRow(t) }).catch(quiet);
  for (const o of orders) {
    await broadcast("live_orders", { type: "qr_order.status", ref: o.public_ref, status: o.status }).catch(quiet);
    await notifyWaiter(o.waiter_uid, "waiter_order.status", o.public_ref);
  }
}

export const handler = dispatch({
  async createBill(body, event) {
    // Who first: a role with no till at all is refused before its body is
    // read, so it learns nothing about what a valid bill looks like.
    assertRole(event as any, ["cafe_billing", ...OPERATIONAL]);
    // #76: only a manager or admin makes a bill free, and never at the cafe counter.
    const owner = isOwnerAccount(body?.payment_method);
    if (owner) assertRole(event as any, MANAGE_ROLES);
    const type = String(body?.type ?? "").toUpperCase();
    if (owner && type === "CAFE") throw new HttpError(422, "invalid-argument", "Owner's account is not for cafe sales");
    if (type !== "FOOD" && type !== "ALCOHOL" && type !== "CAFE") {
      throw new HttpError(422, "invalid-argument", "type must be FOOD, ALCOHOL or CAFE");
    }
    const caller = assertRole(event as any, type === "CAFE" ? ["cafe_billing", "billing", "manager", "admin"] : [...OPERATIONAL]);
    // Price, name and tax come from the menu, never from the till — see lib/catalogPrices.
    const allowedKinds: Kind[] = type === "FOOD" ? ["food"] : type === "CAFE" ? ["cafe"] : ["alcohol"];
    const rawItems = await priceFromCatalog(await getPool(), Array.isArray(body?.items) ? body.items : [], allowedKinds);
    const isAlc = type === "ALCOHOL";
    // Owner's account: nothing is charged, so no AC Hall or Packing either.
    const charges = owner ? NO_CHARGES : chargesFor(body, type === "FOOD");
    const computed = isAlc
      ? computeAlcoholBill(rawItems, owner ? 0 : body?.discount)
      // Food and cafe carry GST only at a rate the cashier chose from the GST
      // slabs (README rule 2). The old free-form tax_percent stays ignored.
      : computeFoodBill(rawItems, owner ? 0 : body?.discount, owner ? 0 : body?.gst_percent, charges);
    const billCharges = "acCharge" in computed
      ? { acCharge: computed.acCharge, packingCharge: computed.packingCharge, chargesTax: computed.chargesTax }
      : {};
    if (owner) Object.assign(computed, { tax: 0, roundOff: 0, grandTotal: 0 }); // items at full value, nothing charged
    assertDiscountAllowed(caller.role, computed.discount, computed.subtotal);

    const paymentMethod = owner ? OWNER_ACCOUNT : paymentMethodOf(body?.payment_method);
    const note = owner ? ownerNote(body?.note) : null;
    const customerName = String(body?.customer_name ?? "-").trim() || "-";
    const customerPhone = String(body?.customer_phone ?? "-").trim() || "-";
    const tableId = body?.table_id ? String(body.table_id) : null;
    const tableSessionId = body?.table_session_id ? String(body.table_session_id) : null;
    const counterName: CounterName = type === "FOOD" ? "foodBill" : type === "CAFE" ? "cafeBill" : "alcoholBill";

    const billItems = !isAlc
      ? computed.items.map(foodBillLine)
      : computed.items.map((l: any) => ({ itemName: l.itemName, brand: l.brand, bottleSize: l.bottleSize, price: l.price, qty: l.qty, taxRate: l.taxRate, lineTotal: l.lineTotal, discount: l.discount, taxableValue: l.taxableValue, taxAmount: owner ? 0 : l.taxAmount }));

    // A bill POST the browser had to retry - counter wifi, a reloaded tab, a
    // second tap after the first response was lost - must not become a second
    // charge. The till sends the same key for every retry of one sale; the
    // unique index on bills.client_ref makes that guarantee the database's,
    // not the handler's.
    const clientRef = normalizeClientRef(body?.client_ref);
    if (clientRef) {
      const existing = await findBillByClientRef(clientRef);
      if (existing) return replayFor(existing, caller);
    }

    const billId = "bill_" + randomUUID();
    const createdAt = new Date();

    let billNo: string;
    let ticket: any = null;
    try {
      billNo = await withTransaction(async (client) => {
        const stockSnaps = await readStockSnapshots(client, computed.items.map((l: any) => l.itemId));
        const current = await peekCounter(client, counterName);
        const billNo = await commitCounter(client, counterName, current + 1);
        const row = buildBillRow({
          billNo, type: type as "FOOD" | "ALCOHOL" | "CAFE", source: type === "CAFE" ? "cafe" : undefined,
          tableId, tableSessionId, customerName, customerPhone, subtotal: computed.subtotal, discount: computed.discount,
          tax: computed.tax, roundOff: computed.roundOff, grandTotal: computed.grandTotal, paymentMethod, createdByUid: caller.uid, createdAt, items: billItems as never,
          clientRef, note, ...billCharges,
        });
        await insertBill(client, billId, row);
        const oversold = await applyStockWrites(client, stockSnaps, computed.items.map((l: any) => ({ itemId: l.itemId, delta: -l.qty })));
        for (const o of oversold) {
          await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "stock.oversold", entityType: "catalog_item", entityId: o.itemId, details: { bill_no: billNo, had: o.had, sold: o.sold } });
        }
        await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "bill.create", entityType: type === "FOOD" ? "food_bill" : type === "CAFE" ? "cafe_bill" : "alcohol_bill", entityId: billId, details: { bill_no: billNo, grand_total: computed.grandTotal, ...chargeDetails(billCharges) } });
        if (owner) await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "owner_account.settle", entityType: "bill", entityId: billId, details: { bill_nos: [billNo], value: computed.subtotal, note } });
        // A direct or cafe sale is cooked too: its KOT commits with the bill, so a
        // retry never sends it twice. A table's dishes went when they were saved.
        if (!isAlc && !tableSessionId) {
          const day = dateKey(createdAt, RESTAURANT_TZ);
          ticket = (await client.query(
            `INSERT INTO kitchen_tickets (id, source, source_id, ref, customer_name, items, accepted_by_uid, accepted_by_username, date_key, kot_no)
             VALUES ($1,'counter',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            ["kt_" + randomUUID(), billId, billNo, customerName === "-" ? "" : customerName,
              JSON.stringify(computed.items.map((l: any) => ({ name: l.itemName, item_id: l.itemId, kind: "food", qty: l.qty, note: "", rate: l.price }))),
              caller.uid, caller.username || null, day, await nextKotNo(client, day)],
          )).rows[0];
        }
        return billNo;
      }, BILL_TX);
    } catch (e: any) {
      // Two retries of one sale raced each other and the loser's INSERT hit
      // the unique index. That is the intended outcome, not an error: hand
      // back the bill the winner created.
      if (clientRef) {
        const existing = await findBillByClientRef(clientRef);
        if (existing) return replayFor(existing, caller);
      }
      throw e;
    }
    // Best-effort dashboard refresh — never let a stats failure roll back or
    // fail a bill that has already committed.
    refreshRollingSoon();
    if (ticket) await broadcast("kitchen", { type: "ticket.created", ticket: kitchenTicketRow(ticket) }).catch((e) => console.error("broadcast failed (non-fatal)", e));

    return { id: billId, type, bill_no: billNo };
  },

  /**
   * Did a sale this till could not confirm get billed?
   *
   * The till keeps the retry key of a sale whose reply never arrived, across
   * a page reload (web lib/pendingSale). On reload it asks here before letting
   * the cashier ring it up again. Only the caller's own bills are found -
   * a cashier cannot look up someone else's sale by key - and managers see
   * any, as they can in bill history.
   */
  async findBillByClientRef(body, event) {
    const caller = assertRole(event as any, ["cafe_billing", "billing", "manager", "admin"]);
    const clientRef = normalizeClientRef(body?.client_ref);
    if (!clientRef) throw new HttpError(422, "invalid-argument", "client_ref is required");
    const pool = await getPool();
    const res = await pool.query(
      "SELECT id, type, bill_no, grand_total, created_by_uid FROM bills WHERE client_ref = $1 LIMIT 1",
      [clientRef],
    );
    const row = res.rows[0];
    const mayRead = row && (row.created_by_uid === caller.uid || caller.role === "manager" || caller.role === "admin");
    return mayRead ? { found: true, id: row.id, type: row.type, bill_no: row.bill_no, grand_total: Number(row.grand_total) } : { found: false };
  },

  async openTable(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const tableId = String(body?.table_id ?? "");
    if (!tableId) throw new HttpError(422, "invalid-argument", "table_id is required");
    const customerName = String(body?.customer_name ?? "Walk-in").trim() || "Walk-in";
    const customerPhone = String(body?.customer_phone ?? "-").trim() || "-";

    // READ COMMITTED, the table row locked first (lib/tableSession): a second
    // opener waits, then sees the session the first one made. SERIALIZABLE
    // made unrelated tables conflict and ran out of retries (QA-C9).
    return withTransaction(async (client) => {
      const tableRes = await client.query("SELECT table_no, archived FROM restaurant_tables WHERE id=$1 FOR UPDATE", [tableId]);
      if (!tableRes.rowCount) throw new HttpError(404, "not-found", "Table not found");
      assertLive(tableRes.rows[0]);

      const openRes = await client.query("SELECT * FROM table_sessions WHERE table_id=$1 AND status='open' LIMIT 1 FOR UPDATE", [tableId]);
      if (openRes.rowCount) {
        return { session: sessionRow(openRes.rows[0]), created: false };
      }
      const id = "sess_" + randomUUID();
      const now = new Date();
      await client.query(
        `INSERT INTO table_sessions (id, table_id, table_no, customer_name, customer_phone, status, opened_at, opened_by_uid, items, subtotal, tax, grand_total)
         VALUES ($1,$2,$3,$4,$5,'open',$6,$7,'[]'::jsonb,0,0,0)`,
        [id, tableId, tableRes.rows[0].table_no, customerName, customerPhone, now, caller.uid],
      );
      await client.query("UPDATE restaurant_tables SET status='occupied', open_session_id=$2, updated_at=now() WHERE id=$1", [tableId, id]);
      return { session: { id, tableId, tableNo: tableRes.rows[0].table_no, customerName, customerPhone, status: "open", items: [], version: 0 }, created: true };
    }, TABLE_TX);
  },

  async settleTable(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const sessionId = String(body?.session_id ?? "");
    if (!sessionId) throw new HttpError(422, "invalid-argument", "session_id is required");
    // #76: settled to the owner's account — a manager or admin only. Items at full
    // price (the value given), paid ₹0: no discount, no GST.
    const owner = isOwnerAccount(body?.payment_method);
    if (owner) assertRole(event as any, MANAGE_ROLES);
    const paymentMethod = owner ? OWNER_ACCOUNT : paymentMethodOf(body?.payment_method);
    const note = owner ? ownerNote(body?.note) : null;

    const result = await withTransaction(async (client) => {
      // The one lock order (lib/tableSession): the table, then the session.
      const locked = await lockSessionById(client, sessionId);
      const sessRes = { rowCount: locked ? 1 : 0, rows: locked ? [locked] : [] };
      if (!sessRes.rowCount) throw new HttpError(404, "not-found", "Table session not found");
      /* Already settled: almost always this same settle retried after its
         reply was lost (wifi, a reload). Answering "not found" made the
         cashier think nothing was billed and ring the sale up again by hand.
         Hand back what that settle created instead; nothing is charged twice,
         because nothing is written. */
      if (sessRes.rows[0].status === "settled") return { ...(await settledResult(client, sessRes.rows[0])), already_settled: true };
      if (sessRes.rows[0].status !== "open") throw new HttpError(409, "failed-precondition", "This table session is closed");
      const sess = sessRes.rows[0];
      // A till that has not seen a just-accepted order cannot bill (R1-17).
      assertFreshIfGiven(sess, body?.version);
      const rawItems: any[] = Array.isArray(sess.items) ? sess.items : [];
      if (rawItems.length === 0) throw new HttpError(409, "failed-precondition", "Add at least one item before settling the table");
      const lines = mergeLines(rawItems.map(toSessionLine));
      const settlement = owner ? splitSettlement(lines, 0, 0) : splitSettlement(lines, body?.discount, body?.gst_percent, chargesFor(body, true));
      assertDiscountAllowed(caller.role, settlement.discount, settlement.subtotal);

      const stockSnaps = await readStockSnapshots(client, lines.map((l) => l.itemId));
      let foodNext = settlement.groups.some((g) => g.kind === "food") ? await peekCounter(client, "foodBill") : 0;
      let alcNext = settlement.groups.some((g) => g.kind === "alcohol") ? await peekCounter(client, "alcoholBill") : 0;

      const createdAt = new Date();
      const billIds: string[] = [];
      const bills: Array<{ type: string; id: string; bill_no: string }> = [];
      for (const g of settlement.groups) {
        const counterName: CounterName = g.kind === "food" ? "foodBill" : "alcoholBill";
        const nextVal = g.kind === "food" ? ++foodNext : ++alcNext;
        const billNo = await commitCounter(client, counterName, nextVal);
        const billId = "bill_" + randomUUID();
        const billItems = g.kind === "food"
          ? g.items.map(foodBillLine)
          : g.items.map((l) => ({ itemName: l.itemName, brand: l.brand, bottleSize: l.bottleSize, price: l.price, qty: l.qty, taxRate: l.taxRate, lineTotal: l.lineTotal, discount: l.discount ?? 0, taxableValue: l.taxableValue ?? l.lineTotal, taxAmount: l.taxAmount ?? 0 }));
        const row = buildBillRow({
          billNo, type: g.kind === "food" ? "FOOD" : "ALCOHOL", tableId: sess.table_id, tableSessionId: sessionId,
          customerName: sess.customer_name, customerPhone: sess.customer_phone, subtotal: g.subtotal, discount: g.discount,
          tax: owner ? 0 : g.tax, roundOff: owner ? 0 : g.roundOff, grandTotal: owner ? 0 : g.total, paymentMethod, createdByUid: caller.uid, createdAt,
          acCharge: g.acCharge, packingCharge: g.packingCharge, chargesTax: g.chargesTax,
          items: (owner ? billItems.map((l: any) => ({ ...l, taxAmount: 0 })) : billItems) as never, note,
        });
        await insertBill(client, billId, row);
        billIds.push(billId);
        bills.push({ type: g.kind === "food" ? "FOOD" : "ALCOHOL", id: billId, bill_no: billNo });
      }

      const oversold = await applyStockWrites(client, stockSnaps, lines.map((l) => ({ itemId: l.itemId, delta: -l.qty })));
      for (const o of oversold) {
        await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "stock.oversold", entityType: "catalog_item", entityId: o.itemId, details: { table_no: sess.table_no, bill_nos: bills.map((x) => x.bill_no), had: o.had, sold: o.sold } });
      }
      await client.query("UPDATE table_sessions SET status='settled', settled_at=$2, settled_bill_ids=$3 WHERE id=$1", [sessionId, createdAt, billIds]);
      await client.query("UPDATE restaurant_tables SET status='available', open_session_id=NULL, updated_at=$2 WHERE id=$1", [sess.table_id, createdAt]);
      const grandTotal = owner ? 0 : settlement.grandTotal;
      await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.settle", entityType: "table_session", entityId: sessionId, details: { table_no: sess.table_no, grand_total: grandTotal, discount: settlement.discount, ...chargeDetails(settlement) } });
      if (owner) await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "owner_account.settle", entityType: "table_session", entityId: sessionId, details: { table_no: sess.table_no, bill_nos: bills.map((x) => x.bill_no), value: settlement.subtotal, note } });

      return { table_no: sess.table_no, session_id: sessionId, bills, subtotal: settlement.subtotal, tax: owner ? 0 : settlement.tax, discount: settlement.discount, grand_total: grandTotal, payment_method: paymentMethod };
    }, BILL_TX);
    refreshRollingSoon();
    return result;
  },

  /**
   * Free a table that was opened but has nothing on it.
   *
   * Tapping a table on the till opens it. Tap the wrong one — or open it to
   * look — and it stayed "occupied" on every till for the rest of the night:
   * an empty table cannot be settled, and nothing else closed it. Only an
   * EMPTY session can be released; anything with a line on it is a sale and
   * goes through Settle. The session row is removed rather than marked, since
   * it never held anything; a foreign key from any bill, ticket or QR order
   * would refuse the delete, which is the backstop.
   */
  /** F2 "Move table": the whole running bill, its waiter orders and their KOT labels go to a free table. */
  async moveTable(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const sessionId = String(body?.session_id ?? "");
    const out = await withTransaction(async (client) => {
      const { sess, to, target } = await lockMove(client, sessionId, String(body?.to_table_id ?? ""));
      assertFreshIfGiven(sess, body?.version);
      if (target || to.status !== "available") throw new HttpError(409, "failed-precondition", `Table ${to.table_no} is not free`);
      await client.query("UPDATE table_sessions SET table_id=$2, table_no=$3 WHERE id=$1", [sessionId, to.id, to.table_no]);
      await client.query("UPDATE restaurant_tables SET status='available', open_session_id=NULL, updated_at=now() WHERE id=$1", [sess.table_id]);
      await client.query("UPDATE restaurant_tables SET status='occupied', open_session_id=$2, updated_at=now() WHERE id=$1", [to.id, sessionId]);
      const orders = (await client.query("UPDATE qr_orders SET table_id=$2, table_no=$3 WHERE table_session_id=$1 RETURNING public_ref, waiter_uid, status", [sessionId, to.id, to.table_no])).rows;
      const tickets = (await client.query("UPDATE kitchen_tickets SET table_label=$3 WHERE (source='qr' AND source_id = ANY($1)) OR (source='counter' AND source_id LIKE $2 || ':%') RETURNING *", [orders.map((o: any) => o.public_ref), sessionId, to.table_no])).rows;
      await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.move", entityType: "table_session", entityId: sessionId, details: { from: sess.table_no, to: to.table_no } });
      return { result: { session_id: sessionId, table_no: to.table_no }, tickets, orders };
    }, TABLE_TX);
    await announceMove(out.tickets, out.orders);
    return out.result;
  },

  /**
   * F2 "Move items": some lines, or part of a line's qty, to another table
   * (opened if free). A waiter order's tag moves only if none of it stays.
   */
  async moveItems(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const picks: any[] = Array.isArray(body?.lines) ? body.lines : [];
    if (!picks.length || picks.length > MAX_BILL_LINES) throw new HttpError(422, "invalid-argument", "Choose the items to move");
    const out = await withTransaction(async (client) => {
      const { sess, to } = await lockMove(client, String(body?.session_id ?? ""), String(body?.to_table_id ?? ""));
      assertFresh(sess, body?.version);
      const items: any[] = [...(sess.items || [])];
      const moved: any[] = [];
      const seen = new Set<number>();
      // #77: served dishes move first, and their served mark goes with them.
      const served: Record<string, number> = { ...(sess.served || {}) };
      const servedMoved: Record<string, number> = {};
      for (const p of picks) {
        // #14: a real, distinct line number - never "constructor", -1 or 1.5.
        if (!Number.isInteger(p?.index) || p.index < 0 || p.index >= items.length || seen.has(p.index)) throw new HttpError(422, "invalid-argument", "Choose the items to move");
        seen.add(p.index);
        const l = items[p.index], qty = Number(p?.qty);
        if (!l || String(l.itemId) !== String(p.item_id) || !Number.isInteger(qty) || qty < 1 || qty > l.qty) {
          throw new HttpError(409, "failed-precondition", "This table's bill has changed. Reload and try again.");
        }
        // `kot` (qty already sent to the kitchen) is split with the qty.
        const part = (q: number, kot?: number) => ({ ...l, qty: q, lineTotal: toPaise(l.price) * q / 100, ...(l.kot != null && { kot }) });
        moved.push(part(qty, Math.min(l.kot, qty)));
        const s = l.src ? 0 : Math.min(qty, served[l.itemId] ?? 0);
        if (s) { served[l.itemId] -= s; servedMoved[l.itemId] = (servedMoved[l.itemId] ?? 0) + s; }
        items[p.index] = part(l.qty - qty, Math.max(0, l.kot - qty));
      }
      const left = items.filter((l) => l.qty > 0);
      const leftRefs = new Set(left.filter((l) => l.src).map((l) => l.src.ref));
      for (const m of moved) if (m.src && leftRefs.has(m.src.ref)) delete m.src;
      const t = sessionTotals(left);
      await client.query("UPDATE table_sessions SET items=$2, subtotal=$3, tax=$4, grand_total=$5, served=$6 WHERE id=$1", [sess.id, JSON.stringify(left), t.subtotal, t.tax, t.grandTotal, JSON.stringify(served)]);
      const { sessionId } = await appendLinesToOpenSession(client, { tableId: to.id, tableNo: to.table_no, customerName: "Walk-in", openedByUid: caller.uid }, moved);
      const there: Record<string, number> = (await client.query("SELECT served FROM table_sessions WHERE id=$1", [sessionId])).rows[0].served ?? {};
      for (const [k, n] of Object.entries(servedMoved)) there[k] = (there[k] ?? 0) + n;
      await client.query("UPDATE table_sessions SET served=$2 WHERE id=$1", [sessionId, JSON.stringify(there)]);
      const tickets: any[] = [];
      /* #48: part of an order, or a counter line, moved: its ticket stays on
         this table, so say so on it, e.g. "1× Chicken Tikka moved to T18". */
      for (const m of moved.filter((x) => !x.src)) {
        tickets.push(...(await client.query(
          `UPDATE kitchen_tickets SET note = concat_ws(E'\n', nullif(note, ''), $2::text), updated_at = now()
            WHERE id = (SELECT id FROM kitchen_tickets WHERE status IN ('QUEUED','PREPARING','READY') AND items @> $3::jsonb
              AND ((source='qr' AND source_id IN (SELECT public_ref FROM qr_orders WHERE table_session_id=$1)) OR (source='counter' AND source_id LIKE $1 || ':%'))
              ORDER BY created_at DESC LIMIT 1) RETURNING *`,
          [sess.id, `${m.qty}× ${m.itemName} moved to ${to.table_no}`, JSON.stringify([{ name: m.itemName }])])).rows);
      }
      const whole = [...new Set(moved.filter((m) => m.src).map((m) => m.src.ref))];
      let orders: any[] = [];
      if (whole.length) {
        orders = (await client.query("UPDATE qr_orders SET table_id=$2, table_no=$3, table_session_id=$4 WHERE public_ref = ANY($1) RETURNING public_ref, waiter_uid, status", [whole, to.id, to.table_no, sessionId])).rows;
        tickets.push(...(await client.query("UPDATE kitchen_tickets SET table_label=$2 WHERE source='qr' AND source_id = ANY($1) RETURNING *", [whole, to.table_no])).rows);
      }
      await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.move_items", entityType: "table_session", entityId: sess.id, details: { from: sess.table_no, to: to.table_no, lines: moved.map((m) => ({ name: m.itemName, qty: m.qty })) } });
      return { result: { session_id: sess.id, to_session_id: sessionId, table_no: to.table_no }, tickets, orders };
    }, TABLE_TX);
    await announceMove(out.tickets, out.orders);
    return out.result;
  },

  async releaseTable(body, event) {
    const caller = assertRole(event as any, [...OPERATIONAL]);
    const sessionId = String(body?.session_id ?? "");
    if (!sessionId) throw new HttpError(422, "invalid-argument", "session_id is required");
    try {
      return await withTransaction(async (client) => {
        // The one lock order (lib/tableSession): the table, then the session.
        const sess = await lockSessionById(client, sessionId);
        if (!sess || sess.status !== "open") throw new HttpError(404, "not-found", "Open table session not found");
        if (Array.isArray(sess.items) && sess.items.length > 0) {
          throw new HttpError(409, "failed-precondition", "This table has items on it — settle it instead.");
        }
        // #46: only a live order holds it; cancelled and rejected ones never do.
        if (!(await releaseIfIdle(client, sess))) throw new HttpError(409, "failed-precondition", "This table has an order waiting on it — accept or reject it first.");
        await auditInTx(client, { actorUid: caller.uid, actorUsername: caller.username || null, actorRole: caller.role, action: "table.release", entityType: "table_session", entityId: sessionId, details: { table_no: sess.table_no } });
        return { table_no: sess.table_no, released: true };
      }, TABLE_TX);
    } catch (e: any) {
      if (e?.code === "23503") throw new HttpError(409, "failed-precondition", "This table has orders against it — settle it instead.");
      throw e;
    }
  },

  /**
   * Cancel a settled bill.
   *
   * A till without this is a till that cannot correct itself: ring table 7's
   * order against table 4, or bill the same walk-in twice, and the day's
   * takings stay wrong forever. Every real POS has a void; the question is
   * only what it does to the record.
   *
   * It does NOT edit the bill. `bills` is UPDATE/DELETE-revoked for this role
   * on purpose (002_privileges.sql), so the void is written as a separate,
   * equally permanent fact in `bill_voids` — the paper equivalent of striking
   * a line through the entry rather than erasing it. The customer's copy
   * still matches the stored row exactly, and who cancelled it, when and why
   * are all on the record.
   *
   * Manager and above only: a void moves money off the books, so it is not a
   * thing a cashier does alone on a busy counter.
   *
   * Stock is deliberately NOT returned. The kitchen has already cooked it; a
   * wrongly-addressed bill does not put the chicken back in the fridge. Stock
   * corrections are a separate, visible act in the menu screen.
   */
  async voidBill(body, event) {
    const caller = assertRole(event as any, ["manager", "admin"] as any);

    const billNo = String(body?.bill_no ?? "").trim();
    const billId = String(body?.bill_id ?? "").trim();
    if (!billNo && !billId) throw new HttpError(422, "invalid-argument", "Which bill? Pass bill_no or bill_id.");

    /* A reason is required, and a real one. "Cancelled" tells whoever reads
       the day's reconciliation nothing at all, and this is the only record
       anyone will ever have of why the money moved. */
    const reason = String(body?.reason ?? "").trim();
    if (reason.length < 4) {
      throw new HttpError(422, "invalid-argument", "Please give a reason for cancelling this bill.");
    }
    if (reason.length > 300) {
      throw new HttpError(422, "invalid-argument", "That reason is too long — keep it under 300 characters.");
    }

    const result = await withTransaction(async (client) => {
      /* A plain SELECT, no row lock. `SELECT ... FOR UPDATE` on `bills`
         needs the UPDATE privilege, which this role deliberately does not
         have — the lock attempt fails with "permission denied for table
         bills". That is the immutability rule doing its job, so the race
         between two managers both hitting Cancel is settled by the PRIMARY
         KEY on bill_voids.bill_id instead: the second INSERT loses, and the
         unique violation is caught below. */
      const res = await client.query(
        billId
          ? "SELECT id, bill_no, grand_total, date_key, type FROM bills WHERE id=$1"
          : "SELECT id, bill_no, grand_total, date_key, type FROM bills WHERE bill_no=$1",
        [billId || billNo],
      );
      const bill = res.rows[0];
      if (!bill) throw new HttpError(404, "not-found", "That bill does not exist.");
      // #70-a: a month saved as its PDF is closed; its bills stay as reported. The
      // month lock waits out an archive in progress (lib/monthReport buildPdf).
      const month = String(bill.date_key).slice(0, 7);
      await client.query("SELECT pg_advisory_xact_lock(hashtext('month:' || $1))", [month]);
      const closed = await client.query("SELECT 1 FROM monthly_reports WHERE month = $1", [month]);
      if (closed.rowCount) throw new HttpError(409, "failed-precondition", "Month closed — can't void a bill from a month already reported.");

      const already = await client.query(
        "SELECT reason, voided_at, voided_by_username FROM bill_voids WHERE bill_id=$1",
        [bill.id],
      );
      if (already.rowCount) {
        const v = already.rows[0];
        throw new HttpError(
          409,
          "already-exists",
          `${bill.bill_no} was already cancelled${v.voided_by_username ? ` by ${v.voided_by_username}` : ""}.`,
        );
      }

      try {
        await client.query(
          `INSERT INTO bill_voids (bill_id, bill_no, grand_total, date_key, reason, voided_by_uid, voided_by_username, voided_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
          [bill.id, bill.bill_no, bill.grand_total, bill.date_key, reason, caller.uid, caller.username || null],
        );
      } catch (err: any) {
        // 23505: another manager cancelled the same bill a moment ago.
        if (err?.code === "23505") {
          throw new HttpError(409, "already-exists", `${bill.bill_no} was already cancelled.`);
        }
        throw err;
      }

      /* The dashboard keeps a summary per closed day (lib/statsService,
         migration 010). That day's figures just changed, so its summary goes
         in the same transaction; it is rebuilt from the bills on next use. */
      await client.query("DELETE FROM stats_day_cache WHERE date_key = $1", [bill.date_key]);

      await auditInTx(client, {
        actorUid: caller.uid,
        actorUsername: caller.username || null,
        actorRole: caller.role,
        action: "bill.void",
        entityType: "bill",
        entityId: bill.id,
        details: { bill_no: bill.bill_no, grand_total: Number(bill.grand_total), type: bill.type, reason },
      });

      // A cancelled direct or cafe sale still cooking: the kitchen stops.
      const closed_ticket = (await client.query(
        "UPDATE kitchen_tickets SET status='CANCELLED', updated_at=now() WHERE source='counter' AND source_id=$1 AND status IN ('QUEUED','PREPARING','READY') RETURNING id", [bill.id])).rows[0]?.id;

      return {
        closed_ticket,
        bill_id: bill.id,
        bill_no: bill.bill_no,
        grand_total: Number(bill.grand_total),
        reason,
        voided_by: caller.username || null,
      };
    });

    // The day's takings just changed, so the dashboard has to be rebuilt.
    refreshRollingSoon();
    const { closed_ticket, ...out } = result;
    if (closed_ticket) await broadcast("kitchen", { type: "ticket.updated", ticket: { id: closed_ticket, status: "CANCELLED" } }).catch((e) => console.error("broadcast failed (non-fatal)", e));
    return out;
  },
});

function sessionRow(row: any) {
  return { id: row.id, tableId: row.table_id, tableNo: row.table_no, customerName: row.customer_name, customerPhone: row.customer_phone, status: row.status, items: row.items, version: row.version };
}
