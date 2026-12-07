import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { randomUUID } from "crypto";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as queries } from "../src/handlers/callable/queries";
import { handler as qrApi } from "../src/handlers/http/qrApi";

/**
 * QA-03 concurrency (AWS migration regression pack).
 *
 * On AWS the app may run as more than one task behind a load balancer, so
 * every "only once" and "no gap" guarantee has to come from PostgreSQL row
 * locks and unique indexes, never from process memory. These tests fire
 * real parallel requests at the handlers (each on its own pooled
 * connection) and then check the database, not the replies.
 */

before(async () => { await getPool(); });
beforeEach(resetDb);

async function as(role: string) {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  const run = async (h: (e: any) => Promise<any>, action: string, body: unknown) => {
    const res: any = await h(fakeEvent({ role, uid, action, body }));
    return { status: res.statusCode as number, body: JSON.parse(res.body) };
  };
  return {
    uid,
    billing: (action: string, body: unknown) => run(billing, action, body),
    queries: (action: string, body: unknown) => run(queries, action, body),
  };
}

const seqOf = (billNos: string[]) => billNos.map((n) => Number(n.split("-")[1])).sort((a, b) => a - b);
const oneTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

async function menu() {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const bar = await seedCategory(pool, "alcohol", "Bar");
  const cafe = await seedCategory(pool, "cafe", "Cafe");
  return {
    dosa: await seedItem(pool, { kind: "food", categoryId: food, name: "Dosa", price: 120 }),
    beer: await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Beer", price: 250, taxRate: 18 }),
    tea: await seedItem(pool, { kind: "cafe", categoryId: cafe, name: "Tea", price: 20 }),
  };
}

test("QA-C1 30 counter bills at once across FOOD, ALC and CAFE: each series is exactly 1..n, no repeat, no gap", async () => {
  const { dosa, beer, tea } = await menu();
  const cashier = await as("billing");
  const cafeTill = await as("cafe_billing");
  const jobs = [
    ...Array.from({ length: 12 }, () => cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }], client_ref: "qa-" + randomUUID() })),
    ...Array.from({ length: 9 }, () => cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: beer, qty: 1 }], client_ref: "qa-" + randomUUID() })),
    ...Array.from({ length: 9 }, () => cafeTill.billing("createBill", { type: "CAFE", items: [{ item_id: tea, qty: 1 }], client_ref: "qa-" + randomUUID() })),
  ];
  const results = await Promise.all(jobs);
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));

  const pool = await getPool();
  const rows = (await pool.query("SELECT type, bill_no FROM bills")).rows;
  const byType = (t: string) => seqOf(rows.filter((r) => r.type === t).map((r) => r.bill_no));
  assert.deepEqual(byType("FOOD"), oneTo(12));
  assert.deepEqual(byType("ALCOHOL"), oneTo(9));
  assert.deepEqual(byType("CAFE"), oneTo(9));
  const counters = Object.fromEntries((await pool.query("SELECT name, value FROM counters")).rows.map((r) => [r.name, Number(r.value)]));
  assert.equal(counters.foodBill, 12);
  assert.equal(counters.alcoholBill, 9);
  assert.equal(counters.cafeBill, 9);
});

test("QA-C2 six mixed tables settling while the counter bills: FOOD and ALC numbering stays gap-free and every table bills once", async () => {
  const { dosa, beer } = await menu();
  const pool = await getPool();
  const cashier = await as("billing");
  const sessions: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const tableId = await seedTable(pool, `C${i}`);
    const open = await cashier.billing("openTable", { table_id: tableId });
    const sid = open.body.session.id;
    const saved = await cashier.queries("saveTableSession", { id: sid, version: await sessionVersion(sid), items: [{ item_id: dosa, qty: 2 }, { item_id: beer, qty: 1 }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    sessions.push(sid);
  }
  const results = await Promise.all([
    ...sessions.map((sid) => cashier.billing("settleTable", { session_id: sid, discount: 7 })),
    ...Array.from({ length: 6 }, () => cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }] })),
    ...Array.from({ length: 4 }, () => cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: beer, qty: 1 }] })),
  ]);
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));

  const rows = (await pool.query("SELECT type, bill_no, table_session_id FROM bills")).rows;
  assert.deepEqual(seqOf(rows.filter((r) => r.type === "FOOD").map((r) => r.bill_no)), oneTo(12));
  assert.deepEqual(seqOf(rows.filter((r) => r.type === "ALCOHOL").map((r) => r.bill_no)), oneTo(10));
  for (const sid of sessions) {
    assert.equal(rows.filter((r) => r.table_session_id === sid).length, 2, `session ${sid} has one FOOD and one ALC bill`);
  }
  const open = await pool.query("SELECT count(*)::int n FROM restaurant_tables WHERE status <> 'available' OR open_session_id IS NOT NULL");
  assert.equal(open.rows[0].n, 0, "every table is free again");
});

test("QA-C3 three cashiers settle the same table at once with different discounts: it bills once, and every reply shows that one bill", async () => {
  const { dosa, beer } = await menu();
  const pool = await getPool();
  const [a, b, c] = [await as("billing"), await as("billing"), await as("manager")];
  const tableId = await seedTable(pool, "R1");
  const sid = (await a.billing("openTable", { table_id: tableId })).body.session.id;
  await a.queries("saveTableSession", { id: sid, version: await sessionVersion(sid), items: [{ item_id: dosa, qty: 1 }, { item_id: beer, qty: 2 }] });

  const replies = await Promise.all([
    a.billing("settleTable", { session_id: sid, discount: 0, payment_method: "Cash" }),
    b.billing("settleTable", { session_id: sid, discount: 10, payment_method: "Card" }),
    c.billing("settleTable", { session_id: sid, discount: 20, payment_method: "UPI" }),
  ]);
  for (const r of replies) assert.equal(r.status, 200, JSON.stringify(r.body));

  const bills = (await pool.query("SELECT id, discount, grand_total, payment_method FROM bills WHERE table_session_id=$1", [sid])).rows;
  assert.equal(bills.length, 2, "one FOOD + one ALC bill, not six");
  const storedIds = bills.map((x) => x.id).sort();
  for (const r of replies) {
    assert.deepEqual(r.body.bills.map((x: any) => x.id).sort(), storedIds, "every cashier is shown the same two bills");
  }
  const winners = replies.filter((r) => !r.body.already_settled);
  assert.equal(winners.length, 1, "exactly one settle did the work");
  const storedDiscount = bills.reduce((s, x) => s + Number(x.discount), 0);
  const storedTotal = bills.reduce((s, x) => s + Number(x.grand_total), 0);
  assert.equal(storedDiscount, Number(winners[0].body.discount));
  for (const r of replies) {
    assert.equal(Math.round(Number(r.body.grand_total) * 100), Math.round(storedTotal * 100), "a loser is told the real total, not the one it asked for");
  }
  assert.equal(new Set(bills.map((x) => x.payment_method)).size, 1, "both bills carry one payment method");
  const counters = Object.fromEntries((await pool.query("SELECT name, value FROM counters")).rows.map((r) => [r.name, Number(r.value)]));
  assert.equal(counters.foodBill, 1, "no bill number burned by the losers");
  assert.equal(counters.alcoholBill, 1);
});

test("QA-C4 parallel sales of a tracked item: stock ends exact at 0 and every oversell is on the audit record", async () => {
  const pool = await getPool();
  const bar = await seedCategory(pool, "alcohol", "Bar");
  const rum = await seedItem(pool, { kind: "alcohol", categoryId: bar, name: "Rum", price: 300, taxRate: 18, stockQty: 5 });
  const cashier = await as("billing");

  const results = await Promise.all(Array.from({ length: 8 }, () => cashier.billing("createBill", { type: "ALCOHOL", items: [{ item_id: rum, qty: 1 }] })));
  for (const r of results) assert.equal(r.status, 200, "owner decision O-1: a sale past a wrong count is not refused");

  assert.equal((await pool.query("SELECT stock_qty FROM catalog WHERE id=$1", [rum])).rows[0].stock_qty, 0);
  const oversold = (await pool.query("SELECT details FROM audit_log WHERE action='stock.oversold' AND entity_id=$1", [rum])).rows;
  assert.equal(oversold.length, 3, "8 sold against a count of 5: exactly three oversells recorded");
  for (const o of oversold) assert.deepEqual([o.details.had, o.details.sold], [0, 1]);
});

test("QA-C5 a table settle and counter bills drawing on the same stock at once: the decrement is exact", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const biryani = await seedItem(pool, { kind: "food", categoryId: food, name: "Biryani", price: 280, stockQty: 40 });
  const cashier = await as("billing");
  const sessions: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const tableId = await seedTable(pool, `S${i}`);
    const sid = (await cashier.billing("openTable", { table_id: tableId })).body.session.id;
    await cashier.queries("saveTableSession", { id: sid, version: await sessionVersion(sid), items: [{ item_id: biryani, qty: 3 }] });
    sessions.push(sid);
  }
  const results = await Promise.all([
    ...sessions.map((sid) => cashier.billing("settleTable", { session_id: sid })),
    ...Array.from({ length: 5 }, () => cashier.billing("createBill", { type: "FOOD", items: [{ item_id: biryani, qty: 2 }] })),
  ]);
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
  // 40 − 4×3 − 5×2 = 18
  assert.equal((await pool.query("SELECT stock_qty FROM catalog WHERE id=$1", [biryani])).rows[0].stock_qty, 18);
});

test("QA-C6 guests at eight tables ordering at the same moment get distinct, gap-free order numbers", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: food, name: "Paneer", price: 240 });
  const tokens: string[] = [];
  for (let i = 1; i <= 8; i++) {
    const id = await seedTable(pool, `Q${i}`);
    tokens.push((await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [id])).rows[0].qr_token);
  }
  const results = await Promise.all(tokens.map((token, i) => qrApi({
    rawPath: "/api/qr/orders",
    body: JSON.stringify({ token, items: [{ id: dish, kind: "food", qty: 1 }], customer_name: `Guest ${i}` }),
    isBase64Encoded: false,
    headers: {},
    queryStringParameters: {},
    requestContext: { http: { method: "POST", sourceIp: `10.0.0.${i + 1}` } },
  } as any)));
  for (const r of results as any[]) assert.equal(r.statusCode, 201, r.body); // 201 Created
  const nos = (await pool.query("SELECT order_no FROM qr_orders")).rows.map((r) => r.order_no);
  assert.equal(new Set(nos).size, 8);
  assert.deepEqual(seqOf(nos), oneTo(8));
});

test("QA-C7 two managers cancel the same bill at once: one void, one clear refusal, one audit entry", async () => {
  const { dosa } = await menu();
  const pool = await getPool();
  const cashier = await as("billing");
  const [m1, m2] = [await as("manager"), await as("admin")];
  const bill = await cashier.billing("createBill", { type: "FOOD", items: [{ item_id: dosa, qty: 1 }] });
  assert.equal(bill.status, 200);

  const replies = await Promise.all([
    m1.billing("voidBill", { bill_no: bill.body.bill_no, reason: "rung on the wrong table" }),
    m2.billing("voidBill", { bill_no: bill.body.bill_no, reason: "customer walked out" }),
  ]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409], JSON.stringify(replies.map((r) => r.body)));
  assert.equal((await pool.query("SELECT count(*)::int n FROM bill_voids")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM audit_log WHERE action='bill.void'")).rows[0].n, 1);
});

/* QA-D3: a burst of guests ordering at once. QR orders take their number in
   a SERIALIZABLE transaction; every order waiting on the counter row then
   aborts with 40001 and retries (5 times, with backoff). Under a burst, or a
   slower database, the retries run out and a guest gets a 500. Counter bills
   had the same problem and run at READ COMMITTED for it (billing.ts BILL_TX). */
test("QA-C8 twenty tables ordering at the same moment: every guest's order is taken, numbered 1..20", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: food, name: "Thali", price: 220 });
  const tokens: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const id = await seedTable(pool, `B${i}`);
    tokens.push((await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [id])).rows[0].qr_token);
  }
  const results: any[] = await Promise.all(tokens.map((token, i) => qrApi({
    rawPath: "/api/qr/orders",
    body: JSON.stringify({ token, items: [{ id: dish, kind: "food", qty: 1 }] }),
    isBase64Encoded: false, headers: {}, queryStringParameters: {},
    requestContext: { http: { method: "POST", sourceIp: `10.0.1.${i + 1}` } },
  } as any)));
  const codes = results.map((r) => r.statusCode);
  assert.deepEqual(codes.filter((c) => c !== 201), [], `every guest's order is taken: ${JSON.stringify(codes)}`);
  const nos = (await pool.query("SELECT order_no FROM qr_orders")).rows.map((r) => r.order_no);
  assert.deepEqual(seqOf(nos), oneTo(20));
});

/* QA-D4: waiters on DIFFERENT tables opening and saving at the same moment.
   openTable and saveTableSession ran SERIALIZABLE; their reads of
   table_sessions take SSI predicate locks that make unrelated tables
   "conflict", and under a busy service the 5 retries ran out: 500s on
   table.open / table.save in the 50-session load run (PERFORMANCE_REPORT). */
test("QA-C9 twenty waiters open and fill twenty different tables at once, three rounds: nobody is refused", async () => {
  const pool = await getPool();
  const food = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: food, name: "Dal", price: 150 });
  const waiters = await Promise.all(Array.from({ length: 20 }, () => as("billing")));
  const tables: string[] = [];
  for (let i = 1; i <= 20; i++) tables.push(await seedTable(pool, `W${i}`));
  const failures: string[] = [];
  for (let round = 1; round <= 3; round++) {
    const opened = await Promise.all(tables.map((t, i) => waiters[i].billing("openTable", { table_id: t })));
    opened.forEach((r, i) => r.status !== 200 && failures.push(`round ${round} open W${i + 1}: ${r.status} ${JSON.stringify(r.body)}`));
    const saved = await Promise.all(opened.map(async (r, i) => r.status === 200
      ? waiters[i].queries("saveTableSession", { id: r.body.session.id, version: await sessionVersion(r.body.session.id), items: [{ item_id: dish, qty: round }] })
      : Promise.resolve({ status: 0, body: null })));
    saved.forEach((r, i) => r.status !== 200 && failures.push(`round ${round} save W${i + 1}: ${r.status} ${JSON.stringify(r.body)}`));
  }
  assert.deepEqual(failures, [], failures.join("\n"));
  const open = await pool.query("SELECT count(*)::int n FROM table_sessions WHERE status='open'");
  assert.equal(open.rows[0].n, 20, "one open session per table, never two");
});
