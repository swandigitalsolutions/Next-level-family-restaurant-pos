import "./_env";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, beforeEach, afterEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser, fakeEvent } from "./_helpers";
import { setBroadcastSink, type BroadcastChannel } from "../src/lib/broadcastClient";
import { RealtimeHub, alarmsForRole, channelsForRole } from "../src/server/wsHub";
import { handler as qrApi } from "../src/handlers/http/qrApi";
import { handler as queries } from "../src/handlers/callable/queries";
import { escalateDue } from "../src/lib/escalation";

/**
 * #75 + B9: a QR order that needs accepting goes to billing first. The
 * manager sees and hears it only once it has waited ORDER_ESCALATE_MIN (5)
 * minutes unaccepted; admin never gets floor orders. Enforced on the server.
 */

let captured: Array<{ channel: BroadcastChannel; payload: any }> = [];
beforeEach(async () => {
  await resetDb();
  captured = [];
  setBroadcastSink((channel, payload) => { captured.push({ channel, payload }); });
});
afterEach(() => setBroadcastSink(null));

async function placeOrder(): Promise<string> {
  const pool = await getPool();
  const tableId = await seedTable(pool, `T${Math.random().toString(36).slice(2, 6)}`);
  const { rows } = await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tableId]);
  const cat = await seedCategory(pool, "food", `C${Math.random().toString(36).slice(2, 6)}`);
  const item = await seedItem(pool, { kind: "food", categoryId: cat, name: `Dosa ${Math.random()}`, price: 120 });
  const res: any = await qrApi({
    rawPath: "/api/qr/orders", requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } },
    headers: { "content-type": "application/json" }, isBase64Encoded: false,
    body: JSON.stringify({ token: rows[0].qr_token, customer_name: "Guest", items: [{ id: item, kind: "food", qty: 1 }] }),
  } as any);
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body).data.public_ref;
}
const age = async (ref: string, minutes: number) =>
  (await getPool()).query("UPDATE qr_orders SET created_at = now() - make_interval(secs => $2::float * 60) WHERE public_ref = $1", [ref, minutes]);
async function board(role: string): Promise<string[]> {
  const res: any = await queries(fakeEvent({ role, uid: await seedUser(await getPool(), role), action: "qrAdminOrders", body: { status: "NEW", scope: "all" } }));
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body).orders.map((o: any) => o.public_ref).sort();
}

test("feeds: billing gets orders, the manager escalations (+ the kitchen board, silent), admin none", () => {
  assert.deepEqual(channelsForRole("billing").sort(), ["live_orders", "website_orders"]);
  assert.deepEqual(channelsForRole("manager").sort(), ["escalation", "kitchen"]);
  assert.deepEqual(channelsForRole("admin"), []);
  // B9: what rings. The manager is rung for an escalated order only, never for a ticket.
  assert.deepEqual(alarmsForRole("manager"), ["escalation"]);
  assert.deepEqual(alarmsForRole("admin"), []);
  assert.deepEqual(alarmsForRole("kitchen"), ["kitchen"]);
  assert.deepEqual(alarmsForRole("billing").sort(), ["live_orders", "website_orders"]);
});

test("the board: billing sees every new order; the manager only those waiting 5+ minutes; admin none", async () => {
  const fresh = await placeOrder();
  const late = await placeOrder();
  await age(late, 6);
  assert.deepEqual(await board("billing"), [fresh, late].sort());
  assert.deepEqual(await board("manager"), [late]);
  assert.deepEqual(await board("admin"), []);
});

test("the sweep escalates an order once, when its 5 minutes are up, and never an accepted one", async () => {
  const pool = await getPool();
  const late = await placeOrder();
  const accepted = await placeOrder();
  const fresh = await placeOrder();
  await age(late, 5.2); await age(accepted, 5.2); await age(fresh, 1);
  await pool.query("UPDATE qr_orders SET status = 'ACCEPTED' WHERE public_ref = $1", [accepted]);
  captured = [];
  await escalateDue(pool);
  const sent = captured.filter((c) => c.channel === "escalation");
  assert.deepEqual(sent.map((c) => [c.payload.type, c.payload.ref]), [["qr_order.escalated", late]]);
  captured = [];
  await escalateDue(pool); // the next sweep: already escalated
  assert.equal(captured.length, 0);
});

// Self-healing: the sweep keeps no window in memory, so an order that came due
// while the server was down (or a sweep failed) is still escalated, once.
test("an order that came due while the server was down is escalated on the next sweep, once", async () => {
  const pool = await getPool();
  const missed = await placeOrder();
  await age(missed, 40);
  captured = [];
  await Promise.all([escalateDue(pool), escalateDue(pool)]); // two servers sweeping at once
  assert.deepEqual(captured.filter((c) => c.channel === "escalation").map((c) => c.payload.ref), [missed]);
  assert.ok((await pool.query("SELECT escalated_at FROM qr_orders WHERE public_ref = $1", [missed])).rows[0].escalated_at);
});

// An update must not ring for orders left NEW before it: the old server already called the manager for them.
test("migration 022: orders already overdue at the update do not alert in a burst; a later one still does", async () => {
  const pool = await getPool();
  const [old, recent] = [await placeOrder(), await placeOrder()];
  await age(old, 24 * 60); await age(recent, 1);
  await pool.query("ALTER TABLE qr_orders DROP COLUMN escalated_at"); // as before the update
  await pool.query(readFileSync(join(__dirname, "../../db/migrations/022_qr_escalated_at.sql"), "utf8"));
  captured = [];
  await escalateDue(pool);
  assert.equal(captured.length, 0);
  await age(recent, 5.2);
  await escalateDue(pool);
  assert.deepEqual(captured.map((c) => c.payload.ref), [recent]);
});

test("hub: the manager hears status changes (to quiet the alarm) but never a fresh order", () => {
  const hub = new RealtimeHub();
  const fake = () => ({ frames: [] as any[], readyState: 1, send(f: string) { this.frames.push(JSON.parse(f)); }, on() {}, close() {}, ping() {} });
  const mgr = fake(), admin = fake(), till = fake();
  hub.add(mgr as any, "u_m", "manager"); hub.add(admin as any, "u_a", "admin"); hub.add(till as any, "u_t", "billing");
  assert.deepEqual(mgr.frames[0].alarms, ["escalation"]); // the greeting says what may ring
  hub.publish("live_orders", { type: "qr_order.created", ref: "r1" });
  hub.publish("live_orders", { type: "qr_order.status", ref: "r1", status: "ACCEPTED" });
  const app = (s: { frames: any[] }) => s.frames.filter((f) => f.type !== "connected").map((f) => [f.channel, f.type]);
  assert.deepEqual(app(till), [["live_orders", "qr_order.created"], ["live_orders", "qr_order.status"]]);
  assert.deepEqual(app(mgr), [["escalation", "qr_order.status"]]);
  assert.deepEqual(app(admin), []);
});
