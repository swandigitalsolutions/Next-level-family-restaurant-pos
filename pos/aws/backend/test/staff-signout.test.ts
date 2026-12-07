/**
 * #45 (R1-38): deactivating someone or changing their role ends their live
 * feed at once, not at the next periodic sweep. The sweep is set to 10 minutes
 * here, so only the immediate re-check can close the socket in time.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import WebSocket from "ws";
import jwt from "jsonwebtoken";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser } from "./_helpers";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import type { FastifyInstance } from "fastify";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";
process.env.WS_REVALIDATE_MS = "600000";

let app: FastifyInstance;
let base: string;
before(async () => {
  await getPool();
  app = buildServer({ logger: false }).app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
after(async () => {
  await app?.close();
  setBroadcastSink(null);
});
beforeEach(resetDb);

const token = (uid: string) => jwt.sign({ uid }, process.env.JWT_SECRET!, { expiresIn: 3600 });
function openSocket(tok: string): Promise<{ closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(tok)}`);
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.once("message", () => resolve({ closed }));
    ws.on("error", reject);
  });
}
async function staffAdmin(adminUid: string, action: string, body: object) {
  const res = await fetch(`${base}/api/callable/staffAdmin/${action}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token(adminUid)}` }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, await res.text());
}
const within = (closed: Promise<number>, ms = 2000) => Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(-1), ms))]);

for (const [what, action, body] of [
  ["deactivated", "deactivateStaff", {}],
  ["moved to another role", "updateStaff", { role: "kitchen" }],
] as const) {
  test(`a cashier ${what} is cut off the live feed at once`, async () => {
    const pool = await getPool();
    const admin = await seedUser(pool, "admin", "boss");
    const cashier = await seedUser(pool, "billing", "till1");
    const { closed } = await openSocket(token(cashier));
    await staffAdmin(admin, action, { uid: cashier, ...body });
    assert.equal(await within(closed), 4401);
  });
}

test("editing only a phone number leaves the person signed in", async () => {
  const pool = await getPool();
  const admin = await seedUser(pool, "admin", "boss");
  const cashier = await seedUser(pool, "billing", "till1");
  const { closed } = await openSocket(token(cashier));
  await staffAdmin(admin, "updateStaff", { uid: cashier, phone: "9876543210" });
  assert.equal(await within(closed, 500), -1);
});
