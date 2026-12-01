import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import Fastify from "fastify";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import { configProblems, trustProxySetting } from "../src/server/security";

/**
 * Security audit, 30 Nov 2026 (docs/aws-migration/SECURITY_AUDIT_REPORT.md).
 * Each test reproduces a finding and fails on the code before its fix.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";

/* ── SEC-H1: client address behind CloudFront -> ALB -> container ─────────
   What the container sees on AWS. The viewer may send its own X-Forwarded-For;
   CloudFront appends the viewer's real address, the ALB appends the CloudFront
   edge's address, and the TCP peer is the ALB's private address in the VPC. */
const ALB = "10.0.12.34";
const EDGE = "130.176.98.7"; // a CloudFront edge (shared by every viewer routed through it)
const VIEWER_A = "203.0.113.10";
const VIEWER_B = "198.51.100.20";
const viaCloudFront = (viewer: string, spoofed?: string) => [spoofed, viewer, EDGE].filter(Boolean).join(", ");

async function ipSeenWith(setting: ReturnType<typeof trustProxySetting>, remoteAddress: string, xff: string): Promise<string> {
  const app = Fastify({ trustProxy: setting as any });
  app.get("/ip", async (req) => ({ ip: req.ip }));
  const res = await app.inject({ method: "GET", url: "/ip", remoteAddress, headers: { "x-forwarded-for": xff } });
  await app.close();
  return res.json().ip;
}

test("SEC-H1 reproduction: trusting the VPC alone makes the CloudFront edge the 'client'", async () => {
  // The only setting the code accepted before the fix for a proxy on another
  // box: every viewer routed through one edge shares one address, so they
  // share one login-lockout bucket and one rate limit.
  assert.equal(await ipSeenWith(trustProxySetting("10.0.0.0/16", ""), ALB, viaCloudFront(VIEWER_A)), EDGE);
  // And the default (loopback) makes every request the ALB's own address.
  assert.equal(await ipSeenWith(trustProxySetting("", ""), ALB, viaCloudFront(VIEWER_A)), ALB);
});

test("SEC-H1: TRUST_PROXY_HOPS=2 behind a trusted ALB yields the real viewer, and the viewer cannot spoof it", async () => {
  const setting = trustProxySetting("10.0.0.0/16", "2");
  assert.equal(await ipSeenWith(setting, ALB, viaCloudFront(VIEWER_A)), VIEWER_A);
  assert.equal(await ipSeenWith(setting, ALB, viaCloudFront(VIEWER_A, "1.2.3.4")), VIEWER_A, "a forged left-most hop is ignored");
  assert.equal(await ipSeenWith(setting, ALB, viaCloudFront(VIEWER_A, "1.2.3.4, 5.6.7.8")), VIEWER_A);
  // IPv4-mapped form of the ALB address, as a dual-stack socket reports it.
  assert.equal(await ipSeenWith(setting, "::ffff:" + ALB, viaCloudFront(VIEWER_B)), VIEWER_B);
});

test("SEC-H1: the extra hops are only believed when the TCP peer itself is a trusted proxy", async () => {
  const setting = trustProxySetting("10.0.0.0/16", "2");
  // Someone reaching the container directly (not via the ALB) writes a chain
  // that looks like CloudFront's: they must stay their own address.
  assert.equal(await ipSeenWith(setting, "192.0.2.99", viaCloudFront(VIEWER_A)), "192.0.2.99");
});

test("SEC-H1: an invalid TRUST_PROXY_HOPS, or the AWS container left on the loopback default, refuses to start", () => {
  const base = { JWT_SECRET: "x".repeat(40) };
  for (const bad of ["0", "-1", "2.5", "abc", "9"]) {
    assert.ok(configProblems({ ...base, TRUST_PROXY_HOPS: bad }).some((p) => p.includes("TRUST_PROXY_HOPS")), `hops=${bad} must be refused`);
  }
  assert.deepEqual(configProblems({ ...base, TRUST_PROXY_HOPS: "2", TRUST_PROXY: "10.0.0.0/16" }), []);
  // On ECS (Fargate sets this) the default loopback trust is always wrong.
  const ecs = { ...base, ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/abc" };
  assert.ok(configProblems(ecs).some((p) => p.includes("TRUST_PROXY")));
  assert.deepEqual(configProblems({ ...ecs, TRUST_PROXY: "10.0.0.0/16", TRUST_PROXY_HOPS: "2" }), []);
  // The Pi / VPS behaviour is unchanged: no hops setting, no problem.
  assert.deepEqual(configProblems(base), []);
});

/* End to end: two different viewers arriving through the SAME CloudFront edge
   and the same ALB. One guessing passwords must not lock out the other. */
let app: Awaited<ReturnType<typeof buildServer>>["app"];
const PASSWORD = "Dinner#2026";
const saved = { tp: process.env.TRUST_PROXY, hops: process.env.TRUST_PROXY_HOPS };

before(async () => {
  await getPool();
  process.env.TRUST_PROXY = "10.0.0.0/16";
  process.env.TRUST_PROXY_HOPS = "2";
  app = buildServer({ logger: false }).app;
  await app.ready();
});

after(async () => {
  await app?.close();
  setBroadcastSink(null);
  if (saved.tp === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = saved.tp;
  if (saved.hops === undefined) delete process.env.TRUST_PROXY_HOPS; else process.env.TRUST_PROXY_HOPS = saved.hops;
});

beforeEach(resetDb);

function loginVia(viewer: string, username: string, password: string, spoofed?: string) {
  return app.inject({
    method: "POST",
    url: "/api/auth/login",
    remoteAddress: ALB,
    headers: { "content-type": "application/json", "x-forwarded-for": viaCloudFront(viewer, spoofed) },
    payload: JSON.stringify({ username, password }),
  });
}

test("SEC-H1 end to end: an attacker behind the same edge cannot lock out the staff, nor dodge their own lock", async () => {
  const pool = await getPool();
  for (const name of ["boss", "cashier"]) {
    const uid = await seedUser(pool, name === "boss" ? "admin" : "billing", name);
    await writeCredential(uid, generatePasswordHash(PASSWORD, "pbkdf2:sha256:1000"), name);
  }
  // 30 failures spread over usernames from one viewer: the address ceiling.
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) {
    statuses.push((await loginVia(VIEWER_A, `nobody${i % 10}`, "wrong", `10.9.9.${i}`)).statusCode);
  }
  assert.equal(statuses[30], 429, "the attacker's own address is locked, whatever it writes in X-Forwarded-For");
  // The restaurant's staff, a different viewer through the same edge and ALB.
  assert.equal((await loginVia(VIEWER_B, "boss", PASSWORD)).statusCode, 200);
  assert.equal((await loginVia(VIEWER_B, "cashier", PASSWORD)).statusCode, 200);
});
