import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach, mock } from "node:test";
import crypto from "crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { handler as websiteApi } from "../src/handlers/http/websiteApi";
import { handler as webhook } from "../src/handlers/http/paymentWebhook";
import { signWebhookBody } from "../src/lib/razorpay";
import { websiteKeyOk } from "../src/lib/websiteKeys";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";

/**
 * Security audit follow-up, 1 Dec 2026 (SECURITY_AUDIT_REPORT.md): SEC-M5 and
 * the Lows (a) to (d) the Manager asked for. Each fails on the code before.
 */

let app: Awaited<ReturnType<typeof buildServer>>["app"];
before(async () => {
  await getPool();
  app = buildServer({ logger: false, websiteOrders: true }).app;
  await app.ready();
});
after(async () => {
  await app?.close();
  setBroadcastSink(null);
});
beforeEach(resetDb);

async function createOrder(): Promise<any> {
  const pool = await getPool();
  const n = crypto.randomUUID().slice(0, 8);
  const cat = await seedCategory(pool, "food", "Mains " + n);
  const item = await seedItem(pool, { kind: "food", categoryId: cat, name: "Thali " + n, price: 200 });
  const res: any = await websiteApi({
    rawPath: "/api/website/orders", requestContext: { http: { method: "POST" } },
    headers: { "x-api-key": "test-website-key" },
    body: JSON.stringify({ items: [{ id: item, qty: 2 }], customer: { name: "Ravi", phone: "9800000000", email: "r@example.com" }, fulfillment: { type: "pickup" } }),
    isBase64Encoded: false,
  } as any);
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body);
}

const getOrder = (ref: string, token?: string) =>
  websiteApi({
    rawPath: `/api/website/orders/${ref}`, requestContext: { http: { method: "GET" } },
    headers: { "x-api-key": "test-website-key", ...(token !== undefined ? { "x-order-token": token } : {}) },
  } as any) as Promise<any>;

/* ── SEC-M5: website order lookup needs the order's own token ──────────── */

test("SEC-M5: an order reference alone no longer returns the customer's details", async () => {
  const a = await createOrder();
  const b = await createOrder();
  assert.match(String(a.accessToken), /^[A-Za-z0-9_-]{43}$/, "POST hands the website an unguessable per-order token");
  for (const [label, token] of [["no token", undefined], ["empty", ""], ["wrong", "x".repeat(43)], ["another order's", b.accessToken]] as const) {
    const res = await getOrder(a.ref, token);
    assert.equal(res.statusCode, 404, `${label} token`);
    assert.doesNotMatch(res.body, /9800000000|Ravi/);
  }
  // Same answer as an order that does not exist: references cannot be probed.
  assert.equal((await getOrder("WEB-999999", a.accessToken)).statusCode, 404);
  const ok = await getOrder(a.ref, a.accessToken);
  assert.equal(ok.statusCode, 200);
  assert.equal(JSON.parse(ok.body).customer.phone, "9800000000");
});

/* ── (a) website API key compared in constant time ─────────────────────── */

test("(a) website API keys are compared with timingSafeEqual over equal-length digests", () => {
  const spy = mock.method(crypto, "timingSafeEqual");
  try {
    assert.equal(websiteKeyOk("k-one-0123456789abcdefghij", "k-one-0123456789abcdefghij,k-two-0123456789abcdefghij"), true);
    assert.equal(websiteKeyOk("k-two-0123456789abcdefghij", "k-one-0123456789abcdefghij, k-two-0123456789abcdefghij "), true);
    assert.equal(websiteKeyOk("k-one-0123456789abcdefghi", "k-one-0123456789abcdefghij"), false, "a prefix is not the key");
    assert.equal(websiteKeyOk("", "k-one-0123456789abcdefghij"), false);
    assert.equal(websiteKeyOk("anything", ""), false, "no keys configured: nothing matches");
    assert.ok(spy.mock.callCount() >= 4, "every comparison goes through timingSafeEqual");
    for (const c of spy.mock.calls) assert.equal((c.arguments[0] as Buffer).length, (c.arguments[1] as Buffer).length);
  } finally {
    spy.mock.restore();
  }
});

/* ── (b) the webhook requires INR ──────────────────────────────────────── */

function deliver(entity: Record<string, unknown>, event = "payment.captured") {
  const raw = JSON.stringify({ event, payload: { payment: { entity } } });
  return webhook({ requestContext: { http: { method: "POST" } }, headers: { "x-razorpay-signature": signWebhookBody("test-webhook-secret", raw) }, body: raw, isBase64Encoded: false } as any) as Promise<any>;
}
const statusOf = async (ref: string) => (await (await getPool()).query("SELECT status FROM website_orders WHERE ref=$1", [ref])).rows[0].status;

test("(b) a capture in another currency, or with none, never confirms an order", async () => {
  for (const currency of ["USD", undefined]) {
    await resetDb();
    const o = await createOrder();
    const res = await deliver({ id: "pay_cur_" + String(currency), order_id: o.payment.providerOrderId, amount: o.advancePaise, ...(currency ? { currency } : {}) });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).status, "currency-mismatch", String(currency));
    assert.notEqual(await statusOf(o.ref), "CONFIRMED", `currency ${currency}`);
  }
  await resetDb();
  const o = await createOrder();
  await deliver({ id: "pay_inr", order_id: o.payment.providerOrderId, amount: o.advancePaise, currency: "INR" });
  assert.equal(await statusOf(o.ref), "CONFIRMED", "INR with the exact advance confirms");
});

/* ── (c) key material is ignored by git ────────────────────────────────── */

test("(c) private keys and certificate bundles are git-ignored", () => {
  const root = resolve(__dirname, "../../../..");
  for (const p of ["deploy/tls/server.pem", "server.key", "pos/aws/backend/cert.p12", "certs/client.pfx"]) {
    const r = spawnSync("git", ["-C", root, "check-ignore", "-q", "--no-index", p]);
    assert.equal(r.status, 0, `${p} must be ignored`);
  }
});

/* ── (d) /api/health is minimal; counts behind staff auth ──────────────── */

test("(d) the public health check carries no connection counts", async () => {
  const res = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.json()).sort(), ["db", "ok", "time"]);
  assert.equal(res.json().ok, true);
});

test("(d) realtime counts are on an admin/manager-only route", async () => {
  const pool = await getPool();
  const tokenFor = async (role: string) => {
    const uid = await seedUser(pool, role, "u_" + role);
    await writeCredential(uid, generatePasswordHash("Dinner#2026", "pbkdf2:sha256:1000"), "u_" + role);
    const r = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json" }, payload: JSON.stringify({ username: "u_" + role, password: "Dinner#2026" }) });
    return r.json().token as string;
  };
  assert.equal((await app.inject({ method: "GET", url: "/api/realtime/stats" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/realtime/stats", headers: { authorization: "Bearer " + (await tokenFor("billing")) } })).statusCode, 403);
  const ok = await app.inject({ method: "GET", url: "/api/realtime/stats", headers: { authorization: "Bearer " + (await tokenFor("admin")) } });
  assert.equal(ok.statusCode, 200);
  assert.equal(typeof ok.json().total, "number");
  assert.ok(ok.json().byChannel);
});
