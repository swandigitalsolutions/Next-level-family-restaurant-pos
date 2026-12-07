import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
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
  const saved = await cashier.queries("saveTableSession", { id: sessionId, version: await sessionVersion(sessionId), items: lines });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return sessionId;
}

/** Half-up tax on an integer paise amount, exact (no binary-float drift at .005). */
const taxPaise = (taxable: number, rate: number) => Math.round((taxable * Math.round(rate * 1000)) / 100000);

/**
 * The integrity rule for a stored bill row (T-06, CGST Act s.15(3)(a)):
 * an ALC bill's discount is spread over its lines, each line is taxed on
 * (line total − its share of the discount), rounded per line, and the
 * shares add up to exactly the bill's discount.
 */
function assertBillInvariants(b: any) {
  const items: any[] = b.items;
  const lineSum = items.reduce((s, i) => s + paise(i.lineTotal), 0);
  assert.equal(paise(b.subtotal), lineSum, `${b.bill_no}: subtotal = Σ lines`);
  if (b.type === "ALCOHOL") {
    const shares = items.map((i) => paise(i.discount ?? 0));
    assert.equal(shares.reduce((s, x) => s + x, 0), paise(b.discount), `${b.bill_no}: line discounts add up to the bill discount`);
    items.forEach((i, k) => assert.ok(shares[k] >= 0 && shares[k] <= paise(i.lineTotal), `${b.bill_no}: line ${k} share within its line`));
    const lineTax = items.reduce((s, i, k) => s + taxPaise(paise(i.lineTotal) - shares[k], Number(i.taxRate || 0)), 0);
    assert.equal(paise(b.tax), lineTax, `${b.bill_no}: tax = Σ per-line tax on the discounted value`);
  }
  // Round-off (014): the payable is rounded to the nearest rupee, half-up.
  const payable = paise(b.subtotal) + paise(b.tax) - paise(b.discount);
  assert.equal(paise(b.round_off), Math.round(payable / 100) * 100 - payable, `${b.bill_no}: round-off to the nearest rupee`);
  assert.equal(paise(b.grand_total), payable + paise(b.round_off), `${b.bill_no}: grand = sub + tax − discount + round-off`);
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
  const manager = await as("manager");

  // food 333 + 2×45.5 = 424.00; bar 2×249.99 + 175 = 674.98; subtotal 1098.98
  const lines = [{ item_id: dal, qty: 1 }, { item_id: naan, qty: 2 }, { item_id: beer, qty: 2 }, { item_id: peg, qty: 1 }];
  const discounts = [0, 0.01, 0.03, 1, 33.33, 99.99, 100.01, 549.49, 1098.97, 1098.98];
  for (const [i, discount] of discounts.entries()) {
    const sessionId = await tableWith(cashier, `M${i}`, lines);
    // Over 20% of the bill (₹219.79) is a manager's call (#50).
    const res = await (discount > 219.79 ? manager : cashier).billing("settleTable", { session_id: sessionId, discount });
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

test("QA-M3 (T-06) a 100% discount on a mixed table leaves nothing to pay: no taxable value, no tax", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Bar");
  const thali = await seedItem(pool, { kind: "food", categoryId: food, name: "Thali", price: 250 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Beer", price: 250, taxRate: 18 });
  const cashier = await as("billing");
  const sessionId = await tableWith(cashier, "T9", [{ item_id: thali, qty: 1 }, { item_id: beer, qty: 2 }]);

  const res = await (await as("manager")).billing("settleTable", { session_id: sessionId, discount: 750 }); // a full discount is a manager's (#36)
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const bills = (await pool.query("SELECT * FROM bills WHERE table_session_id=$1 ORDER BY type DESC", [sessionId])).rows;
  for (const b of bills) assertBillInvariants(b);
  assert.equal(paise(bills[0].grand_total), 0, "FOOD bill fully discounted");
  assert.equal(paise(bills[1].tax), 0, "ALC bill: the taxable value is 0, so is the tax");
  assert.equal(paise(bills[1].grand_total), 0);
  assert.equal(paise(res.body.grand_total), 0);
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
  // T-06: the 10.10 discount is spread over the two lines by value (largest
  // remainder): wine 99999 × 1010 / 189214 = 533.79 → 534, whisky 476.20 → 476.
  // wine taxable 994.65 × 18% = 179.037 → 179.04; whisky 887.39 × 22.5% = 199.66275 → 199.66
  assert.equal(paise(byType.ALCOHOL.subtotal), 189214);
  assert.deepEqual(byType.ALCOHOL.items.map((i: any) => paise(i.discount)), [534, 476]);
  assert.equal(paise(byType.ALCOHOL.tax), 17904 + 19966);
  assert.equal(paise(byType.ALCOHOL.grand_total), 226100, "189214 + 37870 − 1010 = 2260.74, rounded to the rupee");
  assert.equal(paise(byType.CAFE.grand_total), 8800, "cafe ignores a client tax_percent: 87.50, rounded half-up");
});

/* QA-D2: the tills offer Cash / Card / UPI only, but the server used to store
   any string as the payment method, of any length, and the dashboard's "by
   payment" breakdown groups on it. Fixed by Security (lib/money
   paymentMethodOf, merged from main 0e008c2); this test was a `todo` until then. */
test("QA-M6 the payment method is one of Cash, Card or UPI; anything else is refused", async () => {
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

/* ── T-06: GST on the post-discount value (CGST Act s.15(3)(a)) ─────────── */

async function barAndKitchen(foodPrice: number, barPrice: number) {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Bar");
  return {
    pool,
    dish: await seedItem(pool, { kind: "food", categoryId: food, name: "Dish", price: foodPrice }),
    drink: await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Drink", price: barPrice, taxRate: 18 }),
  };
}

test("T-06a the tester's table: ₹100 off food 280 + drinks 500 taxes the drinks on 435.90, i.e. ₹78.46", async () => {
  const { pool, dish, drink } = await barAndKitchen(280, 250);
  const cashier = await as("billing");
  const sessionId = await tableWith(cashier, "T6", [{ item_id: dish, qty: 1 }, { item_id: drink, qty: 2 }]);
  const res = await cashier.billing("settleTable", { session_id: sessionId, discount: 100 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [f, a] = (await pool.query("SELECT * FROM bills WHERE table_session_id=$1 ORDER BY type DESC", [sessionId])).rows;
  for (const b of [f, a]) assertBillInvariants(b);
  assert.equal(paise(f.discount), 3590);
  assert.equal(paise(f.grand_total), 24400, "244.10, rounded to the rupee");
  assert.equal(paise(a.discount), 6410, "₹64.10 of the discount is the drinks'");
  assert.equal(paise(a.tax), 7846, "18% of (500 − 64.10) = 78.462 → 78.46, not 90.00");
  assert.equal(paise(a.grand_total), 51400, "500 − 64.10 + 78.46 = 514.36, rounded to the rupee");
  assert.equal(paise(res.body.tax), 7846);
  assert.equal(paise(res.body.grand_total), 24400 + 51400, "the reply matches the two stored bills");
});

test("T-06b a counter bar bill with a discount is taxed on the discounted value; without one, nothing changes", async () => {
  const { pool, drink } = await barAndKitchen(100, 250);
  const cashier = await as("billing");
  const plain = await cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: drink, qty: 2 }] });
  const off = await cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: drink, qty: 2 }], discount: 64.1 });
  for (const r of [plain, off]) assert.equal(r.status, 200, JSON.stringify(r.body));
  const rows = (await pool.query("SELECT * FROM bills ORDER BY bill_no")).rows;
  for (const b of rows) assertBillInvariants(b);
  assert.deepEqual(rows.map((b) => paise(b.tax)), [9000, 7846]);
  assert.deepEqual(rows.map((b) => paise(b.grand_total)), [59000, 51400]);
});

test("T-06c a discount that lands wholly on the food bill leaves the drinks taxed in full", async () => {
  const { pool, dish, drink } = await barAndKitchen(600, 250);
  const cashier = await as("billing");
  const sessionId = await tableWith(cashier, "T7", [{ item_id: dish, qty: 1 }, { item_id: drink, qty: 1 }]);
  // 0.01 × 600/850 = 0.0071 → the one paisa goes to FOOD; the ALC share is 0.
  const res = await cashier.billing("settleTable", { session_id: sessionId, discount: 0.01 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [f, a] = (await pool.query("SELECT * FROM bills WHERE table_session_id=$1 ORDER BY type DESC", [sessionId])).rows;
  for (const b of [f, a]) assertBillInvariants(b);
  assert.equal(paise(f.discount), 1);
  assert.equal(paise(a.discount), 0);
  assert.equal(paise(a.tax), 4500, "18% of the full 250");

  // A food-only counter bill with a discount: still no tax at all.
  const food = await cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dish, qty: 1 }], discount: 50 });
  assert.equal(food.status, 200);
  assert.equal(paise((await pool.query("SELECT tax FROM bills WHERE id=$1", [food.body.id])).rows[0].tax), 0);
});

test("T-06d rounding at exactly half a paisa goes up, on the counter and at a table alike", async () => {
  // 300 − 24.75 = 275.25 taxable; 275.25 × 18% = 49.545 exactly → 49.55 (half-up).
  const { pool, drink } = await barAndKitchen(100, 300);
  const cashier = await as("billing");
  const counter = await cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: drink, qty: 1 }], discount: 24.75 });
  assert.equal(counter.status, 200, JSON.stringify(counter.body));
  const sessionId = await tableWith(cashier, "T8", [{ item_id: drink, qty: 1 }]);
  const settled = await cashier.billing("settleTable", { session_id: sessionId, discount: 24.75 });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  const rows = (await pool.query("SELECT * FROM bills ORDER BY bill_no")).rows;
  for (const b of rows) assertBillInvariants(b);
  assert.deepEqual(rows.map((b) => paise(b.tax)), [4955, 4955]);
  assert.deepEqual(rows.map((b) => paise(b.grand_total)), [32500, 32500], "324.80, rounded to the rupee");
});

test("T-06e each ALC line records its share of the discount, its taxable value and its tax", async () => {
  const { pool, drink } = await barAndKitchen(100, 250);
  const cashier = await as("billing");
  const r = await cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: drink, qty: 2 }], discount: 64.1 });
  assert.equal(r.status, 200);
  const [line] = (await pool.query("SELECT items FROM bills WHERE id=$1", [r.body.id])).rows[0].items;
  assert.equal(paise(line.discount), 6410);
  assert.equal(paise(line.taxableValue), 43590);
  assert.equal(paise(line.taxAmount), 7846);
});

/* ── T-12: the QR order is stored at exactly what the guest's cart shows ── */
test("T-12 a QR order of 2 × Achari Chicken Tikka + Veg Roll + Kingfisher is stored at 730 + 45 tax = 775", async () => {
  const { handler: qrApi } = await import("../src/handlers/http/qrApi");
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Beer");
  const tikka = await seedItem(pool, { kind: "food", categoryId: food, name: "Achari Chicken Tikka", price: 200 });
  const roll = await seedItem(pool, { kind: "food", categoryId: food, name: "Veg Roll", price: 80 });
  const kf = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Kingfisher Premium", price: 250, taxRate: 18 });
  const tableId = await seedTable(pool, "Q12");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tableId])).rows[0].qr_token;
  const items = [{ id: tikka, kind: "food", qty: 2 }, { id: roll, kind: "food", qty: 1 }, { id: kf, kind: "alcohol", qty: 1 }];
  const res: any = await qrApi({
    rawPath: "/api/qr/orders", body: JSON.stringify({ token, items }), isBase64Encoded: false, headers: {}, queryStringParameters: {},
    requestContext: { http: { method: "POST", sourceIp: "10.9.9.9" } },
  } as any);
  assert.equal(res.statusCode, 201, res.body);
  const row = (await pool.query("SELECT subtotal, tax, grand_total, items FROM qr_orders")).rows[0];
  assert.deepEqual([paise(row.subtotal), paise(row.tax), paise(row.grand_total)], [73000, 4500, 77500]);
  // The displayed formula (web lib/billMath): Σ line + Σ per-line half-up tax on alcohol.
  const shown = row.items.reduce((s: number, l: any) => s + paise(l.lineTotal) + (l.kind === "alcohol" ? taxPaise(paise(l.lineTotal), l.taxRate) : 0), 0);
  assert.equal(paise(row.grand_total), shown);
});
