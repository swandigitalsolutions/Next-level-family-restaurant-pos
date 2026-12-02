import "./_env";
import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import WebSocket from "ws";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser } from "./_helpers";
import { signSession } from "../src/server/jwt";
import { buildServer } from "../src/server";

/**
 * SEC-05-H1 (2 Dec 2026, SECURITY_AUDIT_REPORT.md): /ws completes the upgrade
 * before it checks the token, and @fastify/websocket was registered with ws's
 * default maxPayload (100 MiB). The tills never send anything on the socket, yet
 * the server would assemble frames of up to 100 MiB, also on connections that
 * are being closed as unauthenticated (ws keeps reading during the 30 s closing
 * handshake). Measured: 4 token-less connections grew the server by 232 MB; a
 * few dozen OOM a 2 GiB task. Each test fails on the code before the fix.
 */

let app: Awaited<ReturnType<typeof buildServer>>["app"];
let base = "";
before(async () => {
  await getPool();
  app = buildServer({ logger: false }).app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  base = `ws://127.0.0.1:${addr.port}/ws`;
});
after(async () => {
  await app?.close();
});
beforeEach(resetDb);

/** Opens a socket, sends `bytes` once open, resolves with the close code (or "open" if still open after `waitMs`). */
function sendAndWatch(url: string, bytes: number, waitMs = 3000): Promise<number | "open"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let done = false;
    const finish = (v: number | "open") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on("error", () => {});
      ws.terminate();
      resolve(v);
    };
    const timer = setTimeout(() => finish("open"), waitMs);
    ws.on("open", () => ws.send(Buffer.alloc(bytes, 7), { binary: true, compress: false }));
    ws.on("close", (code) => finish(code));
    ws.on("error", () => {});
  });
}

test("SEC-05-H1: a signed-in till that sends a 1 MiB frame is cut off (1009 message too big, or 1006 if the reset beats the close frame)", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "billing");
  const { token } = signSession(uid);
  const code = await sendAndWatch(`${base}?token=${encodeURIComponent(token)}`, 1024 * 1024);
  // Before the fix the frame was assembled and the socket stayed "open".
  assert.ok(code === 1009 || code === 1006, `the server never needs an inbound frame this large (got ${code})`);
});

test("SEC-05-H1: a signed-in till's socket stays open when it sends nothing (the limit does not break the feed)", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "billing");
  const { token } = signSession(uid);
  const ws = new WebSocket(`${base}?token=${encodeURIComponent(token)}`);
  const state = await new Promise<string>((resolve) => {
    ws.on("open", () => setTimeout(() => resolve(ws.readyState === WebSocket.OPEN ? "open" : "closed"), 500));
    ws.on("close", (c) => resolve(`closed ${c}`));
    ws.on("error", (e) => resolve(`error ${e.message}`));
  });
  ws.terminate();
  assert.equal(state, "open");
});

test("SEC-05-H1: the installed ws is not affected by GHSA-37g9-w4hg-h9qr (unbounded pong responses), i.e. >= 8.23.0", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { version } = require("ws/package.json") as { version: string };
  const [maj, min] = version.split(".").map(Number);
  assert.ok(maj > 8 || (maj === 8 && min >= 23), `ws ${version}`);
});
