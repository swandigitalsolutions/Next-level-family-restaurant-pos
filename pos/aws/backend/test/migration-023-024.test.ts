import "./_env";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { buildBillRow, insertBill } from "../src/lib/billDoc";
import { resetDb, seedUser, seedTable } from "./_helpers";

/**
 * 023 (bill charges) and 024 (waiter change requests): additive, idempotent,
 * and enforced by the database, not only by the handlers.
 */
const MIG = join(__dirname, "../../db/migrations");
const sql = (p: string) => readFileSync(join(MIG, p), "utf8");

const code = async (q: string, params: unknown[] = []) => {
  try { await (await getPool()).query(q, params); return "ok"; } catch (e: any) { return e.code as string; }
};

beforeEach(resetDb);

async function plainBill(id: string) {
  const row = buildBillRow({
    billNo: "FOOD-" + id, type: "FOOD", tableId: null, tableSessionId: null, customerName: "-", customerPhone: "-",
    subtotal: 100, discount: 0, tax: 0, grandTotal: 100, paymentMethod: "Cash", createdByUid: null as any, createdAt: new Date(),
    items: [{ itemName: "Dosa", price: 100, qty: 1, lineTotal: 100 }] as never,
  });
  const pool = await getPool();
  const client = await pool.connect();
  try { await insertBill(client as any, "bill_" + id, row); } finally { client.release(); }
}

test("bills has ac_charge, packing_charge and charges_tax defaulting to 0", async () => {
  await plainBill("m1");
  const r = (await (await getPool()).query("SELECT ac_charge, packing_charge, charges_tax FROM bills WHERE id='bill_m1'")).rows[0];
  assert.deepEqual([Number(r.ac_charge), Number(r.packing_charge), Number(r.charges_tax)], [0, 0, 0]);
});

test("a negative charge is refused by the database", async () => {
  await plainBill("m2");
  // bills is append-only for the app; the superuser test connection can still probe the CHECK.
  assert.equal(await code("UPDATE bills SET packing_charge = -1 WHERE id='bill_m2'"), "23514");
  assert.equal(await code("UPDATE bills SET ac_charge = -1 WHERE id='bill_m2'"), "23514");
  assert.equal(await code("UPDATE bills SET charges_tax = -0.01 WHERE id='bill_m2'"), "23514");
});

async function waiterOrder(ref: string, waiterUid: string, tableId: string) {
  await (await getPool()).query(
    `INSERT INTO qr_orders (public_ref, order_no, table_id, table_no, customer_name, status, subtotal, tax, grand_total, pushed_to_bill,
       created_at, updated_at, date_key, items, origin, waiter_uid, waiter_username)
     VALUES ($1,$1,$2,'T1','w','ACCEPTED',100,0,100,true,now(),now(),'2026-12-25','[]','waiter',$3,'w')`,
    [ref, tableId, waiterUid],
  );
}

test("only one PENDING change request per order", async () => {
  const pool = await getPool();
  const w = await seedUser(pool, "waiter", "ravi");
  const t = await seedTable(pool, "T1");
  await waiterOrder("o1", w, t);
  const ins = (status: string) => code(
    "INSERT INTO order_change_requests (order_ref, kind, reason, status, requested_by_uid) VALUES ('o1','delete','gone',$1,$2)", [status, w]);
  assert.equal(await ins("PENDING"), "ok");
  assert.equal(await ins("PENDING"), "23505", "a second open request on one order");
  assert.equal(await ins("APPROVED"), "ok", "decided requests do not count");
  assert.equal(await code("INSERT INTO order_change_requests (order_ref, kind, status, requested_by_uid) VALUES ('o1','rename','APPROVED',$1)", [w]), "23514");
});

test("kitchen tickets and qr orders carry the edit columns", async () => {
  const cols = (await (await getPool()).query(
    `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
      WHERE (table_name='kitchen_tickets' AND column_name IN ('edited_at','edit_changes','edit_seen_at','edit_printed_at'))
         OR (table_name='qr_orders' AND column_name='edited_at')`)).rows.map((r) => r.c).sort();
  assert.deepEqual(cols, ["kitchen_tickets.edit_changes", "kitchen_tickets.edit_printed_at", "kitchen_tickets.edit_seen_at", "kitchen_tickets.edited_at", "qr_orders.edited_at"]);
});

test("migrations 023 and 024 run twice without error", async () => {
  const pool = await getPool();
  await pool.query(sql("023_bill_charges.sql"));
  await pool.query(sql("024_order_change_requests.sql"));
});
