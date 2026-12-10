import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { randomUUID } from "crypto";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as kitchenHandler } from "../src/handlers/callable/kitchen";
import { handler as qrAdmin } from "../src/handlers/callable/qrOrdersAdmin";
import { handler as websiteAdmin } from "../src/handlers/callable/websiteOrdersAdmin";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as queries } from "../src/handlers/callable/queries";
import { dateKey, toPositiveInt, ValidationError } from "../src/lib/money";
import { RESTAURANT_TZ } from "../src/lib/config";

/**
 * Findings of the 21 Nov 2026 audit (docs/audit/BUG_FIX_REPORT.md).
 *
 * F-1  Cancelling an accepted order left its ticket on the kitchen screen.
 * F-2  An order the kitchen had handed over could be cancelled, and then never
 *      billed; the cancel was not in the audit log.
 * F-3  The reception board never showed the kitchen's progress.
 * F-4  A staff bill silently truncated a fractional quantity (2.5 -> 2).
 */

before(async () => { await getPool(); });
beforeEach(async () => { orderSeq = 8; await resetDb(); });

async function as(handler: (e: any) => Promise<any>, role: string, action: string, body: unknown) {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  const res: any = await handler(fakeEvent({ role, action, body, uid, username: role + "_user" }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

let orderSeq = 8;
async function seedQrOrder() {
  const pool = await getPool();
  const tableId = await seedTable(pool, "T" + Math.floor(Math.random() * 1e6));
  const ref = randomUUID().replace(/-/g, "");
  await pool.query(
    `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, customer_name, status, subtotal, tax, grand_total, pushed_to_bill, created_at, updated_at, date_key, items)
     VALUES ($1,$4,$2,'T9','Guest','NEW',260,0,260,false,now(),now(),$5,$3)`,
    // Today: an order from a past day is closed by the day close (#27).
    [ref, tableId, JSON.stringify([{ itemName: "Biryani", kind: "food", qty: 1, price: 260, lineTotal: 260 }]), `QR-${String(++orderSeq).padStart(6, "0")}`, dateKey(new Date(), RESTAURANT_TZ)],
  );
  return ref;
}

async function acceptToKitchen(ref: string, source: "qr" | "website" = "qr") {
  const r = await as(kitchenHandler, "billing", "acceptOrderToKitchen", { source, id: ref });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
}

/** How the kitchen screen shows a ticket (#30: a cancelled one stays 10 minutes, marked). */
async function shownAs(id: string): Promise<string | undefined> {
  const r = await as(queries, "kitchen", "listKitchenTickets", { scope: "open" });
  return r.body.tickets.find((t: any) => t.id === id)?.status;
}
async function openTickets(): Promise<string[]> {
  const r = await as(queries, "kitchen", "listKitchenTickets", { scope: "open" });
  return r.body.tickets.map((t: any) => t.id);
}

/* ── F-1 ──────────────────────────────────────────────────────────────── */

test("F-1: cancelling an accepted QR order takes its ticket off the kitchen screen", async () => {
  const ref = await seedQrOrder();
  const ticket = await acceptToKitchen(ref);
  assert.deepEqual(await openTickets(), [ticket]);

  const c = await as(qrAdmin, "billing", "setQrOrderStatus", { ref, status: "CANCELLED" });
  assert.equal(c.status, 200, JSON.stringify(c.body));

  // #30 (R1-23): it stays on the kitchen screen, marked CANCELLED, so the cook stops; not as a live ticket.
  const shown = (await as(queries, "kitchen", "listKitchenTickets", { scope: "open" })).body.tickets;
  assert.deepEqual(shown.map((t: any) => [t.id, t.status]), [[ticket, "CANCELLED"]]);
  // ...for 10 minutes, then it leaves the board.
  await (await getPool()).query("UPDATE kitchen_tickets SET updated_at = now() - interval '11 minutes' WHERE id=$1", [ticket]);
  assert.deepEqual(await openTickets(), [], "gone after 10 minutes");
  const pool = await getPool();
  const t = (await pool.query("SELECT status FROM kitchen_tickets WHERE id=$1", [ticket])).rows[0];
  assert.equal(t.status, "CANCELLED", "kept as history, not deleted, not passed off as DONE");
  const o = (await pool.query("SELECT status, kitchen_status FROM qr_orders WHERE public_ref=$1", [ref])).rows[0];
  assert.deepEqual(o, { status: "CANCELLED", kitchen_status: "CANCELLED" });
});

test("F-1: the kitchen cannot move a cancelled ticket on", async () => {
  const ref = await seedQrOrder();
  const ticket = await acceptToKitchen(ref);
  await as(qrAdmin, "billing", "setQrOrderStatus", { ref, status: "CANCELLED" });
  for (const to of ["PREPARING", "READY", "DONE"]) {
    const r = await as(kitchenHandler, "kitchen", "setKitchenTicketStatus", { id: ticket, status: to });
    assert.equal(r.status, 409, `${to}: ${JSON.stringify(r.body)}`);
  }
});

test("F-1: cancelling a NEW order (never accepted) still works and touches no ticket", async () => {
  const ref = await seedQrOrder();
  const c = await as(qrAdmin, "billing", "setQrOrderStatus", { ref, status: "CANCELLED" });
  assert.equal(c.status, 200);
  const pool = await getPool();
  assert.equal((await pool.query("SELECT count(*)::int n FROM kitchen_tickets")).rows[0].n, 0);
});

test("F-1: a cooking or ready order can still be cancelled (the guest left)", async () => {
  for (const reached of ["PREPARING", "READY"]) {
    const ref = await seedQrOrder();
    const ticket = await acceptToKitchen(ref);
    await as(kitchenHandler, "kitchen", "setKitchenTicketStatus", { id: ticket, status: reached });
    const c = await as(qrAdmin, "billing", "setQrOrderStatus", { ref, status: "CANCELLED" });
    assert.equal(c.status, 200, `${reached}: ${JSON.stringify(c.body)}`);
    assert.equal(await shownAs(ticket), "CANCELLED", "on the screen as Stop, not as live (#30)");
  }
});

/* ── F-2 ──────────────────────────────────────────────────────────────── */

test("F-2: an order the kitchen has handed over cannot be cancelled, and can still be billed", async () => {
  const ref = await seedQrOrder();
  const ticket = await acceptToKitchen(ref);
  await as(kitchenHandler, "kitchen", "setKitchenTicketStatus", { id: ticket, status: "DONE" });

  const c = await as(qrAdmin, "billing", "setQrOrderStatus", { ref, status: "CANCELLED" });
  assert.equal(c.status, 409);
  assert.match(c.body.error.message, /handed this order over/);

  const push = await as(qrAdmin, "billing", "pushQrOrderToBill", { ref });
  assert.equal(push.status, 200, "the served food still reaches a bill: " + JSON.stringify(push.body));
  // #73: putting a guest order on the bill is audited.
  const a = (await (await getPool()).query("SELECT actor_role, details FROM audit_log WHERE action='qr_order.push' AND entity_id=$1", [ref])).rows;
  assert.deepEqual(a, [{ actor_role: "billing", details: { order_no: "QR-000009", table_no: a[0]?.details.table_no, grand_total: 260 } }]);
});

test("F-2: a QR cancel is written to the audit log with who, what and how much", async () => {
  const ref = await seedQrOrder();
  await acceptToKitchen(ref);
  await as(qrAdmin, "manager", "setQrOrderStatus", { ref, status: "CANCELLED" });
  const pool = await getPool();
  const a = (await pool.query("SELECT actor_role, actor_username, entity_id, details FROM audit_log WHERE action='qr_order.cancel'")).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].actor_role, "manager");
  assert.equal(a[0].entity_id, ref);
  assert.equal(a[0].details.order_no, "QR-000009");
  assert.equal(a[0].details.grand_total, 260);
  assert.equal(a[0].details.kitchen_status, "QUEUED");
});

test("F-1/F-2: a website order follows the same rules", async () => {
  const pool = await getPool();
  const mk = async () => {
    const id = "wo_" + randomUUID();
    await pool.query(
      `INSERT INTO website_orders (id, ref, status, payment_status, customer, fulfillment, items, subtotal_paise, total_paise, advance_paise, balance_paise, date_key)
       VALUES ($1,$2,'CONFIRMED','ADVANCE_PAID','{"name":"W"}','{"type":"pickup"}',$3,26000,26000,13000,13000,'2026-11-21')`,
      [id, "WEB-" + id.slice(-6), JSON.stringify([{ itemId: "x", name: "Biryani", kind: "food", qty: 1, unitPricePaise: 26000, lineTotalPaise: 26000 }])],
    );
    return id;
  };
  const a = await mk();
  const ta = await acceptToKitchen(a, "website");
  const ca = await as(websiteAdmin, "billing", "setWebsiteOrderStatus", { order_id: a, status: "CANCELLED" });
  assert.equal(ca.status, 200, JSON.stringify(ca.body));
  assert.equal(await shownAs(ta), "CANCELLED");

  const b = await mk();
  const tb = await acceptToKitchen(b, "website");
  await as(kitchenHandler, "kitchen", "setKitchenTicketStatus", { id: tb, status: "DONE" });
  const cb = await as(websiteAdmin, "billing", "setWebsiteOrderStatus", { order_id: b, status: "CANCELLED" });
  assert.equal(cb.status, 409);
});

/* ── F-3 ──────────────────────────────────────────────────────────────── */

test("F-3: the reception board is told where each order really is", async () => {
  const ref = await seedQrOrder();
  const ticket = await acceptToKitchen(ref);
  const shown = async () => (await as(queries, "billing", "qrAdminOrders", { scope: "all" })).body.orders.find((o: any) => o.public_ref === ref);
  assert.equal((await shown()).effective_status, "ACCEPTED");
  for (const [to, expect] of [["PREPARING", "PREPARING"], ["READY", "READY"], ["DONE", "SERVED"]]) {
    await as(kitchenHandler, "kitchen", "setKitchenTicketStatus", { id: ticket, status: to });
    const o = await shown();
    assert.equal(o.effective_status, expect, `kitchen ${to}`);
    assert.equal(o.status, "ACCEPTED", "the stored status (what Cancel / Mark served act on) is unchanged");
  }
});

/* ── F-4 ──────────────────────────────────────────────────────────────── */

test("F-4: toPositiveInt refuses fractions instead of truncating them", () => {
  for (const v of [2.5, 1.9, 0.5, NaN, Infinity]) {
    assert.throws(() => toPositiveInt(v, "qty"), ValidationError, String(v));
  }
  assert.equal(toPositiveInt(3, "qty"), 3);
  assert.equal(toPositiveInt(2.0, "qty"), 2, "2.0 is the integer 2 in JS");
  assert.equal(toPositiveInt("4", "qty"), 4);
});

test("F-4: a counter bill with qty 2.5 is refused, not billed as 2", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food", "Mains");
  const item = await seedItem(pool, { kind: "food", categoryId: cat, name: "Biryani", price: 260 });
  const r = await as(billing, "billing", "createBill", { type: "FOOD", items: [{ item_id: item, qty: 2.5 }] });
  assert.equal(r.status, 422, JSON.stringify(r.body));
  assert.match(r.body.error.message, /whole number/);
  assert.equal((await pool.query("SELECT count(*)::int n FROM bills")).rows[0].n, 0);
});

test("F-4: a table line with qty 1.5 is refused", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food", "Mains");
  const item = await seedItem(pool, { kind: "food", categoryId: cat, name: "Biryani", price: 260 });
  const tableId = await seedTable(pool, "T2");
  const open = await as(billing, "billing", "openTable", { table_id: tableId });
  const r = await as(queries, "billing", "saveTableSession", { id: open.body.session.id, version: await sessionVersion(open.body.session.id), items: [{ item_id: item, qty: 1.5 }] });
  assert.equal(r.status, 422, JSON.stringify(r.body));
});
