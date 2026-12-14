/**
 * #70: the owner's month report - totals, day by day, top items and every
 * bill - its PDF, and the closed months archived once as PDFs in the database.
 * The totals are the day-end and GST reports' own figures, to the paisa.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { dateKey } from "../src/lib/money";
import { resetDb, seedCategory, seedItem, seedUser, fakeEvent } from "./_helpers";
import { handler as reports } from "../src/handlers/callable/reports";
import { handler as billing } from "../src/handlers/callable/billing";
import { handler as queries } from "../src/handlers/callable/queries";
import { ownerDashboard } from "../src/lib/ownerDashboard";
import { archiveClosedMonths, monthPdfFor, monthReport } from "../src/lib/monthReport";

before(async () => { await getPool(); });
beforeEach(resetDb);

async function callAs(handler: any, action: string, body: unknown, role: string) {
  const res: any = await handler(fakeEvent({ role, action, body, uid: await seedUser(await getPool(), role) }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}
const today = dateKey(new Date(), "Asia/Kolkata");
const month = today.slice(0, 7);

/** Food, cafe and bar bills today, one cancelled, one in an older month. */
async function sales() {
  const pool = await getPool();
  const food = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food"), name: "Thali", price: 247 });
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol"), name: "Lager", price: 200, taxRate: 18 });
  const bill = async (body: unknown) => (await callAs(billing, "createBill", body, "billing")).body;
  await bill({ type: "FOOD", items: [{ item_id: food, qty: 1 }], discount: 7, gst_percent: 5, payment_method: "UPI" });
  await bill({ type: "FOOD", items: [{ item_id: food, qty: 2 }], gst_percent: 5 });
  const alc = await bill({ type: "ALCOHOL", items: [{ item_id: beer, qty: 1 }] });
  assert.equal((await callAs(billing, "voidBill", { bill_id: alc.id, reason: "wrong table" }, "manager")).status, 200);
  await bill({ type: "ALCOHOL", items: [{ item_id: beer, qty: 2 }], payment_method: "Card" });
  const old = await bill({ type: "FOOD", items: [{ item_id: food, qty: 1 }], gst_percent: 5 });
  await pool.query("UPDATE bills SET date_key='2020-01-15' WHERE id=$1", [old.id]);
}

test("the owner's month report agrees with the day-end and GST reports to the paisa", async () => {
  await sales();
  assert.equal((await callAs(reports, "monthReport", { month }, "manager")).status, 403, "the owner's report only");
  const r = await callAs(reports, "monthReport", { month }, "owner");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const day = (await callAs(reports, "dayEnd", { date: today }, "owner")).body;
  const gst = (await callAs(reports, "gstReport", { from: today, to: today }, "owner")).body;

  assert.deepEqual(r.body.totals, { ...day.totals, cgst: gst.totals.cgst, sgst: gst.totals.sgst });
  assert.deepEqual(r.body.by_payment, day.by_payment);
  assert.deepEqual(r.body.gst, gst.rows);
  assert.deepEqual(r.body.by_day, [{ date: today, bills: day.totals.bills, net: day.totals.net, tax: day.totals.tax }]);
  assert.deepEqual(r.body.top_items, [{ name: "Thali", qty: 3, amount: 741 }, { name: "Lager", qty: 2, amount: 400 }]);
  assert.equal(r.body.bills.length, 3, "every paying bill of the month, no cancelled one");
  // B17: the cancelled bills on their own line, the same figures as the owner dashboard.
  const dash = (await ownerDashboard(await getPool(), "today", today)).kpis.now;
  assert.deepEqual(r.body.cancelled, { bills: 1, value: 236 });
  assert.deepEqual([r.body.cancelled.bills, r.body.cancelled.value], [dash.voids, dash.voided]);
  assert.deepEqual(Object.keys(r.body.bills[0]).sort(), ["bill_no", "created_at", "grand_total", "payment_method", "source", "table_no"]);
});

test("the month's PDF downloads, and a closed month is archived once", async () => {
  await sales();
  const pdf = await callAs(reports, "monthReportPdf", { month }, "owner");
  assert.equal(pdf.status, 200);
  assert.equal(Buffer.from(pdf.body.pdf_base64, "base64").subarray(0, 5).toString(), "%PDF-");
  assert.equal(pdf.body.filename, `report-${month}.pdf`);

  // Past DAY_CLOSE_HOUR on the 1st, the month before is closed: stored once.
  const pool = await getPool();
  await archiveClosedMonths(pool, new Date("2020-02-01T05:00:00+05:30"));
  await archiveClosedMonths(pool, new Date("2020-02-01T06:00:00+05:30"));
  const list = await callAs(reports, "monthlyArchives", {}, "owner");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.months.map((m: any) => m.month), ["2020-01"]);
  const saved = await callAs(reports, "monthReportPdf", { month: "2020-01" }, "owner");
  assert.equal(Buffer.from(saved.body.pdf_base64, "base64").subarray(0, 5).toString(), "%PDF-");
  assert.equal((await callAs(reports, "monthlyArchives", {}, "manager")).status, 403);
});

test("the owner is warned when the database nears its size limit; nothing is ever deleted", async () => {
  const r = await callAs(reports, "monthlyArchives", {}, "owner");
  assert.equal(typeof r.body.storage.used_mb, "number");
  process.env.REPORTS_DB_LIMIT_MB = "1";
  try {
    const tight = await callAs(reports, "monthlyArchives", {}, "owner");
    assert.equal(tight.body.storage.warn, true);
  } finally {
    delete process.env.REPORTS_DB_LIMIT_MB;
  }
  assert.equal((await callAs(reports, "monthlyArchives", {}, "owner")).body.storage.warn, false);
});

// #70-a: a month saved as a PDF is closed: its bills can no longer be cancelled.
test("a bill in a closed month cannot be voided", async () => {
  await sales();
  const pool = await getPool();
  const old = (await pool.query("SELECT id FROM bills WHERE date_key='2020-01-15'")).rows[0];
  await archiveClosedMonths(pool, new Date("2020-02-01T05:00:00+05:30"));
  const r = await callAs(billing, "voidBill", { bill_id: old.id, reason: "late correction" }, "manager");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.match(JSON.stringify(r.body), /Month closed/);
  assert.equal((await pool.query("SELECT 1 FROM bill_voids WHERE bill_id=$1", [old.id])).rowCount, 0);
});

// #70-a: the PDF says when it was made.
test("the PDF is stamped with when it was generated", async () => {
  const pdf = await monthPdfFor(await getPool(), "2031-03", new Date("2031-03-10T12:00:00+05:30"));
  assert.match(pdf.toString("latin1"), /Generated 10 Mar 2031, 12:00/);
});

// #70-b: one build at a time, a second request reuses it, the open month cached 5 minutes.
test("PDF builds are single-flight and the open month is cached for 5 minutes", async () => {
  const pool = await getPool();
  let n = 0;
  const counted = { query: (sql: string, params?: unknown[]) => { n++; return pool.query(sql, params); } };
  const t = new Date("2032-06-10T12:00:00+05:30");
  await monthPdfFor(counted, "2032-05", new Date("2032-05-10T12:00:00+05:30")); // an open month, like the one below
  const one = n; n = 0;
  const [a, b] = await Promise.all([monthPdfFor(counted, "2032-06", t), monthPdfFor(counted, "2032-06", t)]);
  assert.equal(a, b);
  assert.equal(n, one, "two requests, one build");
  n = 0;
  assert.equal(await monthPdfFor(counted, "2032-06", new Date(t.getTime() + 60_000)), a);
  assert.equal(n, 0, "served from the cache");
  assert.notEqual(await monthPdfFor(counted, "2032-06", new Date(t.getTime() + 6 * 60_000)), a);
});

// #70-b: the bill list is capped, and says so.
test("the month's bill list is capped and flagged", async () => {
  await sales();
  const r = await monthReport(await getPool(), month, 2);
  assert.equal(r.bills.length, 2);
  assert.equal(r.bills_capped, true);
  assert.equal((await monthReport(await getPool(), month)).bills_capped, false);
});

// #70 UX: Bill history learns the month is closed before anyone types a reason.
test("a bill says whether its month is closed", async () => {
  await sales();
  const pool = await getPool();
  const old = (await pool.query("SELECT id FROM bills WHERE date_key='2020-01-15'")).rows[0];
  const now = (await pool.query("SELECT id FROM bills WHERE date_key=$1 LIMIT 1", [today])).rows[0];
  await archiveClosedMonths(pool, new Date("2020-02-01T05:00:00+05:30"));
  assert.equal((await callAs(queries, "getBill", { id: old.id }, "manager")).body.month_closed, true);
  assert.equal((await callAs(queries, "getBill", { id: now.id }, "manager")).body.month_closed, false);
});

// #70 race (security): a void waits while the month is being archived, then sees it closed.
test("a void waits for a month being archived, then is refused", async () => {
  await sales();
  const pool = await getPool();
  const old = (await pool.query("SELECT id FROM bills WHERE date_key='2020-01-15'")).rows[0];
  const archiver = await pool.connect();
  // As buildPdf does: SERIALIZABLE, the month lock, then it reads the month's bills.
  await archiver.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  await archiver.query("SELECT pg_advisory_xact_lock(hashtext('month:' || $1))", ["2020-01"]);
  await archiver.query("SELECT count(*) FROM bills b WHERE b.date_key BETWEEN '2020-01-01' AND '2020-01-31' AND NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id = b.id)");
  let settled = false;
  const voiding = callAs(billing, "voidBill", { bill_id: old.id, reason: "late correction" }, "manager").then((r) => { settled = true; return r; });
  try {
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(settled, false, "the void waits for the archive");
    await archiver.query("INSERT INTO monthly_reports (month, pdf) VALUES ('2020-01', '\\x00')");
  } finally {
    await archiver.query("COMMIT");
    archiver.release();
  }
  assert.equal((await voiding).status, 409);
});
