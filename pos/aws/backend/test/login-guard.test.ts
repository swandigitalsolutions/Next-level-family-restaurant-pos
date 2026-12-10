import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser, seedCategory, seedItem } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import { LOCKED_MESSAGE } from "../src/lib/loginGuard";
import type { FastifyInstance } from "fastify";

/**
 * Sign-in protection (21 Nov 2026 audit, finding S-1; management decision 1).
 *
 * The lockout used to be one counter per IP address: six wrong passwords
 * from a till locked out every account at that address. Now: a per-person
 * lock (username + address), an account lock across all addresses, and a
 * per-address ceiling for password spraying. Tests go through the real HTTP
 * server. Each test uses its own addresses so the route's in-memory rate
 * limit (60 a minute per address) never gets involved.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";

let app: FastifyInstance;
before(async () => {
  await getPool();
  app = buildServer({ logger: false }).app;
  await app.ready();
});
after(async () => {
  await app?.close();
  setBroadcastSink(null);
});
beforeEach(resetDb);

const PASSWORD = "Dinner#2026";

async function staff(role: string, username: string, status = "active") {
  const pool = await getPool();
  const uid = await seedUser(pool, role, username);
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256"), username);
  if (status !== "active") await pool.query("UPDATE users SET status=$2 WHERE uid=$1", [uid, status]);
}

async function login(ip: string, username: string, password: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    remoteAddress: ip,
    headers: { "content-type": "application/json" },
    payload: JSON.stringify({ username, password }),
  });
  return { status: res.statusCode, body: res.json() };
}

/** Pretend `minutes` have passed for every counter. */
async function rewind(minutes: number) {
  const pool = await getPool();
  await pool.query("UPDATE auth_throttle SET locked_at = locked_at - $1", [minutes * 60_000]);
}

test("one cashier's wrong passwords do not lock the owner out of the same till (the reported bug)", async () => {
  await staff("billing", "cashier");
  await staff("owner", "owner");
  const till = "192.168.1.20";
  for (let i = 0; i < 6; i++) assert.equal((await login(till, "cashier", "wrong" + i)).status, 401);
  assert.equal((await login(till, "cashier", "wrong-again")).status, 429, "the cashier is locked");
  const owner = await login(till, "owner", PASSWORD);
  assert.equal(owner.status, 200, "the owner on the same till still signs in: " + JSON.stringify(owner.body));
});

test("the locked person can sign in from another till, and colleagues fail and succeed independently", async () => {
  await staff("billing", "cashier");
  await staff("billing", "cashier2");
  for (let i = 0; i < 6; i++) await login("192.168.1.21", "cashier", "wrong" + i);
  assert.equal((await login("192.168.1.21", "cashier", PASSWORD)).status, 429);
  assert.equal((await login("192.168.1.22", "cashier", PASSWORD)).status, 200, "a different till is not the locked person+till");
  for (let i = 0; i < 5; i++) assert.equal((await login("192.168.1.21", "cashier2", "nope" + i)).status, 401);
  assert.equal((await login("192.168.1.21", "cashier2", PASSWORD)).status, 200);
});

test("a correct password during a lock is refused exactly like a wrong one (no oracle)", async () => {
  await staff("admin", "boss");
  for (let i = 0; i < 6; i++) await login("10.1.0.1", "boss", "guess" + i);
  const right = await login("10.1.0.1", "boss", PASSWORD);
  const wrong = await login("10.1.0.1", "boss", "guess-again");
  assert.equal(right.status, 429);
  assert.deepEqual(right.body, wrong.body);
  assert.equal(right.body.error.message, LOCKED_MESSAGE);
});

test("after the lock, one guess per lock period; a success clears it", async () => {
  await staff("admin", "boss");
  for (let i = 0; i < 6; i++) await login("10.1.0.2", "boss", "guess" + i);
  assert.equal((await login("10.1.0.2", "boss", "x")).status, 429);
  await rewind(5);
  assert.equal((await login("10.1.0.2", "boss", "still-wrong")).status, 401, "one more guess after 5 minutes");
  assert.equal((await login("10.1.0.2", "boss", PASSWORD)).status, 429, "and then locked again at once");
  await rewind(5);
  assert.equal((await login("10.1.0.2", "boss", PASSWORD)).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await login("10.1.0.2", "boss", "fresh" + i)).status, 401, "the success reset the person's count");
});

test("counters expire: after 15 quiet minutes a person starts again with six tries", async () => {
  await staff("admin", "boss");
  for (let i = 0; i < 5; i++) await login("10.1.0.3", "boss", "guess" + i);
  await rewind(16);
  for (let i = 0; i < 5; i++) assert.equal((await login("10.1.0.3", "boss", "again" + i)).status, 401);
  assert.equal((await login("10.1.0.3", "boss", PASSWORD)).status, 200);
});

test("an account is protected against guessing spread over many addresses", async () => {
  await staff("owner", "owner");
  for (let i = 0; i < 20; i++) {
    assert.equal((await login(`203.0.113.${i + 1}`, "owner", "spray" + i)).status, 401, `guess ${i + 1}`);
  }
  const next = await login("203.0.113.200", "owner", PASSWORD);
  assert.equal(next.status, 429, "the 21st attempt, from a new address, even with the right password");
  await rewind(16);
  assert.equal((await login("203.0.113.201", "owner", PASSWORD)).status, 200, "the account lock ends");
});

test("the owner signing in does not wipe out someone else's guessing at the owner's account", async () => {
  await staff("owner", "owner");
  for (let i = 0; i < 19; i++) await login(`198.51.100.${i + 1}`, "owner", "spray" + i);
  assert.equal((await login("192.168.1.30", "owner", PASSWORD)).status, 200, "the real owner, on the till");
  assert.equal((await login("198.51.100.99", "owner", "spray-20")).status, 401, "attempt 20 is still allowed");
  assert.equal((await login("198.51.100.100", "owner", "spray-21")).status, 429, "and 21 is refused: the count was not reset");
});

test("password spraying from one address is stopped at 30 failures", async () => {
  const users = Array.from({ length: 11 }, (_, i) => `staff${i}`);
  for (const u of users) await staff("billing", u);
  const ip = "198.18.0.7";
  let n = 0;
  for (const u of users.slice(0, 10)) {
    for (let i = 0; i < 3; i++) {
      assert.equal((await login(ip, u, "spray" + i)).status, 401, `failure ${++n}`);
    }
  }
  assert.equal((await login(ip, users[10], PASSWORD)).status, 429, "the address is refused after 30 failures");
  assert.equal((await login("198.18.0.8", users[10], PASSWORD)).status, 200, "other addresses are unaffected");
});

test("one person can never trip the address ceiling alone", async () => {
  await staff("billing", "cashier");
  await staff("manager", "manager");
  const till = "192.168.1.40";
  // 6 failures, then one per lock period for the rest of the 15-minute window.
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 6; i++) await login(till, "cashier", `r${round}-${i}`);
    await rewind(5);
  }
  assert.equal((await login(till, "manager", PASSWORD)).status, 200);
});

test("no account enumeration: unknown usernames fail and lock exactly like real ones", async () => {
  await staff("billing", "realuser");
  const seq = async (ip: string, u: string) => {
    const out = [];
    for (let i = 0; i < 7; i++) out.push(await login(ip, u, "guess" + i));
    return out;
  };
  const real = await seq("10.2.0.1", "realuser");
  const ghost = await seq("10.2.0.2", "nobody_here");
  assert.deepEqual(real.map((r) => r.status), [401, 401, 401, 401, 401, 401, 429]);
  assert.deepEqual(ghost.map((r) => r.status), real.map((r) => r.status));
  assert.deepEqual(ghost.map((r) => r.body), real.map((r) => r.body), "identical bodies, word for word");
});

test("a deactivated account: right password says deactivated, wrong password says nothing", async () => {
  await staff("billing", "leaver", "inactive");
  const wrong = await login("10.2.0.3", "leaver", "wrong");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.message, "Invalid username or password");
  assert.equal((await login("10.2.0.3", "leaver", PASSWORD)).status, 403);
});

test("parallel guesses cannot get past the limit", async () => {
  await staff("admin", "boss");
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => login("10.3.0.1", "boss", "race" + i)));
  const counts = results.reduce((m: Record<number, number>, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
  assert.equal(counts[401], 6, "exactly six guesses were checked: " + JSON.stringify(counts));
  assert.equal(counts[429], 14);
});

test("usernames and addresses are not stored in the clear", async () => {
  await staff("billing", "cashier");
  await login("192.168.1.50", "cashier", "wrong");
  const pool = await getPool();
  const keys = (await pool.query("SELECT ip_hash FROM auth_throttle")).rows.map((r) => r.ip_hash).join(" ");
  assert.ok(!keys.includes("cashier") && !keys.includes("192.168.1.50"), keys);
  assert.match(keys, /person:[0-9a-f]{64}/);
});

// #79: the web shows Order sounds only for the feeds the hub really gives a role.
test("sign-in and /me carry the role's live feeds, from the hub's own table", async () => {
  await staff("kitchen", "cook");
  await staff("owner", "owner");
  const cook = await login("192.168.1.30", "cook", PASSWORD);
  assert.deepEqual(cook.body.user.channels, ["kitchen"]);
  assert.deepEqual((await login("192.168.1.30", "owner", PASSWORD)).body.user.channels, []);
  const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${cook.body.token}` } });
  assert.deepEqual(me.json().user.channels, ["kitchen"]);
});

// M6: a restaurant with no active bar items sees no Bar till, chip or report rows.
test("sign-in and /me say whether the bar has anything to sell", async () => {
  await staff("manager", "mgr");
  assert.equal((await login("192.168.1.31", "mgr", PASSWORD)).body.user.has_bar, false);
  const pool = await getPool();
  const beer = await seedItem(pool, { kind: "alcohol", categoryId: await seedCategory(pool, "alcohol", "Beer"), name: "Lager", price: 200 });
  const mgr = await login("192.168.1.31", "mgr", PASSWORD);
  assert.equal(mgr.body.user.has_bar, true);
  await pool.query("UPDATE catalog SET status='inactive' WHERE id=$1", [beer]);
  const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${mgr.body.token}` } });
  assert.equal(me.json().user.has_bar, false);
});
