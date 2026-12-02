import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { randomUUID } from "crypto";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent } from "./_helpers";
import { handler as kitchen } from "../src/handlers/callable/kitchen";
import { handler as qrApi } from "../src/handlers/http/qrApi";
import { signWebhookBody } from "../src/lib/razorpay";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import type { FastifyInstance } from "fastify";

/**
 * QA-03 kitchen lifecycle and the Razorpay webhook (AWS migration pack).
 *
 * The webhook half runs through the real HTTP server on purpose: on AWS the
 * request passes a load balancer before Fastify, and the signature is over
 * the EXACT bytes Razorpay sent. Anything in front of the app that re-encodes
 * the body breaks every payment, so these tests pin that down at the wire.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";

let app: FastifyInstance;
let base: string;

before(async () => {
  await getPool();
  const built = buildServer({ logger: false, websiteOrders: true });
  app = built.app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(async () => {
  await app?.close();
  setBroadcastSink(null);
});

beforeEach(resetDb);

/* ── kitchen lifecycle ─────────────────────────────────────────────────── */

async function ticketIn(status: string, sourceId = randomUUID().replace(/-/g, "")): Promise<string> {
  const pool = await getPool();
  const id = "kt_" + randomUUID();
  await pool.query(
    `INSERT INTO kitchen_tickets (id, source, source_id, ref, items, status, date_key) VALUES ($1,'qr',$2,'QR-QA',$3,$4,'2026-11-30')`,
    [id, sourceId, JSON.stringify([{ name: "Dal", kind: "food", qty: 1, note: "" }]), status],
  );
  return id;
}

async function step(id: string, status: string, role = "kitchen") {
  const pool = await getPool();
  const uid = await seedUser(pool, role);
  const res: any = await kitchen(fakeEvent({ role, uid, action: "setKitchenTicketStatus", body: { id, status } }));
  return { status: res.statusCode as number, body: JSON.parse(res.body) };
}

test("QA-K1 every kitchen ticket transition: only forward moves are allowed, terminal states stay terminal", async () => {
  const pool = await getPool();
  const FROM = ["QUEUED", "PREPARING", "READY", "DONE", "CANCELLED"];
  const TO = ["PREPARING", "READY", "DONE", "QUEUED", "CANCELLED", "SERVED", ""];
  // 200 = moved (or already there), 409 = illegal move, 422 = not a status the kitchen may set
  const expected: Record<string, Record<string, number>> = {
    QUEUED: { PREPARING: 200, READY: 200, DONE: 200 },
    PREPARING: { PREPARING: 200, READY: 200, DONE: 200 },
    READY: { PREPARING: 409, READY: 200, DONE: 200 },
    DONE: { PREPARING: 409, READY: 409, DONE: 200 },
    CANCELLED: { PREPARING: 409, READY: 409, DONE: 409 },
  };
  const wrong: string[] = [];
  for (const from of FROM) {
    for (const to of TO) {
      const id = await ticketIn(from);
      const res = await step(id, to);
      const want = expected[from][to] ?? 422;
      const after = (await pool.query("SELECT status FROM kitchen_tickets WHERE id=$1", [id])).rows[0].status;
      if (res.status !== want) wrong.push(`${from} -> ${to || "(empty)"}: expected ${want}, got ${res.status}`);
      if (want === 200 && after !== to) wrong.push(`${from} -> ${to}: stored ${after}`);
      if (want !== 200 && after !== from) wrong.push(`${from} -> ${to || "(empty)"}: refused but stored ${after}`);
    }
  }
  assert.deepEqual(wrong, [], wrong.join("\n"));
});

test("QA-K2 a guest order goes QR -> reception -> kitchen -> served, and the guest sees each step", async () => {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const dish = await seedItem(pool, { kind: "food", categoryId: cat, name: "Dal Makhani", price: 220 });
  const tableId = await seedTable(pool, "K1");
  const token = (await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tableId])).rows[0].qr_token;
  const ev = (method: string, path: string, body?: unknown, session?: string): any => ({
    rawPath: path, body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    headers: session ? { "x-guest-session": session } : {}, queryStringParameters: {},
    requestContext: { http: { method, sourceIp: "10.1.1.1" } },
  });
  const placed: any = await qrApi(ev("POST", "/api/qr/orders", { token, items: [{ id: dish, kind: "food", qty: 2 }] }));
  assert.equal(placed.statusCode, 201, placed.body);
  const order = JSON.parse(placed.body).data;
  const guestView = async () => {
    const r: any = await qrApi(ev("GET", `/api/qr/orders/${order.public_ref}`, undefined, order.guest_session));
    assert.equal(r.statusCode, 200, r.body);
    return JSON.parse(r.body).data;
  };

  // No ticket exists until reception accepts.
  assert.equal((await pool.query("SELECT count(*)::int n FROM kitchen_tickets")).rows[0].n, 0);
  const cashierUid = await seedUser(pool, "billing");
  const acc: any = await kitchen(fakeEvent({ role: "billing", uid: cashierUid, action: "acceptOrderToKitchen", body: { source: "qr", id: order.public_ref } }));
  assert.equal(acc.statusCode, 200, acc.body);
  const ticket = JSON.parse(acc.body);
  assert.equal(ticket.status, "QUEUED");
  assert.equal(JSON.stringify(ticket).includes("220"), false, "the ticket carries no prices");

  const seen: string[] = [];
  for (const s of ["PREPARING", "READY", "DONE"]) {
    const r = await step(ticket.id, s);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = (await pool.query("SELECT kitchen_status FROM qr_orders WHERE public_ref=$1", [order.public_ref])).rows[0];
    assert.equal(row.kitchen_status, s, "the order follows its ticket");
    seen.push(JSON.stringify(await guestView()));
  }
  assert.equal(new Set(seen).size, 3, "the guest's view changes at every kitchen step");
  const t = (await pool.query("SELECT ready_at, done_at FROM kitchen_tickets WHERE id=$1", [ticket.id])).rows[0];
  assert.ok(t.ready_at && t.done_at && t.done_at >= t.ready_at, "ready and done are time-stamped in order");
});

test("QA-K3 two cooks tap READY on the same ticket at once: one move, one time stamp, nobody gets an error", async () => {
  const pool = await getPool();
  const id = await ticketIn("PREPARING");
  const replies = await Promise.all([step(id, "READY"), step(id, "READY"), step(id, "READY")]);
  for (const r of replies) assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (await pool.query("SELECT status, ready_at FROM kitchen_tickets WHERE id=$1", [id])).rows[0];
  assert.equal(row.status, "READY");
  assert.ok(row.ready_at, "ready time stamped");
  for (const r of replies) {
    assert.equal(new Date(r.body.ready_at).getTime(), new Date(row.ready_at).getTime(), "every cook is shown the one stored ready time");
  }
});

/* ── Razorpay webhook over HTTP ────────────────────────────────────────── */

async function websiteOrder(pricePaise = 12345) {
  const pool = await getPool();
  const cat = await seedCategory(pool, "food");
  const item = await seedItem(pool, { kind: "food", categoryId: cat, name: "Thali", price: pricePaise / 100 });
  const res = await fetch(`${base}/api/website/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test-website-key" },
    body: JSON.stringify({ items: [{ id: item, qty: 1 }], customer: { name: "Asha", phone: "9800000000" }, fulfillment: { type: "pickup" } }),
  });
  const body = (await res.json()) as any;
  assert.equal(res.status, 201, JSON.stringify(body));
  return body as { ref: string; payment: { providerOrderId: string }; advancePaise: number; balancePaise: number; totalPaise: number };
}

function hook(raw: string, signature?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["x-razorpay-signature"] = signature;
  return fetch(`${base}/api/razorpay/webhook`, { method: "POST", headers, body: raw });
}

const sign = (raw: string) => signWebhookBody("test-webhook-secret", raw);
const captured = (orderId: string, amount: number, payId = "pay_" + randomUUID().slice(0, 8)) =>
  ({ event: "payment.captured", payload: { payment: { entity: { id: payId, order_id: orderId, amount, currency: "INR" } } } });

async function orderRow(ref: string) {
  const pool = await getPool();
  return (await pool.query("SELECT status, payment_status, paid_paise FROM website_orders WHERE ref=$1", [ref])).rows[0];
}

test("QA-W1 an odd-paise order: the 50% advance and the balance are whole paise and add up to the total", async () => {
  const o = await websiteOrder(12345);
  assert.equal(o.totalPaise, 12345);
  assert.ok(Number.isInteger(o.advancePaise) && Number.isInteger(o.balancePaise));
  assert.equal(o.advancePaise + o.balancePaise, o.totalPaise);
  assert.equal(o.advancePaise, 6173, "half of 123.45, rounded to the paisa");
});

test("QA-W2 the signature is checked over the exact bytes: missing, wrong, or re-encoded bodies change nothing", async () => {
  const o = await websiteOrder();
  const payload = captured(o.payment.providerOrderId, o.advancePaise);
  const compact = JSON.stringify(payload);
  const pretty = JSON.stringify(payload, null, 2); // what a proxy that re-serialises JSON would forward

  for (const [label, res] of [
    ["no signature header", await hook(compact)],
    ["empty signature", await hook(compact, "")],
    ["signature of other bytes", await hook(pretty, sign(compact))],
    ["right signature, body altered", await hook(compact.replace(String(o.advancePaise), String(o.advancePaise + 1)), sign(compact))],
  ] as const) {
    await res.arrayBuffer();
    assert.equal(res.status, 401, label);
  }
  assert.equal((await orderRow(o.ref)).status, "PENDING_PAYMENT");

  // The same pretty-printed bytes, correctly signed, are accepted: the server
  // verifies what arrived, it does not re-serialise.
  const ok = await hook(pretty, sign(pretty));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as any).status, "confirmed");
  assert.equal((await orderRow(o.ref)).status, "CONFIRMED");
});

test("QA-W3 payment.captured then order.paid for the same order, plus five duplicate deliveries at once: the advance is counted once", async () => {
  const o = await websiteOrder();
  const first = captured(o.payment.providerOrderId, o.advancePaise, "pay_qa_dup");
  const raw = JSON.stringify(first);
  const replies = await Promise.all(Array.from({ length: 5 }, () => hook(raw, sign(raw))));
  const statuses = await Promise.all(replies.map(async (r) => [r.status, ((await r.json()) as any).status]));
  assert.ok(statuses.every(([code]) => code === 200), JSON.stringify(statuses));
  assert.equal(statuses.filter(([, s]) => s === "confirmed").length, 1, JSON.stringify(statuses));

  const paid = JSON.stringify({ event: "order.paid", payload: { order: { entity: { id: o.payment.providerOrderId, amount_paid: o.advancePaise, currency: "INR" } } } });
  const second = await hook(paid, sign(paid));
  assert.equal(second.status, 200);
  assert.equal(((await second.json()) as any).status, "already-confirmed");

  const row = await orderRow(o.ref);
  assert.equal(row.status, "CONFIRMED");
  assert.equal(Number(row.paid_paise), o.advancePaise, "money counted once");
  const pool = await getPool();
  const markers = (await pool.query("SELECT marker_id FROM website_payments WHERE ref=$1", [o.ref])).rows.map((r) => r.marker_id).sort();
  assert.deepEqual(markers, [`order_paid:${o.payment.providerOrderId}`, "pay_qa_dup"]);
});

test("QA-W4 a failure after confirmation, an unparseable signed body and an unknown order all leave the books alone", async () => {
  const o = await websiteOrder();
  const ok = JSON.stringify(captured(o.payment.providerOrderId, o.advancePaise));
  assert.equal((await hook(ok, sign(ok))).status, 200);

  const failed = JSON.stringify({ event: "payment.failed", payload: { payment: { entity: { id: "pay_late_fail", order_id: o.payment.providerOrderId, amount: o.advancePaise } } } });
  const r1 = await hook(failed, sign(failed));
  assert.equal(r1.status, 200);
  assert.equal((await orderRow(o.ref)).status, "CONFIRMED", "a late failure never reverts a paid order");

  const junk = "{not json";
  const r2 = await hook(junk, sign(junk));
  assert.equal(r2.status, 200, "signed but unparseable: acknowledged so Razorpay stops retrying");
  assert.equal(((await r2.json()) as any).ignored, "unparseable");

  const pool = await getPool();
  const before = (await pool.query("SELECT count(*)::int n FROM website_payments")).rows[0].n;
  const stray = JSON.stringify(captured("order_not_ours", 5000, "pay_stray"));
  const r3 = await hook(stray, sign(stray));
  assert.equal(r3.status, 200);
  assert.equal(((await r3.json()) as any).status, "no-matching-order");
  assert.equal((await pool.query("SELECT count(*)::int n FROM website_payments")).rows[0].n, before, "nothing recorded for a stranger's order");
  assert.equal(Number((await orderRow(o.ref)).paid_paise), o.advancePaise);
});

test("QA-W5 with website ordering switched off, the webhook is closed and touches nothing", async () => {
  const closed = buildServer({ logger: false, websiteOrders: false }).app;
  await closed.listen({ port: 0, host: "127.0.0.1" });
  try {
    const addr = closed.server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/razorpay/webhook`;
    const raw = JSON.stringify(captured("order_x", 100));
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-razorpay-signature": sign(raw) }, body: raw });
    assert.equal(res.status, 503);
    const pool = await getPool();
    assert.equal((await pool.query("SELECT count(*)::int n FROM website_payments")).rows[0].n, 0);
  } finally {
    await closed.close();
  }
});
