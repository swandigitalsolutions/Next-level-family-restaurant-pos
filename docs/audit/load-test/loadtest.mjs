// Load test for the POS against the ISOLATED posdb_load database.
// node loadtest.mjs <sessions> <seconds> <label> [thinkScale]
//   thinkScale 1 = realistic pacing; 0 = no think time (capacity test)
import { createRequire } from "module";
import { writeFileSync } from "fs";
const require = createRequire(process.env.BACKEND + "/package.json");
const WebSocket = require("ws");

const BASE = process.env.BASE_URL || "http://127.0.0.1:8081";
const [SESSIONS, SECONDS, LABEL, THINK = "1"] = process.argv.slice(2);
const N = Number(SESSIONS), DUR = Number(SECONDS) * 1000, THINK_SCALE = Number(THINK);
const PW = { admin: "admin123", manager: "manager123", owner: "owner123", cashier: "cashier123", cook: "cook1234", cafe: "cafe1234" };

const lat = {}; const errors = {}; const counts = {};
const rec = (op, ms, ok, info) => {
  (lat[op] ||= []).push(ms); counts[op] = (counts[op] || 0) + 1;
  if (!ok) { const k = `${op}: ${info}`.slice(0, 160); errors[k] = (errors[k] || 0) + 1; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const think = (lo, hi) => (THINK_SCALE ? sleep((lo + Math.random() * (hi - lo)) * THINK_SCALE) : Promise.resolve());
const pick = (a) => a[Math.floor(Math.random() * a.length)];
let stop = false;

async function req(op, path, { method = "GET", body, token, headers = {} } = {}) {
  const t = performance.now();
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    rec(op, performance.now() - t, res.ok, `${res.status} ${typeof json === "object" ? (json?.error?.message || json?.error || "") : ""}`);
    return { status: res.status, body: json };
  } catch (e) {
    rec(op, performance.now() - t, false, "network " + e.message);
    return { status: 0, body: null };
  }
}
const call = (op, token, mod, action, body = {}) => req(op, `/api/callable/${mod}/${action}`, { method: "POST", body, token });

const tokens = {};
async function login(u) {
  if (tokens[u]) return tokens[u];
  const r = await req("login", "/api/auth/login", { method: "POST", body: { username: u, password: PW[u] } });
  if (r.status !== 200) throw new Error("login " + u + " " + r.status);
  return (tokens[u] = r.body.token);
}
const sockets = [];
function openSocket(token) {
  const ws = new WebSocket(BASE.replace("http", "ws") + "/ws?token=" + encodeURIComponent(token));
  let msgs = 0; ws.on("message", () => { msgs++; counts["ws.message"] = (counts["ws.message"] || 0) + 1; });
  ws.on("error", (e) => { errors["ws: " + e.message] = (errors["ws: " + e.message] || 0) + 1; });
  sockets.push(ws);
}

let FOOD, BAR, CAFE, QR_TABLES;
async function setup() {
  const t = await login("manager");
  FOOD = (await call("setup", t, "queries", "listCatalogItems", { kind: "food" })).body.filter((i) => i.status === "active").map((i) => i.id);
  BAR = (await call("setup", t, "queries", "listCatalogItems", { kind: "alcohol" })).body.filter((i) => i.status === "active").map((i) => i.id);
  CAFE = (await call("setup", t, "queries", "listCatalogItems", { kind: "cafe" })).body.filter((i) => i.status === "active").map((i) => i.id);
  QR_TABLES = (await call("setup", t, "queries", "qrAdminTables")).body.map((x) => x.qr_token);
  for (const u of Object.keys(PW)) await login(u);
}
const lines = (ids, n = 1 + Math.floor(Math.random() * 4)) => Array.from({ length: n }, () => ({ item_id: pick(ids), qty: 1 + Math.floor(Math.random() * 3) }));

// ── roles ──────────────────────────────────────────────────────────────
async function counterCashier(i) {
  const t = tokens.cashier; openSocket(t);
  while (!stop) {
    const bar = Math.random() < 0.25;
    const r = await call(bar ? "bill.create.ALCOHOL" : "bill.create.FOOD", t, "billing", "createBill", {
      type: bar ? "ALCOHOL" : "FOOD", items: lines(bar ? BAR : FOOD), payment_method: pick(["Cash", "UPI", "Card"]),
      client_ref: `load-${LABEL}-${i}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    });
    if (r.status === 200) counts["orders.completed"] = (counts["orders.completed"] || 0) + 1;
    if (Math.random() < 0.3) await call("tables.list", t, "queries", "listTables");
    await think(8000, 20000);
  }
}
async function cafeCashier() {
  const t = tokens.cafe; openSocket(t);
  while (!stop) {
    const r = await call("bill.create.CAFE", t, "billing", "createBill", { type: "CAFE", items: lines(CAFE, 1 + Math.floor(Math.random() * 2)), payment_method: "Cash" });
    if (r.status === 200) counts["orders.completed"] = (counts["orders.completed"] || 0) + 1;
    await think(10000, 25000);
  }
}
let waiterSeq = 0;
async function waiter() {
  const t = tokens.cashier; openSocket(t);
  const tableId = "tbl_l" + (1 + (waiterSeq++ % 40)); // one table per waiter (max 40 waiters)
  while (!stop) {
    const o = await call("table.open", t, "billing", "openTable", { table_id: tableId, customer_name: "Load Guest" });
    const sid = o.body?.session?.id; if (!sid) { await think(5000, 8000); continue; }
    const items = [];
    for (let round = 0; round < 2 && !stop; round++) {
      items.push(...lines(Math.random() < 0.3 ? BAR : FOOD, 2));
      await call("table.save", t, "queries", "saveTableSession", { id: sid, items });
      await think(20000, 60000);
    }
    const s = await call("table.settle", t, "billing", "settleTable", { session_id: sid, discount: 0, payment_method: pick(["Cash", "UPI", "Card"]) });
    if (s.status === 200) counts["orders.completed"] = (counts["orders.completed"] || 0) + (s.body.bills?.length || 1);
    await think(5000, 15000);
  }
}
async function qrGuest() {
  while (!stop) {
    const tok = pick(QR_TABLES);
    await req("qr.menu", "/api/qr/menu/" + tok);
    await think(15000, 40000);
    const o = await req("qr.order", "/api/qr/orders", { method: "POST", body: { token: tok, customer_name: "Load QR", items: lines(FOOD).map((l) => ({ id: l.item_id, qty: l.qty })) } });
    const ref = o.body?.data?.public_ref, sess = o.body?.data?.guest_session;
    for (let k = 0; k < 3 && ref && !stop; k++) { await think(5000, 5000); await req("qr.poll", "/api/qr/orders/" + ref, { headers: { "x-guest-session": sess } }); }
    await think(20000, 60000);
  }
}
async function reception() {
  const t = tokens.cashier; openSocket(t);
  while (!stop) {
    const b = await call("qr.board", t, "queries", "qrAdminOrders", { scope: "active" });
    for (const o of (b.body?.orders || []).filter((x) => x.status === "NEW").slice(0, 10)) await call("qr.accept", t, "kitchen", "acceptOrderToKitchen", { source: "qr", id: o.public_ref });
    await think(4000, 6000);
  }
}
async function kitchenCook() {
  const t = tokens.cook; openSocket(t);
  const next = { QUEUED: "PREPARING", PREPARING: "READY", READY: "DONE" };
  while (!stop) {
    const k = await call("kitchen.list", t, "queries", "listKitchenTickets", { scope: "open" });
    for (const tk of (k.body?.tickets || []).slice(0, 8)) await call("kitchen.advance", t, "kitchen", "setKitchenTicketStatus", { id: tk.id, status: next[tk.status] });
    await think(4000, 6000);
  }
}
async function managerUser(i) {
  const t = i % 2 ? tokens.owner : tokens.manager; openSocket(t);
  const words = ["ravi", "asha", "kumar", "reddy", "priya", "food-00", "alc-0"];
  let n = 0;
  while (!stop) {
    await call("dashboard.get", t, "dashboard", "getRollingStats");
    await call("history.page", t, "queries", "listOrders", { type: "all", limit: 25, offset: Math.floor(Math.random() * 20) * 25 });
    await call("history.search", t, "queries", "listOrders", { type: "all", search: pick(words), limit: 25 });
    if (n++ % 6 === 5 && !(i % 2)) {
      const to = new Date().toISOString().slice(0, 10), from = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
      await req("report.export2days", `/api/reports/export?type=all&from=${from}&to=${to}`, { token: tokens.manager });
    }
    await think(10000, 20000);
  }
}

// ── mix: share of sessions per role ────────────────────────────────────
function plan(n) {
  const out = [];
  const add = (fn, k) => { for (let j = 0; j < k; j++) out.push(fn); };
  add(counterCashier, Math.round(n * 0.20));
  add(waiter, Math.min(40, Math.round(n * 0.30)));
  add(qrGuest, Math.round(n * 0.30));
  add(cafeCashier, Math.max(1, Math.round(n * 0.06)));
  add(reception, Math.max(1, Math.round(n * 0.04)));
  add(kitchenCook, Math.max(1, Math.round(n * 0.04)));
  while (out.length < n) out.push(managerUser);
  return out.slice(0, n);
}

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]); };
(async () => {
  await setup();
  for (const k of Object.keys(lat)) delete lat[k]; for (const k of Object.keys(counts)) delete counts[k]; for (const k of Object.keys(errors)) delete errors[k];
  const roles = plan(N);
  const mix = roles.reduce((m, f) => ({ ...m, [f.name]: (m[f.name] || 0) + 1 }), {});
  const t0 = Date.now();
  const runners = roles.map((fn, i) => sleep(Math.random() * Math.min(10000, DUR / 4)).then(() => fn(i)));
  await sleep(DUR); stop = true;
  await Promise.race([Promise.allSettled(runners), sleep(30000)]);
  for (const ws of sockets) try { ws.close(); } catch {}
  const secs = (Date.now() - t0) / 1000;
  const ops = Object.keys(lat).sort().map((op) => ({ op, n: lat[op].length, rps: +(lat[op].length / secs).toFixed(2), p50: pct(lat[op], 50), p95: pct(lat[op], 95), p99: pct(lat[op], 99), max: Math.round(Math.max(...lat[op])) }));
  const total = ops.reduce((a, o) => a + o.n, 0), errTotal = Object.values(errors).reduce((a, b) => a + b, 0);
  const result = { label: LABEL, sessions: N, seconds: Math.round(secs), thinkScale: THINK_SCALE, mix, requests: total, rps: +(total / secs).toFixed(1), errors: errTotal, errorRate: +(100 * errTotal / Math.max(1, total)).toFixed(2), ordersCompleted: counts["orders.completed"] || 0, ordersPerMin: +(60 * (counts["orders.completed"] || 0) / secs).toFixed(1), wsMessages: counts["ws.message"] || 0, wsSockets: sockets.length, ops, errorSamples: errors };
  writeFileSync(`result-${LABEL}.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ...result, ops: undefined, errorSamples: undefined }));
  console.table(ops);
  if (errTotal) console.log("errors:", errors);
  process.exit(0);
})().catch((e) => { console.error("FAILED", e); process.exit(1); });
