import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser, seedTable, seedCategory, seedItem } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { setBroadcastSink, broadcast } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import type { FastifyInstance } from "fastify";

/**
 * Security L3 (FEAT-W): the waiter sweep over the real server - the HTTP
 * routes outside /api/callable, and a live WebSocket. A signed-in waiter gets
 * 403 on every staff route that is not the waiter's own; the waiter's socket
 * hears only its own {type, ref} frames, never live_orders or kitchen.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";
let app: FastifyInstance;
let base: string;
const PASSWORD = "Waiter#2026a";

before(async () => {
  await getPool();
  app = buildServer({ logger: false, websiteOrders: true }).app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
after(async () => { await app?.close(); setBroadcastSink(null); });
beforeEach(resetDb);

async function signIn(role: string, username: string) {
  const pool = await getPool();
  const uid = await seedUser(pool, role, username);
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256"), username);
  const r = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: PASSWORD }) });
  assert.equal(r.status, 200);
  return { uid, token: ((await r.json()) as any).token as string };
}

test("L3: a waiter gets 403 on the staff HTTP routes, and its own session routes still work", async () => {
  const w = await signIn("waiter", "waiter1");
  const auth = { authorization: `Bearer ${w.token}` };
  for (const path of ["/api/reports/export?type=FOOD", "/api/realtime/stats"]) {
    const r = await fetch(base + path, { headers: auth });
    assert.equal(r.status, 403, `${path} -> ${r.status}`);
    assert.doesNotMatch(await r.text(), /grand_total|bill_no|byChannel|fanout/, `${path} leaks nothing`);
  }
  // The website API takes a website key, not a staff session.
  const site = await fetch(`${base}/api/website/menu`, { headers: auth });
  assert.ok([401, 403].includes(site.status), `/api/website/menu -> ${site.status}`);
  const me = await fetch(`${base}/api/auth/me`, { headers: auth });
  assert.equal(me.status, 200);
  assert.equal(((await me.json()) as any).user.role, "waiter");
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: "POST", headers: auth })).status, 200);
});

test("L3: a waiter's socket subscribes to its own channel only and never hears reception or the kitchen", async () => {
  const w = await signIn("waiter", "waiter1");
  const other = await signIn("waiter", "waiter2");
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(w.token)}`);
  const frames: any[] = [];
  socket.on("message", (raw) => frames.push(JSON.parse(String(raw))));
  await new Promise((r, j) => { socket.once("open", r); socket.once("error", j); });
  const until = async (ok: () => boolean) => { const end = Date.now() + 5000; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); };
  await until(() => frames.some((f) => f.type === "connected"));
  assert.deepEqual(frames.find((f) => f.type === "connected").channels, ["waiter"]);

  await broadcast("live_orders", { type: "qr_order.created", ref: "r1" });
  await broadcast("kitchen", { type: "ticket.created", ticket: { id: "t1", items: [] } });
  await broadcast("website_orders", { type: "order.confirmed", ref: "w1" });
  await broadcast("waiter", { type: "waiter_order.accepted", ref: "theirs", to: other.uid });
  await broadcast("waiter", { type: "waiter_order.accepted", ref: "mine", to: w.uid, grand_total: 999 });
  await until(() => frames.some((f) => f.ref === "mine"));
  await new Promise((r) => setTimeout(r, 300));
  socket.close();
  const heard = frames.filter((f) => !["connected", "heartbeat"].includes(f.type));
  assert.equal(heard.length, 1, JSON.stringify(heard));
  assert.deepEqual(Object.keys(heard[0]).sort(), ["channel", "ref", "serverTime", "type"]);
  assert.equal(heard[0].ref, "mine");
});

test("L3: a waiter's order over the real server rings reception, and the waiter hears only {type, ref}", async () => {
  const pool = await getPool();
  const w = await signIn("waiter", "waiter1");
  const till = await signIn("billing", "cashier");
  const tableId = await seedTable(pool, "T1");
  const dish = await seedItem(pool, { kind: "food", categoryId: await seedCategory(pool, "food", "Mains"), name: "Thali", price: 150 });
  const sock = (token: string) => {
    const s = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
    const got: any[] = [];
    s.on("message", (raw) => got.push(JSON.parse(String(raw))));
    return { s, got, open: new Promise((r) => s.once("open", r)) };
  };
  const ws = sock(w.token); const rs = sock(till.token);
  await Promise.all([ws.open, rs.open]);
  await new Promise((r) => setTimeout(r, 200));
  const call = (token: string, mod: string, action: string, body: unknown) =>
    fetch(`${base}/api/callable/${mod}/${action}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  const o = await call(w.token, "waiter", "createOrder", { tableId, clientRef: randomBytes(18).toString("base64url"), items: [{ id: dish, qty: 1 }] });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal((await call(till.token, "kitchen", "acceptOrderToKitchen", { source: "qr", id: o.body.ref })).status, 200);
  await new Promise((r) => setTimeout(r, 500));
  ws.s.close(); rs.s.close();
  assert.ok(rs.got.some((f) => f.channel === "live_orders" && f.type === "qr_order.created" && f.ref === o.body.ref), "reception rang");
  // "tables.changed" goes to every waiter and carries nothing at all (#6).
  for (const f of ws.got.filter((g) => g.type === "tables.changed")) assert.deepEqual(Object.keys(f).sort(), ["channel", "serverTime", "type"]);
  const mine = ws.got.filter((f) => f.channel && f.type !== "tables.changed");
  assert.ok(mine.length >= 2, JSON.stringify(mine));
  for (const f of mine) {
    assert.equal(f.channel, "waiter");
    assert.deepEqual(Object.keys(f).sort(), ["channel", "ref", "serverTime", "type"]);
  }
});
