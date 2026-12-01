import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash, checkPasswordHash, needsRehash } from "../src/lib/werkzeugHash";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";

/**
 * Security audit 30 Nov 2026, SEC-L2: password hashes carried over from the
 * Flask app (older Werkzeug: pbkdf2 with fewer iterations, or sha1) stayed
 * exactly as they were for ever. A successful sign-in now re-hashes the
 * password with the current default, so old hashes fade out as staff sign in.
 */

let app: Awaited<ReturnType<typeof buildServer>>["app"];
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
const login = (username: string, password: string) =>
  app.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json" }, payload: JSON.stringify({ username, password }) });
const storedHash = async (uid: string) =>
  (await (await getPool()).query("SELECT password_hash FROM user_credentials WHERE uid=$1", [uid])).rows[0].password_hash as string;

test("SEC-L2: which stored hashes are due for an upgrade", () => {
  assert.equal(needsRehash(generatePasswordHash("x")), false, "the current default");
  assert.equal(needsRehash("scrypt:131072:8:1$salt$abc"), false, "stronger than the default is kept");
  assert.equal(needsRehash("scrypt:16384:8:1$salt$abc"), true);
  assert.equal(needsRehash("pbkdf2:sha256:260000$salt$abc"), true, "Werkzeug 2.x pbkdf2");
  assert.equal(needsRehash("pbkdf2:sha1:1000$salt$abc"), true);
  assert.equal(needsRehash("pbkdf2:sha256$salt$abc"), true, "pbkdf2 when the default is scrypt");
  assert.equal(needsRehash("garbage"), false, "unparseable: leave it alone (it does not verify anyway)");
});

test("SEC-L2: a successful sign-in upgrades a legacy hash; the password keeps working", async () => {
  const uid = await seedUser(await getPool(), "billing", "ravi");
  await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha1:1000"), "ravi");
  assert.equal((await login("ravi", PASSWORD)).statusCode, 200);
  const after = await storedHash(uid);
  assert.match(after, /^scrypt:32768:8:1\$/);
  assert.ok(checkPasswordHash(after, PASSWORD));
  assert.equal((await login("ravi", PASSWORD)).statusCode, 200, "signs in again with the upgraded hash");
});

test("SEC-L2: a wrong password, or a deactivated account, never rewrites the hash", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "billing", "meena");
  const legacy = generatePasswordHash(PASSWORD, "pbkdf2:sha256:1000");
  await writeCredential(uid, legacy, "meena");
  assert.equal((await login("meena", "wrong-password")).statusCode, 401);
  assert.equal(await storedHash(uid), legacy);
  await pool.query("UPDATE users SET status='inactive' WHERE uid=$1", [uid]);
  assert.equal((await login("meena", PASSWORD)).statusCode, 403);
  assert.equal(await storedHash(uid), legacy);
});
