import "./_env";
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { installRateLimits, defaultRateRules } from "../src/server/security";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { login } from "../src/server/auth";

/**
 * Security R11 (FEAT-W): a waiter may place or resubmit at most 30 orders a
 * minute (each one rings reception), counted per signed-in user, not per
 * address - every tablet sits behind the restaurant's one router. A waiter's
 * session lasts one 8-hour shift.
 */
async function harness() {
  const app = Fastify();
  installRateLimits(app, defaultRateRules().filter((r) => r.name.startsWith("waiter")));
  // What callableGate does on the real server: the verified caller, before the handler.
  const gate = async (req: any) => { req.caller = { uid: String(req.headers["x-test-uid"] ?? "") || undefined }; };
  for (const action of ["createOrder", "resubmitOrder", "listMyOrders"]) {
    app.post(`/api/callable/waiter/${action}`, { onRequest: gate }, async () => ({ ok: true }));
  }
  await app.ready();
  return app;
}
const post = (app: any, action: string, uid: string) =>
  app.inject({ method: "POST", url: `/api/callable/waiter/${action}`, headers: { "x-test-uid": uid }, payload: {} }).then((r: any) => r.statusCode as number);

test("R11: the 31st order in a minute from one waiter is refused with 429; resubmits count too", async () => {
  const app = await harness();
  try {
    const got: number[] = [];
    for (let i = 0; i < 30; i++) got.push(await post(app, i % 2 ? "resubmitOrder" : "createOrder", "u_a"));
    assert.deepEqual(got, Array(30).fill(200));
    assert.equal(await post(app, "createOrder", "u_a"), 429);
    assert.equal(await post(app, "resubmitOrder", "u_a"), 429);
  } finally { await app.close(); }
});

test("R11: each waiter has their own allowance, and reading is not counted", async () => {
  const app = await harness();
  try {
    for (let i = 0; i < 31; i++) await post(app, "createOrder", "u_a");
    assert.equal(await post(app, "createOrder", "u_b"), 200, "another waiter on the same address");
    for (let i = 0; i < 40; i++) assert.equal(await post(app, "listMyOrders", "u_a"), 200);
  } finally { await app.close(); }
});

test("R11: a waiter's session lasts 8 hours; other roles keep the 12-hour shift", async () => {
  await resetDb();
  const pool = await getPool();
  for (const [role, name] of [["waiter", "waiter1"], ["billing", "till1"]]) {
    const uid = await seedUser(pool, role, name);
    await writeCredential(uid, generatePasswordHash("Shift#2026"), name);
  }
  const w: any = await login({ username: "waiter1", password: "Shift#2026" }, {}, "127.0.0.1");
  const t: any = await login({ username: "till1", password: "Shift#2026" }, {}, "127.0.0.2");
  assert.equal(w.ok, true, JSON.stringify(w));
  assert.equal(w.expiresIn, 8 * 60 * 60);
  assert.equal(t.expiresIn, 12 * 60 * 60);
});
