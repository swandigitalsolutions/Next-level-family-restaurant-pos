import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser, fakeEvent } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { handler as queries } from "../src/handlers/callable/queries";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as dashboard } from "../src/handlers/callable/dashboard";
import { handler as exportReport } from "../src/handlers/http/exportReport";
import { computeRolling, whenRefreshIdle } from "../src/lib/statsService";
import { dateKey } from "../src/lib/money";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import type { FastifyInstance } from "fastify";

/**
 * Cloud-scale fixes (docs/audit/CLOUD_CAPACITY_AND_DEPLOYMENT.md, round 2):
 * bill history and search without full-history scans or counts, whole-day
 * figures, the per-day dashboard cache and its invalidation, rate limits for
 * a restaurant behind one public address, the streamed CSV export and the
 * cafe till's day total. Every figure is checked against plain SQL.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";
let app: FastifyInstance;
before(async () => {
  await getPool();
  app = buildServer({ logger: false }).app;
  await app.ready();
});
after(async () => {
  await app?.close();
  setBroadcastSink(null);
});
beforeEach(async () => {
  // A bill or void in the previous case may have started a background
  // dashboard refresh; let it finish before the tables are emptied.
  await whenRefreshIdle();
  await resetDb();
});

const TZ = "Asia/Kolkata";
const today = () => dateKey(new Date(), TZ);
const daysAgo = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return dateKey(d, TZ); };

/** n bills on one day, in one statement. Distinct created_at unless `sameInstant`. */
async function bulkBills(opts: { n: number; type?: string; day?: string; prefix?: string; phone?: (i: number) => string; sameInstant?: boolean; name?: string; start?: number }) {
  const pool = await getPool();
  const type = opts.type ?? "FOOD", day = opts.day ?? today(), prefix = opts.prefix ?? type;
  const uid = await seedUser(pool, "billing");
  await pool.query(
    `INSERT INTO bills (id, bill_no, bill_no_lower, type, source, customer_name, customer_phone, customer_name_lower, search_tokens,
                        subtotal, discount, tax, grand_total, payment_method, status, created_by_uid, created_at, date_key, hour, items)
     SELECT 'bill_t_' || $1 || '_' || g, $1 || '-' || lpad((g + $8)::text, 6, '0'), lower($1 || '-' || lpad((g + $8)::text, 6, '0')), $2, 'counter',
            $6, coalesce(($7::text[])[g], '-'), lower($6), ARRAY[lower($1 || '-' || lpad((g + $8)::text, 6, '0'))] || regexp_split_to_array(lower($6), '\\s+'),
            100 + g % 7, 0, 0, 100 + g % 7, CASE WHEN g % 3 = 0 THEN 'Card' ELSE 'Cash' END, 'confirmed', $5,
            ($3::date + time '12:00') AT TIME ZONE 'Asia/Kolkata' + CASE WHEN $4 THEN interval '0' ELSE g * interval '1 second' END,
            $3, 12, jsonb_build_array(jsonb_build_object('itemName', 'Dosa', 'price', 100 + g % 7, 'qty', 1, 'lineTotal', 100 + g % 7))
     FROM generate_series(1, $9::int) g`,
    [prefix, type, day, !!opts.sameInstant, uid, opts.name ?? "Walk-in",
     opts.phone ? Array.from({ length: opts.n }, (_, i) => opts.phone!(i + 1)) : [], opts.start ?? 0, opts.n],
  );
}

async function as(handler: (e: any) => Promise<any>, role: string, action: string, body: unknown) {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  const res: any = await handler(fakeEvent({ role, action, body, uid, username: role + "_u" }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

/* ── bill history ────────────────────────────────────────────────────── */

test("a day view's figures cover the whole day, not just the 100 bills shown", async () => {
  await bulkBills({ n: 130 });
  const pool = await getPool();
  const victim = (await pool.query("SELECT id, grand_total FROM bills ORDER BY created_at DESC LIMIT 1")).rows[0];
  const v = await as(billing, "manager", "voidBill", { bill_id: victim.id, reason: "Wrong table" });
  assert.equal(v.status, 200);
  const r = await as(queries, "manager", "listOrders", { type: "all", date: today(), limit: 100 });
  assert.equal(r.status, 200);
  assert.equal(r.body.orders.length, 100, "a page is still 100 bills");
  const ref = (await pool.query(`SELECT count(*)::int n, sum(grand_total) FILTER (WHERE NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id=bills.id)) g FROM bills WHERE date_key=$1`, [today()])).rows[0];
  assert.deepEqual(r.body.summary, { bills: 130, voided: 1, gross: Number(ref.g) });
  assert.equal(r.body.total, 130);
  assert.equal(r.body.has_more, true);
});

test("paging by cursor returns every bill exactly once, in order — even bills created in the same instant", async () => {
  await bulkBills({ n: 73, sameInstant: true });
  await bulkBills({ n: 40, prefix: "FOODB", start: 0 });
  const pool = await getPool();
  const ref = (await pool.query("SELECT id FROM bills ORDER BY created_at DESC, id DESC")).rows.map((x) => x.id);
  const got: string[] = [];
  let cursor: string | undefined;
  for (let p = 0; p < 20; p++) {
    const r = await as(queries, "manager", "listOrders", { type: "all", limit: 25, cursor });
    got.push(...r.body.orders.map((o: any) => o.id));
    if (!r.body.has_more) break;
    cursor = r.body.next_cursor;
  }
  assert.deepEqual(got, ref);
  assert.equal(new Set(got).size, 113);
});

test("search finds a bill from over a year ago, and phone digits through the index", async () => {
  await bulkBills({ n: 5, day: daysAgo(400), prefix: "FOODX", name: "Old Customer", phone: (i) => `98765${String(i).padStart(5, "0")}` });
  await bulkBills({ n: 30, name: "Recent Person" });
  const old = await as(queries, "manager", "listOrders", { type: "all", search: "foodx-000003", limit: 25 });
  assert.deepEqual(old.body.orders.map((o: any) => o.bill_no), ["FOODX-000003"]);
  const phone = await as(queries, "manager", "listOrders", { type: "all", search: "98765", limit: 25 });
  assert.equal(phone.body.orders.length, 5);
  const name = await as(queries, "manager", "listOrders", { type: "all", search: "old customer", limit: 2 });
  assert.equal(name.body.orders.length, 2);
  assert.equal(name.body.has_more, true);
  const next = await as(queries, "manager", "listOrders", { type: "all", search: "old customer", limit: 2, cursor: name.body.next_cursor });
  assert.equal(next.body.orders.length, 2);
  assert.ok(!next.body.orders.some((o: any) => name.body.orders.some((p: any) => p.id === o.id)), "no repeats across pages");
  assert.equal(old.body.total, null, "no count over all history");
});

test("a tampered cursor is refused with a clear message, not an error", async () => {
  const r = await as(queries, "manager", "listOrders", { type: "all", cursor: "not-a-cursor" });
  assert.equal(r.status, 422);
});

test("the audit log pages without counting the whole log", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "admin");
  await pool.query("INSERT INTO audit_log (actor_uid, action, entity_type, created_at) SELECT $1, 'bill.create', 'food_bill', now() - g * interval '1 second' FROM generate_series(1, 120) g", [uid]);
  const p1 = await as(queries, "admin", "auditLog", { limit: 50, offset: 0 });
  const p3 = await as(queries, "admin", "auditLog", { limit: 50, offset: 100 });
  assert.equal(p1.body.entries.length, 50);
  assert.equal(p1.body.has_more, true);
  assert.equal(p3.body.has_more, false);
  assert.equal(p1.body.total, null);
});

/* ── cafe day total ──────────────────────────────────────────────────── */

test("the cafe till's day total covers more than 2,000 bills, without cancelled ones", async () => {
  await bulkBills({ n: 2150, type: "CAFE" });
  const pool = await getPool();
  const victim = (await pool.query("SELECT id FROM bills WHERE type='CAFE' LIMIT 1")).rows[0];
  await as(billing, "manager", "voidBill", { bill_id: victim.id, reason: "Charged twice" });
  const r = await as(queries, "cafe_billing", "dayTotals", { kind: "CAFE", date: today() });
  const ref = (await pool.query("SELECT sum(grand_total) g FROM bills b WHERE type='CAFE' AND NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id=b.id)")).rows[0];
  assert.deepEqual(r.body, { kind: "CAFE", date: today(), bills: 2149, voided: 1, gross: Number(ref.g) });
  assert.equal((await as(queries, "cafe_billing", "dayTotals", { kind: "FOOD" })).status, 403, "the cafe till cannot see the restaurant's takings");
});

/* ── dashboard cache ─────────────────────────────────────────────────── */

function dayOf(rolling: { trend: Array<{ day: string; orders: number; total: number }> }, k: string) {
  const d = rolling.trend.find((x) => x.day === k);
  if (!d) throw new Error("day " + k + " missing from the trend");
  return d;
}

async function referenceTotals() {
  const pool = await getPool();
  const rows = (await pool.query(`SELECT date_key, count(*)::int n, sum(grand_total) t FROM bills b WHERE NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id=b.id) GROUP BY 1`)).rows;
  return Object.fromEntries(rows.map((r) => [r.date_key, { n: r.n, t: Number(r.t) }]));
}

test("dashboard: closed days are cached; cancelling an old bill updates the figures at once", async () => {
  await bulkBills({ n: 40, day: daysAgo(5), prefix: "OLD" });
  await bulkBills({ n: 10, day: today(), prefix: "NEW" });
  let rolling = await computeRolling();
  const pool = await getPool();
  assert.ok((await pool.query("SELECT 1 FROM stats_day_cache WHERE date_key=$1", [daysAgo(5)])).rowCount, "day 5 is cached");
  assert.equal((await pool.query("SELECT 1 FROM stats_day_cache WHERE date_key=$1", [today()])).rowCount, 0, "today is never cached");
  let ref = await referenceTotals();
  const fiveAgo = () => dayOf(rolling, daysAgo(5));
  assert.deepEqual({ n: fiveAgo().orders, t: fiveAgo().total }, ref[daysAgo(5)]);

  const victim = (await pool.query("SELECT id FROM bills WHERE date_key=$1 LIMIT 1", [daysAgo(5)])).rows[0];
  assert.equal((await as(billing, "manager", "voidBill", { bill_id: victim.id, reason: "Rung twice" })).status, 200);
  assert.equal((await pool.query("SELECT 1 FROM stats_day_cache WHERE date_key=$1", [daysAgo(5)])).rowCount, 0, "the void removed that day's summary");
  rolling = await computeRolling();
  ref = await referenceTotals();
  assert.deepEqual({ n: fiveAgo().orders, t: fiveAgo().total }, ref[daysAgo(5)]);
  assert.equal(rolling.today.totalSales, ref[today()].t);
});

test("dashboard: a summary that missed a cancellation (a race) is detected and recomputed", async () => {
  await bulkBills({ n: 20, day: daysAgo(4), prefix: "OLD" });
  await computeRolling();
  const pool = await getPool();
  const victim = (await pool.query("SELECT id, bill_no, grand_total, date_key FROM bills LIMIT 1")).rows[0];
  const uid = await seedUser(pool, "manager");
  // As if the void committed while a rebuild was writing an older summary.
  await pool.query("INSERT INTO bill_voids (bill_id, bill_no, grand_total, date_key, reason, voided_by_uid, voided_at) VALUES ($1,$2,$3,$4,'race',$5,now())",
    [victim.id, victim.bill_no, victim.grand_total, victim.date_key, uid]);
  const rolling = await computeRolling();
  const day = dayOf(rolling, daysAgo(4));
  assert.deepEqual({ n: day.orders, t: day.total }, (await referenceTotals())[daysAgo(4)]);
});

test("dashboard: admin rebuild clears every cached day", async () => {
  await bulkBills({ n: 5, day: daysAgo(6), prefix: "OLD" });
  await computeRolling();
  const pool = await getPool();
  await pool.query("UPDATE stats_day_cache SET by_type = '{}'::jsonb"); // a corrupted cache
  assert.equal((await as(dashboard, "admin", "rebuildStats", {})).status, 200);
  const rolling = await computeRolling();
  assert.equal(dayOf(rolling, daysAgo(6)).orders, 5);
});

/* ── rate limits behind one public address ───────────────────────────── */

const PASSWORD = "Dinner#2026";
const login = (ip: string, username: string, password = PASSWORD) =>
  app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: ip, headers: { "content-type": "application/json" }, payload: JSON.stringify({ username, password }) });

test("80 staff signing in from one restaurant address in a minute are all let in", async () => {
  const pool = await getPool();
  for (let i = 0; i < 80; i++) {
    const uid = await seedUser(pool, "billing", "till" + i);
    await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256:1000"), "till" + i);
  }
  const codes: number[] = [];
  for (let i = 0; i < 80; i++) codes.push((await login("203.0.113.50", "till" + i)).statusCode);
  assert.deepEqual([...new Set(codes)], [200], `old limit refused the 61st: ${JSON.stringify(codes.filter((c) => c !== 200).length)} refused`);
});

test("one username hammered from one address is limited (20 a minute)", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "billing", "busy");
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256:1000"), "busy");
  const codes: number[] = [];
  for (let i = 0; i < 22; i++) codes.push((await login("203.0.113.51", "busy")).statusCode);
  assert.deepEqual(codes.slice(0, 20), Array(20).fill(200));
  assert.equal(codes[20], 429);
});

let qrRun = 0;
async function qrSetup(tables: number) {
  const run = ++qrRun; // fresh table codes per test: rate-limit counters live for the whole file
  const pool = await getPool();
  await pool.query("INSERT INTO categories (id, kind, sales_channel, name, name_lower) VALUES ('cat_m','food','RESTAURANT','Mains','mains')");
  await pool.query("INSERT INTO catalog (id, kind, sales_channel, name, name_lower, category_id, category_name, price) VALUES ('it_dosa','food','RESTAURANT','Dosa','dosa','cat_m','Mains',100)");
  const tokens: string[] = [];
  for (let i = 0; i < tables; i++) {
    const t = `tok${run}r${String(i).padStart(4, "0")}` + "x".repeat(20);
    await pool.query("INSERT INTO restaurant_tables (id, table_no, seats, qr_token) VALUES ($1,$2,4,$3)", ["tbl_q" + i, "Q" + i, t]);
    tokens.push(t);
  }
  return tokens;
}
const qrOrder = (ip: string, token: string) =>
  app.inject({ method: "POST", url: "/api/qr/orders", remoteAddress: ip, headers: { "content-type": "application/json" }, payload: JSON.stringify({ token, items: [{ id: "it_dosa", qty: 1 }] }) });

test("a full restaurant of guests behind one address can all order (60 orders, 40 tables, one minute)", async () => {
  const tokens = await qrSetup(40);
  const codes: number[] = [];
  for (let i = 0; i < 60; i++) codes.push((await qrOrder("198.51.100.7", tokens[i % 40])).statusCode);
  assert.deepEqual([...new Set(codes)], [201], "the old per-address limit refused the 31st");
});

test("one table cannot flood reception: the 11th order a minute from it is refused, from any address", async () => {
  const [tok] = await qrSetup(1);
  const codes: number[] = [];
  for (let i = 0; i < 11; i++) codes.push((await qrOrder("198.51.100." + (10 + i), tok)).statusCode);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(201));
  assert.equal(codes[10], 429);
});

/* ── CSV export ──────────────────────────────────────────────────────── */

async function adminToken() {
  const pool = await getPool();
  const uid = await seedUser(pool, "admin", "boss");
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256:1000"), "boss");
  return (await login("10.9.9.9", "boss")).json().token as string;
}

test("the streamed export is byte-for-byte the same CSV as before", async () => {
  await bulkBills({ n: 1500, name: "=HYPERLINK(\"x\")" });
  const pool = await getPool();
  const victim = (await pool.query("SELECT id FROM bills LIMIT 1")).rows[0];
  await as(billing, "manager", "voidBill", { bill_id: victim.id, reason: "Wrong, \"quoted\"" });
  const tok = await adminToken();
  const streamed = await app.inject({ method: "GET", url: `/api/reports/export?type=all&from=${today()}&to=${today()}`, headers: { authorization: "Bearer " + tok } });
  assert.equal(streamed.statusCode, 200);
  assert.match(String(streamed.headers["content-type"]), /text\/csv/);
  // The previous, in-memory implementation (still the AWS handler), same range.
  const ev = fakeEvent({ role: "admin", uid: await seedUser(pool, "admin") });
  ev.queryStringParameters = { type: "all", from: today(), to: today() };
  const legacy: any = await exportReport(ev);
  assert.equal(legacy.statusCode, 200);
  assert.equal(streamed.body, legacy.body, "same bytes as the in-memory export");
});

test("an export of more than 20,000 bills streams instead of being refused, and adds up", async () => {
  await bulkBills({ n: 21000 });
  const tok = await adminToken();
  const r = await app.inject({ method: "GET", url: `/api/reports/export?type=all&from=${today()}&to=${today()}`, headers: { authorization: "Bearer " + tok } });
  assert.equal(r.statusCode, 200);
  const lines = r.body.split("\r\n");
  assert.equal(lines.length, 21001, "header + 21,000 bills");
  const pool = await getPool();
  const ref = Number((await pool.query("SELECT sum(grand_total) s FROM bills")).rows[0].s);
  const sum = lines.slice(1).reduce((a, l) => a + Number(l.split(",")[11]), 0); // Grand Total
  assert.equal(Math.round(sum * 100), Math.round(ref * 100));
  const nos = lines.slice(1).map((l) => l.split(",")[1]);
  assert.equal(new Set(nos).size, 21000, "every bill exactly once");
  const audit = (await pool.query("SELECT details FROM audit_log WHERE action='report.export'")).rows;
  assert.equal(audit.length, 1);
});

test("export keeps its access rule and validation", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "billing", "cashier9");
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256:1000"), "cashier9");
  const cashier = (await login("10.9.9.8", "cashier9")).json().token;
  assert.equal((await app.inject({ method: "GET", url: "/api/reports/export", headers: { authorization: "Bearer " + cashier } })).statusCode, 403);
  const tok = await adminToken();
  assert.equal((await app.inject({ method: "GET", url: "/api/reports/export?from=21-11-2026", headers: { authorization: "Bearer " + tok } })).statusCode, 400);
  assert.equal((await app.inject({ method: "GET", url: "/api/reports/export" })).statusCode, 401);
});
