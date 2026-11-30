import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent } from "./_helpers";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as queries } from "../src/handlers/callable/queries";

/**
 * QA-03 exact money (AWS migration regression pack).
 *
 * Every amount is checked in integer paise, read back from the stored bill
 * rows, not only from the handler's reply. The invariants are the ones the
 * project's own integrity tool enforces (pos/tools/verify/db-integrity.cjs):
 *   subtotal = Σ line, tax = Σ round(line × rate / 100, 2), grand = sub + tax − discount,
 *   and no FOOD/CAFE bill carries tax.
 */

before(async () => { await getPool(); });
beforeEach(resetDb);

const paise = (x: unknown) => Math.round(Number(x) * 100);

async function as(role: string) {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  return {
    async billing(action: string, body: unknown) {
      const res: any = await billing(fakeEvent({ role, uid, action, body }));
      return { status: res.statusCode as number, body: JSON.parse(res.body) };
    },
    async queries(action: string, body: unknown) {
      const res: any = await queries(fakeEvent({ role, uid, action, body }));
      return { status: res.statusCode as number, body: JSON.parse(res.body) };
    },
  };
}

/** Open a table, put the lines on it the way the till does (item ids only), return the session id. */
async function tableWith(cashier: Awaited<ReturnType<typeof as>>, tableNo: string, lines: Array<{ item_id: string; qty: number }>) {
  const pool = await getPool();
  const tableId = await seedTable(pool, tableNo);
  const open = await cashier.billing("openTable", { table_id: tableId });
  assert.equal(open.status, 200, JSON.stringify(open.body));
  const sessionId = open.body.session.id as string;
  const saved = await cashier.queries("saveTableSession", { id: sessionId, items: lines });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return sessionId;
}

/** The integrity tool's rule, applied to a stored bill row. */
function assertBillInvariants(b: any) {
  const items: any[] = b.items;
  const lineSum = items.reduce((s, i) => s + paise(i.lineTotal), 0);
  const lineTax = items.reduce((s, i) => s + Math.round(paise(i.lineTotal) * Number(i.taxRate || 0) / 100), 0);
  assert.equal(paise(b.subtotal), lineSum, `${b.bill_no}: subtotal = Σ lines`);
  assert.equal(paise(b.tax), lineTax, `${b.bill_no}: tax = Σ per-line tax (db-integrity rule)`);
  assert.equal(paise(b.grand_total), paise(b.subtotal) + paise(b.tax) - paise(b.discount), `${b.bill_no}: grand = sub + tax − discount`);
  assert.ok(paise(b.grand_total) >= 0, `${b.bill_no}: never negative`);
  if (b.type !== "ALCOHOL") assert.equal(paise(b.tax), 0, `${b.bill_no}: only alcohol is taxed`);
}

test("QA-M1 the same bar cart is taxed the same at the counter and at a table (per-line rounding)", async () => {
  const pool = await getPool();
  const bar = await seedCategory(pool, "alcohol", "Bar");
  // Prices with paise make per-line rounding visible: 10.03 × 18% = 1.8054 per line.
  const ids = await Promise.all(["Gin", "Rum", "Vodka"].map((name) => seedItem(pool, { kind: "alcohol", categoryId: bar, name, price: 10.03, taxRate: 18 })));
  const cashier = await as("billing");

  const counter = await cashier.billing("createBill", { type: "ALCOHOL", items: ids.map((id) => ({ item_id: id, qty: 1 })) });
  assert.equal(counter.status, 200, JSON.stringify(counter.body));
  const sessionId = await tableWith(cashier, "T1", ids.map((id) => ({ item_id: id, qty: 1 })));
  const settled = await cashier.billing("settleTable", { session_id: sessionId });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));

  const rows = (await pool.query("SELECT * FROM bills WHERE type='ALCOHOL' ORDER BY bill_no")).rows;
  assert.equal(rows.length, 2);
  const [atCounter, atTable] = rows;
  assert.equal(paise(atCounter.tax), 543, "counter: 3 × round(1.8054) = 5.43");
  assert.equal(paise(atTable.tax), paise(atCounter.tax), "a table must charge the same tax as the counter for the same drinks");
  for (const b of rows) assertBillInvariants(b);
  assert.equal(paise(settled.body.tax), paise(atTable.tax), "the settle reply matches the stored bill");
});

test("QA-M2 a mixed table's discount splits pro-rata and the parts add up to the exact paisa, for awkward amounts", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Bar");
  const dal = await seedItem(pool, { kind: "food", categoryId: food, name: "Dal", price: 333 });
  const naan = await seedItem(pool, { kind: "food", categoryId: food, name: "Naan", price: 45.5 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Beer", price: 249.99, taxRate: 18 });
  const peg = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Peg", price: 175, taxRate: 22.5 });
  const cashier = await as("billing");

  // food 333 + 2×45.5 = 424.00; bar 2×249.99 + 175 = 674.98; subtotal 1098.98
  const lines = [{ item_id: dal, qty: 1 }, { item_id: naan, qty: 2 }, { item_id: beer, qty: 2 }, { item_id: peg, qty: 1 }];
  const discounts = [0, 0.01, 0.03, 1, 33.33, 99.99, 100.01, 549.49, 1098.97, 1098.98];
  for (const [i, discount] of discounts.entries()) {
    const sessionId = await tableWith(cashier, `M${i}`, lines);
    const res = await cashier.billing("settleTable", { session_id: sessionId, discount });
    assert.equal(res.status, 200, `discount ${discount}: ${JSON.stringify(res.body)}`);
    const bills = (await pool.query("SELECT * FROM bills WHERE table_session_id=$1 ORDER BY type DESC", [sessionId])).rows;
    assert.deepEqual(bills.map((b) => b.type), ["FOOD", "ALCOHOL"], "a mixed table settles into exactly one FOOD and one ALC bill");
    const [f, a] = bills;
    for (const b of bills) assertBillInvariants(b);

    assert.equal(paise(f.subtotal), 42400);
    assert.equal(paise(a.subtotal), 67498);
    assert.equal(paise(f.discount) + paise(a.discount), paise(discount), `discount ${discount}: parts sum to the discount entered`);
    // Pro-rata on the first group (rounded to the paisa), remainder on the last.
    assert.equal(paise(f.discount), Math.round((paise(discount) * 42400) / 109898), `discount ${discount}: food share is pro-rata`);
    assert.equal(
      paise(f.grand_total) + paise(a.grand_total),
      paise(res.body.grand_total),
      `discount ${discount}: the two bills add up to the total the cashier was shown`,
    );
    assert.equal(paise(res.body.discount), paise(discount));
  }
});

test("QA-M3 a 100% discount on a mixed table leaves exactly the bar tax to pay, never a negative bill", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Bar");
  const thali = await seedItem(pool, { kind: "food", categoryId: food, name: "Thali", price: 250 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Beer", price: 250, taxRate: 18 });
  const cashier = await as("billing");
  const sessionId = await tableWith(cashier, "T9", [{ item_id: thali, qty: 1 }, { item_id: beer, qty: 2 }]);

  const res = await cashier.billing("settleTable", { session_id: sessionId, discount: 750 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const bills = (await pool.query("SELECT * FROM bills WHERE table_session_id=$1 ORDER BY type DESC", [sessionId])).rows;
  for (const b of bills) assertBillInvariants(b);
  assert.equal(paise(bills[0].grand_total), 0, "FOOD bill fully discounted");
  assert.equal(paise(bills[1].grand_total), 9000, "ALC bill: only the 18% tax on 500 remains");
  assert.equal(paise(res.body.grand_total), 9000);
});

test("QA-M4 a discount one paisa above the subtotal is refused: nothing billed, no number used, table still open", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const thali = await seedItem(pool, { kind: "food", categoryId: food, name: "Thali", price: 250 });
  const cashier = await as("billing");
  const sessionId = await tableWith(cashier, "T4", [{ item_id: thali, qty: 2 }]);

  const res = await cashier.billing("settleTable", { session_id: sessionId, discount: 500.01 });
  assert.equal(res.status, 422, JSON.stringify(res.body));
  assert.equal((await pool.query("SELECT count(*)::int n FROM bills")).rows[0].n, 0);
  assert.equal((await pool.query("SELECT status FROM table_sessions WHERE id=$1", [sessionId])).rows[0].status, "open");
  const counter = (await pool.query("SELECT value FROM counters WHERE name='foodBill'")).rows[0];
  assert.equal(Number(counter?.value ?? 0), 0, "a refused settle must not burn a bill number");

  // Counter bill: the same rule, and a negative discount is refused too.
  for (const discount of [500.01, -1]) {
    const counterRes = await cashier.billing("createBill", { type: "FOOD", items: [{ item_id: thali, qty: 2 }], discount });
    assert.equal(counterRes.status, 422, `discount ${discount}`);
  }
  assert.equal((await pool.query("SELECT count(*)::int n FROM bills")).rows[0].n, 0);
});

test("QA-M5 counter bills: alcohol taxed per line at the menu rate, food and cafe never, totals exact in paise", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Bar");
  const cafe = await seedCategory(pool, "cafe", "Cafe");
  const dosa = await seedItem(pool, { kind: "food", categoryId: food, name: "Dosa", price: 99.5 });
  const wine = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Wine", price: 333.33, taxRate: 18 });
  const whisky = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Whisky", price: 127.45, taxRate: 22.5 });
  const tea = await seedItem(pool, { kind: "cafe", categoryId: cafe, name: "Tea", price: 12.5 });
  const cashier = await as("billing");

  const f = await cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 3 }], discount: 0.5 });
  const a = await cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: wine, qty: 3 }, { item_id: whisky, qty: 7 }], discount: 10.1 });
  const c = await cashier.billing("createBill", { type: "CAFE", items: [{ item_id: tea, qty: 7 }], tax_percent: 18 });
  for (const r of [f, a, c]) assert.equal(r.status, 200, JSON.stringify(r.body));

  const rows = (await pool.query("SELECT * FROM bills ORDER BY created_at")).rows;
  for (const b of rows) assertBillInvariants(b);
  const byType = Object.fromEntries(rows.map((b) => [b.type, b]));
  assert.equal(paise(byType.FOOD.grand_total), 29800, "3 × 99.50 − 0.50");
  // wine 999.99 → tax 179.9982 → 180.00; whisky 892.15 → tax 200.73375 → 200.73
  assert.equal(paise(byType.ALCOHOL.subtotal), 189214);
  assert.equal(paise(byType.ALCOHOL.tax), 18000 + 20073);
  assert.equal(paise(byType.ALCOHOL.grand_total), 189214 + 38073 - 1010);
  assert.equal(paise(byType.CAFE.grand_total), 8750, "cafe ignores a client tax_percent");
});

/* QA-D2 (open, assigned via the QA report): the tills offer Cash / Card / UPI
   only (web Billing.tsx, Cafe.tsx), but the server stores any string as the
   payment method, of any length. The dashboard's "by payment" breakdown
   (lib/statsService) groups on it, so one stray value splits the day's
   reconciliation. Marked `todo` so it runs and is reported without turning
   the suite red until the fix is assigned; remove the option once fixed. */
test("QA-M6 the payment method is one of Cash, Card or UPI; anything else is refused", { todo: "QA-D2 open: server accepts any payment_method" }, async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const dosa = await seedItem(pool, { kind: "food", categoryId: food, name: "Dosa", price: 100 });
  const cashier = await as("billing");
  for (const method of ["Cash", "Card", "UPI"]) {
    const ok = await cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }], payment_method: method });
    assert.equal(ok.status, 200, method);
  }
  for (const method of ["Bitcoin", "x".repeat(5000)]) {
    const res = await cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }], payment_method: method });
    assert.equal(res.status, 422, `payment_method ${JSON.stringify(method.slice(0, 12))} should be refused`);
  }
  const methods = (await pool.query("SELECT DISTINCT payment_method FROM bills ORDER BY 1")).rows.map((r) => r.payment_method);
  assert.deepEqual(methods, ["Card", "Cash", "UPI"]);
});
