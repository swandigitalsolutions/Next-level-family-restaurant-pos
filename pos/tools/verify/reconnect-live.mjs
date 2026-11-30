/**
 * Kitchen and reception screens recover after a lost connection: a real
 * browser, a real server and a local PostgreSQL. Network outage with 8
 * simultaneous orders, server restart, repeated reconnects, the normal flow
 * afterwards and (optionally) PostgreSQL itself going down.
 *
 * Starts its own server on the port in POS_BASE_URL, so nothing else may be
 * listening there. Needs a built server (pos/aws/backend: npm run build) and a
 * built web app (pos/web: npm run build). Creates QR orders on the database in
 * POS_APP_DATABASE_URL and cancels them at the end. Local databases only.
 *
 *   POS_APP_DATABASE_URL    pos_app connection the server uses
 *   POS_ADMIN_DATABASE_URL  superuser connection to the SAME database (clears
 *                           sign-in throttles, counts tickets)
 *   POS_BROWSER_CHANNEL     optional, e.g. msedge; default: Playwright's Chromium
 *   POS_PG_CTL, POS_PG_DATA optional: pg_ctl and the data folder, to run the
 *   POS_PG_LOG              "PostgreSQL down" section (it stops and restarts
 *                           that cluster); skipped when not set
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { call, raw, BASE } from "./api.mjs";
import { REPO, BACKEND, dbUrl, passwordFor, requireBackend } from "./config.mjs";

const { chromium } = createRequire(join(REPO, "pos/web/package.json"))("playwright");
const { Client } = requireBackend("pg");
const APP_DB = dbUrl("POS_APP_DATABASE_URL");
const ADMIN_DB = dbUrl("POS_ADMIN_DATABASE_URL");
const PORT = new URL(BASE).port || "80";
const jwt = randomBytes(48).toString("base64");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
};

try {
  await fetch(`${BASE}/api/health`);
  console.error(`Something is already listening on ${BASE}. Stop it first: this test starts and restarts its own server.`);
  process.exit(2);
} catch { /* free, as required */ }

let server;
async function startServer() {
  server = spawn(process.execPath, ["dist/server/index.js"], {
    cwd: BACKEND,
    stdio: "ignore",
    env: {
      ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", PORT, DB_POOL_MAX: "20",
      DATABASE_URL: APP_DB, JWT_SECRET: jwt, STATIC_DIR: "../../web/dist",
      ...(process.env.POS_ASSETS_DIR ? { ASSETS_DIR: process.env.POS_ASSETS_DIR } : {}),
    },
  });
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error("server did not start within 30 s");
}
async function stopServer() {
  const dead = new Promise((r) => server.once("exit", r));
  server.kill();
  await dead;
}

let db;
async function connectDb() {
  db = new Client(ADMIN_DB);
  db.on("error", () => {});
  await db.connect();
}
const PG_BIN = process.env.POS_PG_CTL;
const PG_DATA = process.env.POS_PG_DATA;
const PG_PORT = new URL(ADMIN_DB.replace(/^postgres(ql)?:/, "http:")).port || "5432";
function stopPg() {
  spawnSync(PG_BIN, ["-D", PG_DATA, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
}
async function startPg() {
  const log = process.env.POS_PG_LOG ? ["-l", process.env.POS_PG_LOG] : [];
  spawnSync(PG_BIN, ["-D", PG_DATA, "-W", "-o", `-p ${PG_PORT} -c listen_addresses=127.0.0.1`, ...log, "start"], { stdio: "ignore" });
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error("database did not come back");
}
await connectDb();
await db.query("DELETE FROM auth_throttle");
await startServer();

const created = [];
let tables = (await call("manager", "queries", "qrAdminTables")).body;
tables = (Array.isArray(tables) ? tables : tables.tables).filter((t) => t.qr_token);
const menu = await raw(`/api/qr/menu/${tables[0].qr_token}`);
const firstCat = menu.body.data.categories.find((c) => (c.items || []).length);
const dish = firstCat.items[0];
let tableCursor = 0;

async function placeOrder() {
  const t = tables[tableCursor++ % tables.length];
  const r = await raw("/api/qr/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: t.qr_token, customer_name: "Reconnect Test", items: [{ id: dish.id, kind: dish.kind || "food", qty: 1 }] }),
  });
  if (r.status >= 300) throw new Error(`order ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  const o = { ref: r.body.data.public_ref, no: r.body.data.order_no };
  created.push(o);
  return o;
}
const placeMany = (n) => Promise.all(Array.from({ length: n }, placeOrder));
const accept = (o) => call("cashier", "kitchen", "acceptOrderToKitchen", { source: "qr", id: o.ref });
const ticketCount = async (o) => Number((await db.query("SELECT count(*) n FROM kitchen_tickets WHERE source_id=$1", [o.ref])).rows[0].n);

const browser = await chromium.launch({ headless: true, ...(process.env.POS_BROWSER_CHANNEL ? { channel: process.env.POS_BROWSER_CHANNEL } : {}) });
async function signedIn(user, password, path) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${BASE}/login`);
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: /sign in|log in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"));
  await page.goto(`${BASE}${path}`);
  return { context, page };
}
const shows = (page, text, timeout = 30000) =>
  page.getByText(text, { exact: true }).first().waitFor({ timeout }).then(() => true, () => false);
const cardCount = (page, text) => page.getByText(text, { exact: true }).count();
const alarmBar = (page) => page.locator(".sm-alarm-bar");

const reception = await signedIn("cashier", passwordFor("cashier"), "/qr-orders");
const kitchen = await signedIn("cook", passwordFor("cook"), "/kitchen");
await reception.page.getByRole("heading", { name: "QR orders" }).waitFor();
await kitchen.page.locator(".kds").waitFor();
await kitchen.page.evaluate(() => {
  window.__flashes = 0;
  const el = document.querySelector(".kds");
  let was = el.classList.contains("is-flashing");
  new MutationObserver(() => {
    const now = el.classList.contains("is-flashing");
    if (now && !was) window.__flashes += 1;
    was = now;
  }).observe(el, { attributes: true, attributeFilter: ["class"] });
});
const flashes = () => kitchen.page.evaluate(() => window.__flashes);
const offline = async (v) => {
  await reception.context.setOffline(v);
  await kitchen.context.setOffline(v);
};
await sleep(1500);

try {
  console.log("--- 1. network outage, 8 simultaneous orders");
  await offline(true);
  await sleep(1500);
  const burst = await placeMany(8);
  const acceptedRes = await accept(burst[0]);
  check("order accepted while the kitchen is offline", acceptedRes.status === 200, `HTTP ${acceptedRes.status}`);
  await sleep(500);
  const beforeReturn = await cardCount(reception.page, burst[7].no);
  check("reception does not show it while offline", beforeReturn === 0);
  await offline(false);
  let all = true;
  for (const o of burst) all = (await shows(reception.page, o.no)) && all;
  check("reception shows all 8 with no refresh", all);
  check("reception alarm is ringing", await alarmBar(reception.page).waitFor({ timeout: 5000 }).then(() => true, () => false));
  check("kitchen shows the accepted ticket with no refresh", await shows(kitchen.page, burst[0].no));
  await sleep(500);
  check("kitchen alerted exactly once", (await flashes()) === 1, `alerts ${await flashes()}`);
  check("one database ticket for the order", (await ticketCount(burst[0])) === 1);

  console.log("--- 2. repeated reconnects stay quiet");
  await alarmBar(reception.page).click();
  for (let i = 0; i < 3; i++) {
    await offline(true);
    await sleep(700);
    await offline(false);
    await sleep(2500);
  }
  await sleep(3000);
  check("reception alarm does not return", (await alarmBar(reception.page).count()) === 0);
  check("kitchen does not alert again", (await flashes()) === 1, `alerts ${await flashes()}`);
  check("each order still appears once", (await cardCount(reception.page, burst[3].no)) === 1);
  check("the ticket still appears once", (await cardCount(kitchen.page, burst[0].no)) === 1);

  console.log("--- 3. application restart");
  await stopServer();
  await sleep(1500);
  await startServer();
  const afterRestart = await placeMany(2);
  const r3 = await accept(afterRestart[0]);
  check("server accepts orders after restart", r3.status === 200, `HTTP ${r3.status}`);
  check("reception shows orders after restart", (await shows(reception.page, afterRestart[0].no)) && (await shows(reception.page, afterRestart[1].no)));
  check("reception alarm rings after restart", await alarmBar(reception.page).waitFor({ timeout: 30000 }).then(() => true, () => false));
  check("kitchen shows ticket after restart", await shows(kitchen.page, afterRestart[0].no));
  await sleep(1000);
  check("kitchen alerted once for it", (await flashes()) === 2, `alerts ${await flashes()}`);
  check("still signed in after restart", !reception.page.url().includes("/login") && !kitchen.page.url().includes("/login"));
  await alarmBar(reception.page).click();

  console.log("--- 4. unstable connection");
  const flappy = [];
  for (let i = 0; i < 5; i++) {
    await offline(true);
    if (i === 2) {
      flappy.push(...(await placeMany(1)));
      await accept(flappy[0]);
    }
    await sleep(250);
    await offline(false);
    await sleep(250);
  }
  check("order placed mid-flapping appears", await shows(reception.page, flappy[0].no));
  check("its ticket reaches the kitchen", await shows(kitchen.page, flappy[0].no));
  await sleep(4000);
  check("kitchen alerted once for it", (await flashes()) === 3, `alerts ${await flashes()}`);
  check("no duplicate cards", (await cardCount(kitchen.page, flappy[0].no)) === 1);
  check("no duplicate database tickets", (await ticketCount(flappy[0])) === 1);

  console.log("--- 5. the workflow still works after reconnecting");
  const final = await placeMany(1);
  check("a live order still appears", await shows(reception.page, final[0].no, 8000));
  const card = reception.page.locator(".board-card").filter({ hasText: final[0].no });
  await card.getByRole("button", { name: "Accept to Kitchen" }).click();
  check("reception can accept it", await shows(kitchen.page, final[0].no, 8000));
  await sleep(500);
  check("the live alert still fires", (await flashes()) === 4, `alerts ${await flashes()}`);
  await kitchen.page.locator(".kds-ticket").filter({ hasText: final[0].no }).click();
  check("kitchen can start cooking", await kitchen.page.locator(".kds-ticket.is-preparing").filter({ hasText: final[0].no }).waitFor({ timeout: 8000 }).then(() => true, () => false));

  if (!PG_BIN || !PG_DATA) {
    console.log("--- 6. skipped: set POS_PG_CTL and POS_PG_DATA to stop and restart the local cluster");
  } else {
  console.log("--- 6. screens reconnect while PostgreSQL is down");
  await alarmBar(reception.page).click().catch(() => {});
  await offline(true);
  await sleep(500);
  await db.end().catch(() => {});
  stopPg();
  await offline(false);
  await sleep(6000); // the sockets retry against a server with no database
  await startPg();
  await connectDb();
  const t0 = Date.now();
  const during = await placeMany(1);
  const r6 = await accept(during[0]);
  check("orders work once the database is back", r6.status === 200, `HTTP ${r6.status}`);
  const recShown = await shows(reception.page, during[0].no, 120000);
  console.log(`    reception caught up after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check("reception shows the order", recShown);
  const kitShown = await shows(kitchen.page, during[0].no, 120000);
  console.log(`    kitchen caught up after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check("kitchen shows the ticket", kitShown);
  await sleep(1000);
  check("kitchen alerted once for it", (await flashes()) === 5, `alerts ${await flashes()}`);
  check("no duplicate database tickets", (await ticketCount(during[0])) === 1);
  check("still signed in", !reception.page.url().includes("/login") && !kitchen.page.url().includes("/login"));
  }
} finally {
  for (const o of created) await call("manager", "qrOrdersAdmin", "setQrOrderStatus", { ref: o.ref, status: "CANCELLED" }).catch(() => {});
  const left = await db.query("SELECT count(*) n FROM kitchen_tickets WHERE source_id = ANY($1) AND status IN ('QUEUED','PREPARING','READY')", [created.map((o) => o.ref)]);
  console.log(`cleanup: ${created.length} test orders cancelled, open tickets left ${left.rows[0].n}`);
  await browser.close();
  await stopServer();
  await db.end();
}
const failed = results.filter((r) => !r).length;
console.log(`TOTAL ${results.length}: PASS ${results.length - failed} FAIL ${failed}`);
process.exit(failed ? 1 : 0);
