import "./_env";
import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import { getPool } from "../src/lib/db";
import { RealtimeHub, channelsForRole } from "../src/server/wsHub";
import { PgFanout } from "../src/server/pgFanout";
import { setBroadcastSink, broadcast, notifyWaiter } from "../src/lib/broadcastClient";

/**
 * Security R9 / W-SEC-05/06 (FEAT-W): a waiter hears only the `waiter`
 * channel, and only about their own orders - every frame there names one uid
 * and goes to that user's sockets alone, as {type, ref}. It must hold across
 * replicas, where frames travel through Postgres (pgFanout).
 */
type Frame = Record<string, unknown>;
function fakeSocket() {
  const frames: Frame[] = [];
  return {
    frames,
    readyState: 1,
    send(f: string) { frames.push(JSON.parse(f)); },
    on() { /* close/error/pong are not exercised here */ },
    close() { /* */ },
    ping() { /* */ },
  };
}
const app = (s: { frames: Frame[] }) => s.frames.filter((f) => f.type !== "connected");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error("timed out waiting for " + what); await wait(25); }
}

test("a waiter subscribes to the waiter channel only; no other role hears it", () => {
  assert.deepEqual(channelsForRole("waiter"), ["waiter"]);
  for (const role of ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing"] as const) {
    assert.ok(!channelsForRole(role).includes("waiter"), role);
  }
});

test("a waiter frame reaches only the named waiter's sockets, as {channel, type, ref, serverTime}", () => {
  const hub = new RealtimeHub();
  const a1 = fakeSocket(); const a2 = fakeSocket(); const b = fakeSocket(); const till = fakeSocket(); const cook = fakeSocket();
  hub.add(a1 as any, "u_a", "waiter"); hub.add(a2 as any, "u_a", "waiter"); hub.add(b as any, "u_b", "waiter");
  hub.add(till as any, "u_t", "billing"); hub.add(cook as any, "u_c", "kitchen");
  hub.publish("waiter", { type: "waiter_order.accepted", ref: "r1", to: "u_a", items: [{ name: "leak" }], grand_total: 999 });
  for (const s of [a1, a2]) {
    assert.equal(app(s).length, 1);
    assert.deepEqual(Object.keys(app(s)[0]).sort(), ["channel", "ref", "serverTime", "type"]);
    assert.deepEqual([app(s)[0].channel, app(s)[0].type, app(s)[0].ref], ["waiter", "waiter_order.accepted", "r1"]);
  }
  for (const s of [b, till, cook]) assert.equal(app(s).length, 0);
});

test("a waiter frame naming no one reaches no one; reception and kitchen frames never reach a waiter", () => {
  const hub = new RealtimeHub();
  const w = fakeSocket();
  hub.add(w as any, "u_a", "waiter");
  hub.publish("waiter", { type: "waiter_order.accepted", ref: "r1" });
  hub.publish("live_orders", { type: "qr_order.created", ref: "r1" });
  hub.publish("kitchen", { type: "ticket.created", ticket: { id: "t" } });
  hub.publish("website_orders", { type: "order.created", id: "o" });
  assert.equal(app(w).length, 0);
});

test("notifyWaiter sends {type, ref} to that uid on the waiter channel, and nothing without a uid", async () => {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  setBroadcastSink((channel, payload) => { sent.push({ channel, payload }); });
  try {
    await notifyWaiter("u_a", "waiter_order.rejected", "r9");
    await notifyWaiter(null, "waiter_order.rejected", "r9");
    assert.deepEqual(sent, [{ channel: "waiter", payload: { type: "waiter_order.rejected", ref: "r9", to: "u_a" } }]);
  } finally { setBroadcastSink(null); }
});

test("without a hub, the legacy socket path sends no waiter frames", async () => {
  setBroadcastSink(null);
  process.env.WS_API_ENDPOINT = "http://127.0.0.1:9/never-called";
  try {
    // Reaching the AWS client would throw on the bad endpoint; the waiter channel must return first.
    await broadcast("waiter", { type: "waiter_order.accepted", ref: "r1", to: "u_a" });
  } finally { delete process.env.WS_API_ENDPOINT; }
});

describe("across two replicas (pg fan-out)", () => {
  const hubA = new RealtimeHub();
  const hubB = new RealtimeHub();
  let fa: PgFanout; let fb: PgFanout;
  const channel = "pos_rt_waiter_" + process.pid;
  before(async () => {
    fa = new PgFanout({ getPool, channel, deliver: hubA.publish, reconnectMinMs: 50, keepaliveMs: 500 });
    fb = new PgFanout({ getPool, channel, deliver: hubB.publish, reconnectMinMs: 50, keepaliveMs: 500 });
    fa.start(); fb.start();
    await Promise.all([fa.ready(), fb.ready()]);
  });
  after(async () => { await fa?.stop(); await fb?.stop(); });

  test("a frame published on replica A for a waiter connected to replica B reaches only that waiter", async () => {
    const mine = fakeSocket(); const other = fakeSocket(); const till = fakeSocket();
    hubB.add(mine as any, "u_a", "waiter");
    hubB.add(other as any, "u_b", "waiter");
    hubB.add(till as any, "u_t", "billing");
    const payload = { type: "waiter_order.status", ref: "r42", to: "u_a" };
    hubA.publish("waiter", payload); // local delivery on A (nobody there)
    await fa.publish("waiter", payload); // and on to B through Postgres
    await until(() => app(mine).length >= 1, 5_000, "the waiter on B");
    await wait(300);
    assert.deepEqual(app(mine).map((f) => [f.type, f.ref]), [["waiter_order.status", "r42"]]);
    assert.deepEqual(Object.keys(app(mine)[0]).sort(), ["channel", "ref", "serverTime", "type"]);
    assert.equal(app(other).length, 0);
    assert.equal(app(till).length, 0);
  });
});
