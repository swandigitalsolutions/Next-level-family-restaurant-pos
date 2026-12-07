import "./_env";
import assert from "node:assert/strict";
import { test, before, after, describe } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import WebSocket from "ws";
import { Client } from "pg";
import { getPool } from "../src/lib/db";
import { resetDb, seedCategory, seedItem, seedTable, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { broadcast, setBroadcastSink, type BroadcastChannel } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import {
  PgFanout, encodeNotifications, fanoutModeFromEnv, fanoutChannelFromEnv, MAX_NOTIFY_BYTES, DEFAULT_FANOUT_CHANNEL,
} from "../src/server/pgFanout";

/**
 * Cross-task realtime fan-out (REALTIME_FANOUT=pg).
 *
 * On AWS two server tasks sit behind the load balancer. A kitchen screen holds
 * its WebSocket on ONE of them; the cashier who accepts the order may be on the
 * other. These tests prove the alarm crosses between processes exactly once,
 * keeps the role -> channel separation, survives a dropped LISTEN connection,
 * carries payloads above the 8000-byte NOTIFY limit, and is OFF unless asked.
 */

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms = 15_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await wait(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/* ── pure parts ─────────────────────────────────────────────────────────── */

describe("configuration", () => {
  test("fan-out is off unless REALTIME_FANOUT=pg", () => {
    assert.equal(fanoutModeFromEnv({}), null);
    assert.equal(fanoutModeFromEnv({ REALTIME_FANOUT: "" }), null);
    assert.equal(fanoutModeFromEnv({ REALTIME_FANOUT: "off" }), null);
    assert.equal(fanoutModeFromEnv({ REALTIME_FANOUT: "pg" }), "pg");
    assert.equal(fanoutModeFromEnv({ REALTIME_FANOUT: " PG " }), "pg");
    assert.throws(() => fanoutModeFromEnv({ REALTIME_FANOUT: "redis" }), /REALTIME_FANOUT/);
  });

  test("the channel must be a plain identifier (LISTEN cannot take a parameter)", () => {
    assert.equal(fanoutChannelFromEnv({}), DEFAULT_FANOUT_CHANNEL);
    assert.equal(fanoutChannelFromEnv({ REALTIME_PG_CHANNEL: "pos_rt_staging" }), "pos_rt_staging");
    assert.throws(() => fanoutChannelFromEnv({ REALTIME_PG_CHANNEL: "x; DROP TABLE bills" }), /REALTIME_PG_CHANNEL/);
  });

  test("a small message is one notification; a large one is chunked under the 8000-byte limit", () => {
    assert.equal(encodeNotifications("a", "kitchen", { type: "ticket.created" }).length, 1);
    const big = { type: "ticket.created", ticket: { items: Array.from({ length: 400 }, (_, i) => ({ name: `पनीर टिक्का ${i}`, qty: i })) } };
    const notes = encodeNotifications("a", "kitchen", big);
    assert.ok(notes.length > 1, "chunked");
    for (const n of notes) assert.ok(Buffer.byteLength(n, "utf8") < 8000, `chunk of ${Buffer.byteLength(n)} bytes`);
    assert.ok(MAX_NOTIFY_BYTES < 8000);
  });
});

/* ── two fan-outs against one database, in process ──────────────────────── */

describe("PgFanout between two instances", () => {
  type Got = { channel: BroadcastChannel; payload: any };
  const gotA: Got[] = [];
  const gotB: Got[] = [];
  let a: PgFanout;
  let b: PgFanout;
  const channel = "pos_rt_test_" + process.pid;

  before(async () => {
    a = new PgFanout({ getPool, channel, deliver: (c, p) => gotA.push({ channel: c, payload: p }), reconnectMinMs: 50, keepaliveMs: 500 });
    b = new PgFanout({ getPool, channel, deliver: (c, p) => gotB.push({ channel: c, payload: p }), reconnectMinMs: 50, keepaliveMs: 500 });
    a.start();
    b.start();
    await Promise.all([a.ready(), b.ready()]);
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
  });

  test("a message published on A arrives on B once, and A does not echo it to itself", async () => {
    gotA.length = 0;
    gotB.length = 0;
    await a.publish("kitchen", { type: "ticket.created", ticket: { id: "t1" } });
    await until(() => gotB.length >= 1, 5_000, "B to receive");
    await wait(300);
    assert.equal(gotB.length, 1);
    assert.deepEqual(gotB[0], { channel: "kitchen", payload: { type: "ticket.created", ticket: { id: "t1" } } });
    assert.equal(gotA.length, 0, "the publisher already delivered locally; its own NOTIFY is ignored");
    assert.ok(a.stats().ignoredOwn >= 1);
  });

  test("a payload over the NOTIFY limit crosses intact", async () => {
    gotB.length = 0;
    const items = Array.from({ length: 600 }, (_, i) => ({ id: `item_${i}`, name: `मसाला डोसा ${i}`, qty: (i % 5) + 1, note: "x".repeat(20) }));
    const payload = { type: "ticket.created", ticket: { id: "big", items } };
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 30_000);
    await a.publish("kitchen", payload);
    await until(() => gotB.length >= 1, 5_000, "the chunked message");
    await wait(200);
    assert.equal(gotB.length, 1);
    assert.deepEqual(gotB[0].payload, payload);
  });

  test("a notification for an unknown channel or from a stranger's format is dropped", async () => {
    gotB.length = 0;
    const pool = await getPool();
    await pool.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ v: 1, i: "x", c: "everything", p: {} })]);
    await pool.query("SELECT pg_notify($1, $2)", [channel, "not json"]);
    await wait(400);
    assert.equal(gotB.length, 0);
  });

  test("B reconnects after its LISTEN connection is killed, and keeps receiving", async () => {
    const pool = await getPool();
    const before = b.stats().reconnects;
    const killed = await pool.query(
      "SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name = 'pos-realtime-listen' AND pid <> pg_backend_pid()",
    );
    assert.ok(killed.rowCount && killed.rowCount >= 1, "terminated the listen connections");
    await until(() => b.stats().reconnects > before && b.listening && a.listening, 15_000, "reconnect");
    gotB.length = 0;
    await a.publish("live_orders", { type: "qr_order.created", ref: "R-after-reconnect" });
    await until(() => gotB.length >= 1, 5_000, "delivery after reconnect");
    assert.equal(gotB[0].payload.ref, "R-after-reconnect");
  });
});

/* ── default: off ─────────────────────────────────────────────────────────── */

describe("default server (REALTIME_FANOUT unset)", () => {
  test("buildServer creates no fan-out and a broadcast sends no NOTIFY", async () => {
    const saved = process.env.REALTIME_FANOUT;
    delete process.env.REALTIME_FANOUT;
    const { app, fanout } = buildServer({ logger: false });
    const listener = new Client({ connectionString: process.env.DATABASE_URL });
    const heard: string[] = [];
    try {
      assert.equal(fanout, null);
      await listener.connect();
      listener.on("notification", (m) => heard.push(String(m.payload)));
      await listener.query(`LISTEN ${DEFAULT_FANOUT_CHANNEL}`);
      await broadcast("kitchen", { type: "ticket.created", ticket: { id: "local-only" } });
      await wait(500);
      assert.deepEqual(heard, []);
      await app.ready();
      const health = await app.inject({ method: "GET", url: "/api/health" });
      assert.equal(health.json().realtime, undefined, "the public health check carries no realtime details");
    } finally {
      await listener.end().catch(() => undefined);
      await app.close();
      setBroadcastSink(null);
      if (saved !== undefined) process.env.REALTIME_FANOUT = saved;
    }
  });
});

/* ── two real server processes, one database ─────────────────────────────── */

describe("two server processes with REALTIME_FANOUT=pg", () => {
  const PASSWORD = "Dinner#2026";
  const procs: ChildProcess[] = [];
  let baseA = "";
  let baseB = "";

  const freePort = () =>
    new Promise<number>((res, rej) => {
      const s = createServer();
      s.once("error", rej);
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as any).port as number;
        s.close(() => res(p));
      });
    });

  async function startServer(): Promise<string> {
    const port = await freePort();
    const child = spawn(process.execPath, ["--require", "ts-node/register", join(__dirname, "../src/server/index.ts")], {
      cwd: join(__dirname, ".."),
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        REALTIME_FANOUT: "pg",
        // The suite connects as the superuser (resetDb needs it); the server refuses that otherwise.
        ALLOW_DB_SUPERUSER: "true",
        TS_NODE_TRANSPILE_ONLY: "true",
        DB_POOL_MAX: "5",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d) => (stderr += String(d)));
    procs.push(child);
    const base = `http://127.0.0.1:${port}`;
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`server exited: ${stderr}`);
      try {
        const r = await fetch(`${base}/api/health`);
        return r.status === 200;
      } catch {
        return false;
      }
    }, 120_000, `server on ${port} to listen`);
    return base;
  }

  before(async () => {
    await getPool();
    [baseA, baseB] = await Promise.all([startServer(), startServer()]);
    // Fan-out status is on the admin-only /api/realtime/stats (the public
    // health check says only ok/db). Wait until both tasks are LISTENing.
    const adminToken = await staff("admin", "fanout_ready_admin");
    for (const base of [baseA, baseB]) {
      await until(async () => {
        const r = await fetch(`${base}/api/realtime/stats`, { headers: { authorization: `Bearer ${adminToken}` } });
        const st: any = await r.json().catch(() => ({}));
        return r.status === 200 && st.fanout?.listening === true;
      }, 120_000, `fan-out on ${base} to listen`);
    }
  });

  after(async () => {
    for (const p of procs) p.kill();
  });

  async function staff(role: string, username: string): Promise<string> {
    const pool = await getPool();
    const uid = await seedUser(pool, role, username);
    await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256"), username);
    // Signed by the shared JWT_SECRET, so the token works on either task.
    const r = await fetch(`${baseA}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    const body: any = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    return body.token;
  }

  function socket(base: string, token: string): Promise<{ ws: WebSocket; frames: any[] }> {
    return new Promise((res, rej) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
      const frames: any[] = [];
      ws.on("message", (raw) => {
        const m = JSON.parse(String(raw));
        if (m.type !== "heartbeat" && m.type !== "tables.changed") frames.push(m); // tables.changed: a content-free refresh (#6)
      });
      ws.on("error", rej);
      ws.on("open", () => res({ ws, frames }));
    });
  }

  test("an order raised on A rings reception on B once, and accepting it on A rings the kitchen on B once", async () => {
    await resetDb();
    const pool = await getPool();
    const cashier = await staff("billing", "fanout_cashier");
    const cook = await staff("kitchen", "fanout_cook");
    const tableId = await seedTable(pool, "T5");
    const { rows } = await pool.query("SELECT qr_token FROM restaurant_tables WHERE id=$1", [tableId]);
    const catId = await seedCategory(pool, "food", "Mains");
    const itemId = await seedItem(pool, { kind: "food", categoryId: catId, name: "Paneer Tikka", price: 180 });

    const receptionOnB = await socket(baseB, cashier);
    const kitchenOnB = await socket(baseB, cook);
    const kitchenOnA = await socket(baseA, cook);
    try {
      await until(() => receptionOnB.frames.length >= 1 && kitchenOnB.frames.length >= 1 && kitchenOnA.frames.length >= 1, 5_000, "hello frames");
      for (const s of [receptionOnB, kitchenOnB, kitchenOnA]) s.frames.length = 0;

      // A guest orders through task A.
      const placed = await fetch(`${baseA}/api/qr/orders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: rows[0].qr_token, customer_name: "Guest", items: [{ id: itemId, kind: "food", qty: 2 }] }),
      });
      const placedBody: any = await placed.json();
      assert.equal(placed.status, 201, JSON.stringify(placedBody));
      const ref = placedBody.data.public_ref;

      await until(() => receptionOnB.frames.length >= 1, 10_000, "reception alarm on B");
      await wait(500);
      assert.equal(receptionOnB.frames.filter((f) => f.type === "qr_order.created").length, 1, JSON.stringify(receptionOnB.frames));
      assert.equal(receptionOnB.frames[0].channel, "live_orders");
      assert.equal(receptionOnB.frames[0].ref, ref);
      assert.equal(kitchenOnB.frames.length, 0, "the kitchen is not woken by an unaccepted order, on any task");
      assert.equal(kitchenOnA.frames.length, 0);

      // The cashier accepts it on task A.
      const accepted = await fetch(`${baseA}/api/callable/kitchen/acceptOrderToKitchen`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cashier}` },
        body: JSON.stringify({ source: "qr", id: ref }),
      });
      assert.equal(accepted.status, 200, await accepted.text());

      await until(() => kitchenOnB.frames.length >= 1 && kitchenOnA.frames.length >= 1, 10_000, "kitchen alarms");
      await wait(500);
      const created = (fs: any[]) => fs.filter((f) => f.type === "ticket.created");
      assert.equal(created(kitchenOnB.frames).length, 1, `kitchen on B: ${JSON.stringify(kitchenOnB.frames)}`);
      assert.equal(created(kitchenOnA.frames).length, 1, `kitchen on A (local delivery, no echo): ${JSON.stringify(kitchenOnA.frames)}`);
      assert.equal(kitchenOnB.frames[0].channel, "kitchen");
      assert.ok(!JSON.stringify(kitchenOnB.frames[0]).match(/"price"|"total"/), "the kitchen alert still carries no money");

      // T-11: reception's board on B also learns the order left NEW — quietly.
      await until(() => receptionOnB.frames.some((f) => f.type === "qr_order.status"), 10_000, "board update on B");
      const updates = receptionOnB.frames.filter((f) => f.type === "qr_order.status" && f.ref === ref);
      assert.equal(updates.length, 1, JSON.stringify(receptionOnB.frames));
      assert.equal(updates[0].status, "ACCEPTED");
      assert.equal(receptionOnB.frames.filter((f) => f.type === "qr_order.created").length, 1, "no second ring");
      assert.ok(kitchenOnB.frames.every((f) => f.channel === "kitchen"));
    } finally {
      for (const s of [receptionOnB, kitchenOnB, kitchenOnA]) s.ws.close();
    }
  });
});
