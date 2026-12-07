import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedUser, fakeEvent, sessionVersion } from "./_helpers";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as queries } from "../src/handlers/callable/queries";
import { handler as catalogAdmin } from "../src/handlers/callable/catalogAdmin";
import { handler as tablesAdmin } from "../src/handlers/callable/tablesAdmin";

/**
 * Findings from the independent browser tester, 30 Nov 2026 (T-01, T-02, T-03,
 * T-08; docs/aws-migration/SECURITY_AUDIT_REPORT.md). Each test fails on the
 * code before its fix.
 */

beforeEach(resetDb);

async function as(role: string) {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  return (handler: (e: any) => Promise<any>, action: string, body: unknown) =>
    handler(fakeEvent({ role, uid, action, body })).then((r: any) => ({ status: r.statusCode as number, body: JSON.parse(r.body || "{}") }));
}

/* ── T-03: payment_method on append-only bills ─────────────────────────── */

test("T-03: a counter bill refuses a payment method the till does not offer, and an oversized one", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 80 });
  const call = await as("billing");
  for (const bad of ["Bitcoin", "x".repeat(5000), "Cash; DROP", "Cheque"]) {
    const r = await call(billing, "createBill", { type: "FOOD", items: [{ item_id: dish, qty: 1 }], payment_method: bad });
    assert.equal(r.status, 422, `"${bad.slice(0, 20)}" must be refused`);
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM bills")).rows[0].n, 0, "nothing was written");
});

test("T-03: the methods the tills and the website screen send are accepted and stored in one spelling", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 80 });
  const call = await as("billing");
  for (const m of ["Cash", "Card", "UPI", "cash", "card", "upi", " UPI "]) {
    const r = await call(billing, "createBill", { type: "FOOD", items: [{ item_id: dish, qty: 1 }], payment_method: m });
    assert.equal(r.status, 200, `${m}: ${JSON.stringify(r.body)}`);
  }
  // No method at all keeps the old default.
  assert.equal((await call(billing, "createBill", { type: "FOOD", items: [{ item_id: dish, qty: 1 }] })).status, 200);
  const stored = (await pool.query("SELECT payment_method AS m, count(*)::int AS n FROM bills GROUP BY 1 ORDER BY 1")).rows;
  assert.deepEqual(stored, [{ m: "Card", n: 2 }, { m: "Cash", n: 3 }, { m: "UPI", n: 3 }]);
});

test("T-03: the cafe till and a table settle refuse an unknown payment method too", async () => {
  const pool = await getPool();
  const cafeCat = await seedCategory(pool, "cafe");
  const tea = await seedItem(pool, { kind: "cafe", categoryId: cafeCat, name: "Tea", price: 20 });
  const cafe = await as("cafe_billing");
  assert.equal((await cafe(billing, "createBill", { type: "CAFE", items: [{ item_id: tea, qty: 1 }], payment_method: "Bitcoin" })).status, 422);

  const cat = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 80 });
  const mgr = await as("manager");
  const t = await mgr(tablesAdmin, "createTable", { table_no: "T1", seats: 4 });
  const call = await as("billing");
  const sess = (await call(billing, "openTable", { table_id: t.body.id })).body.session;
  assert.equal((await call(queries, "saveTableSession", { id: sess.id, version: await sessionVersion(sess.id), items: [{ item_id: dish, qty: 1 }] })).status, 200);
  assert.equal((await call(billing, "settleTable", { session_id: sess.id, payment_method: "Bitcoin" })).status, 422);
  const open = (await pool.query("SELECT status FROM table_sessions WHERE id=$1", [sess.id])).rows[0].status;
  assert.equal(open, "open", "the refused settle wrote nothing");
  assert.equal((await call(billing, "settleTable", { session_id: sess.id, payment_method: "upi" })).status, 200);
  assert.deepEqual((await pool.query("SELECT DISTINCT payment_method AS m FROM bills")).rows, [{ m: "UPI" }]);
});

/* ── T-01 / T-02: menu prices ──────────────────────────────────────────── */

test("T-01: a dish, a drink or a cafe item cannot be priced at zero, on create or on edit", async () => {
  const pool = await getPool();
  const call = await as("manager");
  for (const kind of ["food", "alcohol", "cafe"] as const) {
    const cat = await seedCategory(pool, kind, "C-" + kind);
    for (const zero of [0, "0", "0.00"]) {
      const r = await call(catalogAdmin, "upsertCatalogItem", { kind, name: `Free ${kind} ${zero}`, category_id: cat, price: zero });
      assert.equal(r.status, 422, `${kind} create at ${JSON.stringify(zero)}`);
    }
    const id = await seedItem(pool, { kind, categoryId: cat, name: "Paid " + kind, price: 50 });
    assert.equal((await call(catalogAdmin, "upsertCatalogItem", { id, price: 0 })).status, 422, `${kind} edit to 0`);
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM catalog WHERE price <= 0")).rows[0].n, 0);
});

test("T-02: a price must be a plain amount with at most two decimals, within a sane maximum", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const call = await as("manager");
  const bad = ["123.456", "1e3", 1.005, "12,50", "₹100", " ", "0x10", "Infinity", "NaN", -5, "-5", 100000.01, "250000", 1e21];
  for (const price of bad) {
    const r = await call(catalogAdmin, "upsertCatalogItem", { kind: "food", name: "Dish " + String(price), category_id: cat, price });
    assert.equal(r.status, 422, `${JSON.stringify(price)} must be refused (got ${r.status})`);
    assert.ok(typeof r.body?.error?.message === "string" && r.body.error.message.length > 0);
  }
  const good: Array<[unknown, number]> = [[249, 249], ["249.5", 249.5], ["249.50", 249.5], [0.5, 0.5], ["100000", 100000], [" 75 ", 75]];
  for (const [price, want] of good) {
    const r = await call(catalogAdmin, "upsertCatalogItem", { kind: "food", name: "Ok " + String(price), category_id: cat, price });
    assert.equal(r.status, 200, `${JSON.stringify(price)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.price, want);
  }
});

/* ── T-08: audit of tables and categories ──────────────────────────────── */

test("T-08: creating, editing and removing tables and categories is on the audit log", async () => {
  const pool = await getPool();
  const call = await as("manager");
  const t = await call(tablesAdmin, "createTable", { table_no: "T9", seats: 4 });
  assert.equal(t.status, 200);
  assert.equal((await call(tablesAdmin, "updateTable", { id: t.body.id, table_no: "T10", seats: 6 })).status, 200);
  const c = await call(catalogAdmin, "upsertCategory", { kind: "food", name: "Starters" });
  assert.equal(c.status, 200);
  assert.equal((await call(catalogAdmin, "upsertCategory", { id: c.body.id, name: "Small plates" })).status, 200);
  assert.equal((await call(catalogAdmin, "deleteCategory", { id: c.body.id })).status, 200);

  const rows = (await pool.query("SELECT action, entity_type, entity_id, actor_role FROM audit_log ORDER BY id")).rows;
  const seen = rows.map((r) => `${r.entity_type}:${r.action}:${r.entity_id}`);
  assert.deepEqual(seen, [
    `restaurant_table:table.create:${t.body.id}`,
    `restaurant_table:table.update:${t.body.id}`,
    `category:category.create:${c.body.id}`,
    `category:category.update:${c.body.id}`,
    `category:category.delete:${c.body.id}`,
  ]);
  assert.ok(rows.every((r) => r.actor_role === "manager"));
});

/* ── T-14: the kitchen never receives money fields ─────────────────────── */

const MONEY_KEY = /price|total|tax|paise|discount|amount|sales(?!_channel)/i; // sales_channel names a till, not money
function moneyKeys(v: unknown, path = ""): string[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => moneyKeys(x, `${path}[${i}]`));
  if (v && typeof v === "object") {
    return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [...(MONEY_KEY.test(k) ? [`${path}.${k}`] : []), ...moneyKeys(x, `${path}.${k}`)]);
  }
  return [];
}

test("T-14: the kitchen cannot list catalog items (with their prices) of any kind", async () => {
  const pool = await getPool();
  for (const kind of ["food", "alcohol", "cafe"] as const) {
    const cat = await seedCategory(pool, kind, "K-" + kind);
    await seedItem(pool, { kind, categoryId: cat, name: "Item " + kind, price: 120, taxRate: kind === "alcohol" ? 10 : 0 });
  }
  const cook = await as("kitchen");
  for (const kind of ["food", "alcohol", "cafe"]) {
    assert.equal((await cook(queries, "listCatalogItems", { kind })).status, 403, `kitchen listCatalogItems ${kind}`);
  }
  // The tills that sell still get them.
  assert.equal((await (await as("billing"))(queries, "listCatalogItems", { kind: "food" })).status, 200);
  assert.equal((await (await as("cafe_billing"))(queries, "listCatalogItems", { kind: "cafe" })).status, 200);
});

test("T-14: nothing any queries.* action gives the kitchen carries a money field", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dosa", price: 80 });
  const mgr = await as("manager");
  const t = await mgr(tablesAdmin, "createTable", { table_no: "T1", seats: 4 });
  const call = await as("billing");
  await call(billing, "createBill", { type: "FOOD", items: [{ item_id: dish, qty: 1 }] });
  const sess = (await call(billing, "openTable", { table_id: t.body.id })).body.session;
  await call(queries, "saveTableSession", { id: sess.id, version: await sessionVersion(sess.id), items: [{ item_id: dish, qty: 2 }] });

  const cook = await as("kitchen");
  const actions = ["listCategories", "listCatalogItems", "listTables", "getTableSession", "saveTableSession", "listBills", "dayTotals",
    "getBill", "listOrders", "auditLog", "dashboard", "listWebsiteOrders", "getWebsiteOrder", "listKitchenTickets", "qrAdminTables",
    "qrAdminOrders", "qrPulse"];
  const allowed: string[] = [];
  for (const action of actions) {
    const r = await cook(queries, action, { kind: "food", id: sess.id, scope: "all" });
    if (r.status === 200) {
      allowed.push(action);
      assert.deepEqual(moneyKeys(r.body), [], `${action} sends the kitchen money fields`);
    } else {
      assert.equal(r.status, 403, `${action}: ${r.status}`);
    }
  }
  assert.deepEqual(allowed.sort(), ["listCategories", "listKitchenTickets"]);
});
