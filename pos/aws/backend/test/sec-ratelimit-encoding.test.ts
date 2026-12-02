import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { installRateLimits, defaultRateRules, type RateRule } from "../src/server/security";

/**
 * SEC-04-H2 (2 Dec 2026, SECURITY_AUDIT_REPORT.md): Fastify routes on the
 * percent-DECODED path, so POST /api/qr/%6frders reaches the QR order handler,
 * but the rate rules matched the raw URL and never counted it. One address
 * could place unlimited QR orders (each rings reception) and skip the sign-in
 * rate limits. Each test fails on the code before the fix.
 */

async function harness(rules: RateRule[]) {
  const app = Fastify();
  installRateLimits(app, rules);
  app.post("/api/auth/login", async () => ({ ok: true }));
  app.post("/api/qr/orders", async () => ({ ok: true }));
  app.get("/api/qr/:code/menu", async () => ({ ok: true }));
  await app.ready();
  return app;
}

const codes = async (app: Awaited<ReturnType<typeof harness>>, method: "GET" | "POST", urls: string[], payload?: object) => {
  const out: number[] = [];
  for (const url of urls) out.push((await app.inject({ method, url, payload })).statusCode);
  return out;
};

test("SEC-04-H2: a percent-encoded login path is counted by the login rate limit", async () => {
  const app = await harness([{ name: "login-ip", stage: "ip", method: "POST", path: /^\/api\/auth\/login$/, max: 2, windowMs: 60_000 }]);
  try {
    // Every variant routes to the login handler (200 while under the limit) and shares one bucket.
    const got = await codes(app, "POST", ["/api/auth/login", "/api/auth/%6cogin", "/api/auth/%6Cogin", "/api/%61uth/login"], {});
    assert.deepEqual(got, [200, 200, 429, 429]);
  } finally {
    await app.close();
  }
});

test("SEC-04-H2: a percent-encoded QR order path is counted per address and per table", async () => {
  const rules = defaultRateRules().filter((r) => r.name.startsWith("qr-order"));
  const table = rules.find((r) => r.name === "qr-order-table")!;
  const app = await harness(rules);
  try {
    const urls = Array.from({ length: table.max + 2 }, (_, i) => (i % 2 ? "/api/qr/%6frders" : "/api/qr/%6Frders"));
    const got = await codes(app, "POST", urls, { token: "TABLE-7" });
    assert.deepEqual(got.slice(0, table.max), Array(table.max).fill(200));
    assert.deepEqual(got.slice(table.max), [429, 429], "the per-table limit applies to encoded paths");
  } finally {
    await app.close();
  }
});

test("SEC-04-H2: the QR read key uses the decoded path, so encoding the table code is the same bucket", async () => {
  const app = await harness([
    { name: "qr-read-key", stage: "fine", method: "GET", path: /^\/api\/qr\//, max: 2, windowMs: 60_000, key: defaultRateRules().find((r) => r.name === "qr-read-key")!.key },
  ]);
  try {
    const got = await codes(app, "GET", ["/api/qr/T1/menu", "/api/qr/T%31/menu", "/api/qr/%541/menu"]);
    assert.deepEqual(got, [200, 200, 429]);
  } finally {
    await app.close();
  }
});

test("SEC-04-H2: a malformed escape is not a way around the limit (and does not crash the hook)", async () => {
  const app = await harness([{ name: "login-ip", stage: "ip", method: "POST", path: /^\/api\/auth\/login/, max: 1, windowMs: 60_000 }]);
  try {
    const got = await codes(app, "POST", ["/api/auth/login", "/api/auth/login%E0%A4%A"], {});
    assert.equal(got[0], 200);
    assert.notEqual(got[1], 200, "never served unthrottled");
    assert.notEqual(got[1], 500);
  } finally {
    await app.close();
  }
});
