import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import WebSocket from "ws";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { setBroadcastSink, type BroadcastChannel } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import { handler as websiteApi } from "../src/handlers/http/websiteApi";
import { handler as paymentWebhook } from "../src/handlers/http/paymentWebhook";
import { handler as kitchenHandler } from "../src/handlers/callable/kitchen";
import { signWebhookBody } from "../src/lib/razorpay";
import type { FastifyInstance } from "fastify";

/**
 * T-11: the reception QR board went stale. Accepting an order and the kitchen
 * moving it to PREPARING/READY/DONE were broadcast on `kitchen` only, so a
 * cashier (subscribed to live_orders + website_orders, never kitchen) kept
 * seeing NEW and an "Accept to Kitchen" button until a reload.
 *
 * Reception must now get a quiet status update on its own channel — never a
 * new-order alarm (only `qr_order.created` / `order.confirmed` ring) — and the
 * kitchen must still never hear live_orders.
 */

let app: FastifyInstance;
let base: string;
const PASSWORD = "Dinner#2026";

before(async () => {
  await getPool();
  const built = buildServer({ logger: false });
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

async function staff(role: string, username: string): Promise<string> {
  const pool = await getPool();
  const uid = await seedUser(pool, role, username);
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256"), username);
  const r = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  return ((await r.json()) as any).token;
}

function socket(token: string): Promise<{ ws: WebSocket; frames: any[] }> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
    const frames: any[] = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (!["heartbeat", "connected", "tables.changed"].includes(m.type)) frames.push(m); // tables.changed: a content-free refresh (#6)
    });
    ws.on("error", rej);
    ws.on("open", () => res({ ws, frames }));
  });
}

const callable = async (token: string, mod: string, action: string, body: unknown) => {
  const r = await fetch(`${base}/api/callable/${mod}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as any };
};
const settle = () => new Promise((r) => setTimeout(r, 400));
const RINGS = new Set(["qr_order.created", "order.confirmed", "ticket.created"]);

test("accept and every kitchen status change update the cashier's QR board quietly; the cook never hears live_orders", async () => {
  const pool = await getPool();
  const cashier = await staff("billing", "board_cashier");
  const cook = await staff("kitchen", "board_cook");
  const manager = await staff("manager", "board_manager");
  const tableId = await seedTable(pool, "T3");
  const { rows } = await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tableId]);
  const catId = await seedCategory(pool, "food", "Mains");
  const itemId = await seedItem(pool, { kind: "food", categoryId: catId, name: "Dal Makhani", price: 220 });

  const reception = await socket(cashier);
  const kitchen = await socket(cook);
  try {
    const placed = await fetch(`${base}/api/qr/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: rows[0].qr_token, items: [{ id: itemId, kind: "food", qty: 1 }] }),
    });
    const ref = ((await placed.json()) as any).data.public_ref;
    await settle();
    assert.deepEqual(reception.frames.map((f) => f.type), ["qr_order.created"], "the new order rings reception once");
    reception.frames.length = 0;

    // A manager accepts it (not the cashier whose board is open).
    const accepted = await callable(manager, "kitchen", "acceptOrderToKitchen", { source: "qr", id: ref });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const ticketId = accepted.body.data?.id ?? accepted.body.id;
    await settle();

    const afterAccept = reception.frames.filter((f) => f.ref === ref);
    assert.equal(afterAccept.length, 1, `one board update after accept: ${JSON.stringify(reception.frames)}`);
    assert.equal(afterAccept[0].channel, "live_orders");
    assert.equal(afterAccept[0].type, "qr_order.status");
    assert.equal(afterAccept[0].status, "ACCEPTED");
    assert.equal(afterAccept[0].kitchen_status, "QUEUED");
    reception.frames.length = 0;

    for (const to of ["PREPARING", "READY", "DONE"]) {
      const moved = await callable(cook, "kitchen", "setKitchenTicketStatus", { id: ticketId, status: to });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
    }
    await settle();
    const statuses = reception.frames.filter((f) => f.type === "qr_order.status" && f.ref === ref).map((f) => f.kitchen_status);
    assert.deepEqual(statuses, ["PREPARING", "READY", "DONE"], JSON.stringify(reception.frames));

    // Reception was never rung by any of this, and got no kitchen chatter.
    const allReception = [...afterAccept, ...reception.frames];
    assert.equal(allReception.filter((f) => RINGS.has(f.type)).length, 0, "status updates must not ring reception");
    assert.ok(allReception.every((f) => f.channel === "live_orders"), "reception hears only its own channels");

    // The cook got the ticket and its moves, and never a live_orders frame.
    assert.ok(kitchen.frames.length >= 1);
    assert.ok(kitchen.frames.every((f) => f.channel === "kitchen"), JSON.stringify(kitchen.frames));
  } finally {
    reception.ws.close();
    kitchen.ws.close();
  }
});

test("a website order's acceptance and kitchen progress update the website board on website_orders, without ringing", async () => {
  const pool = await getPool();
  const captured: Array<{ channel: BroadcastChannel; payload: any }> = [];
  setBroadcastSink((channel, payload) => {
    captured.push({ channel, payload });
  });
  try {
    const catId = await seedCategory(pool, "food", "Mains");
    const itemId = await seedItem(pool, { kind: "food", categoryId: catId, name: "Thali", price: 200 });
    const created: any = await websiteApi({
      rawPath: "/api/website/orders",
      requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
      headers: { "x-api-key": "test-website-key" },
      body: JSON.stringify({ items: [{ id: itemId, qty: 1 }], customer: { name: "Ravi", phone: "9000000000" }, fulfillment: { type: "pickup" } }),
      isBase64Encoded: false,
    } as any);
    const order = JSON.parse(created.body);
    const raw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_board", order_id: order.payment.providerOrderId, amount: order.advancePaise, currency: "INR" } } } });
    await paymentWebhook({
      rawPath: "/api/razorpay/webhook",
      requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
      headers: { "x-razorpay-signature": signWebhookBody("test-webhook-secret", raw) },
      body: raw,
      isBase64Encoded: false,
    } as any);
    const id = (await pool.query("SELECT id FROM website_orders WHERE ref=$1", [order.ref])).rows[0].id;
    const uid = await seedUser(pool, "billing");
    const ev = (action: string, body: unknown, role = "billing", who = uid) => ({
      headers: {}, body: JSON.stringify(body), isBase64Encoded: false, pathParameters: { action },
      requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" }, authorizer: { jwt: { claims: { sub: who, "custom:pos_uid": who, "custom:role": role, "cognito:username": "t" } } } },
      rawPath: "/api/test",
    });

    captured.length = 0;
    const acc: any = await kitchenHandler(ev("acceptOrderToKitchen", { source: "website", id }) as any);
    assert.equal(acc.statusCode, 200, acc.body);
    const ticketId = JSON.parse(acc.body).data?.id ?? JSON.parse(acc.body).id;
    const cookUid = await seedUser(pool, "kitchen");
    await kitchenHandler(ev("setKitchenTicketStatus", { id: ticketId, status: "PREPARING" }, "kitchen", cookUid) as any);

    const board = captured.filter((c) => c.channel === "website_orders");
    assert.deepEqual(board.map((c) => [c.payload.type, c.payload.id, c.payload.kitchen_status]), [
      ["order.status", id, "QUEUED"],
      ["order.status", id, "PREPARING"],
    ]);
    assert.equal(board[0].payload.status, "PREPARING", "accepting a CONFIRMED website order moves it to PREPARING");
    assert.equal(captured.filter((c) => c.channel === "live_orders").length, 0, "a website order does not touch the QR board");
    assert.equal(board.filter((c) => RINGS.has(c.payload.type)).length, 0);
  } finally {
    setBroadcastSink(null);
  }
});
