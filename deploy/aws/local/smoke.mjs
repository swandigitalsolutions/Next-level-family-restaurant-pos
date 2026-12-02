#!/usr/bin/env node
/**
 * Evidence run against the local production-like stack (compose.aws-local.yml)
 * or any two replicas: health, sign-in, staff creation, a real bill, and a
 * WebSocket alarm crossing replicas exactly once.
 *
 *   node deploy/aws/local/smoke.mjs [baseA] [baseB]
 *     defaults http://127.0.0.1:18081 http://127.0.0.1:18082
 *   ADMIN_PASSWORD   the first admin's password; defaults to BOOTSTRAP_ADMIN_PASSWORD
 *                    from deploy/aws/local/.env.migrate (never printed)
 *
 * Needs Node 22+ (global fetch and WebSocket). Exit 0 = every step passed.
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const A = process.argv[2] || "http://127.0.0.1:18081";
const B = process.argv[3] || "http://127.0.0.1:18082";
let adminPw = process.env.ADMIN_PASSWORD;
if (!adminPw) {
  const env = readFileSync(join(here, ".env.migrate"), "utf8");
  adminPw = /^BOOTSTRAP_ADMIN_PASSWORD=(.*)$/m.exec(env)?.[1];
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
  return cond;
};

async function api(base, path, { token, body, method } = {}) {
  const res = await fetch(base + path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}
const call = (base, token, mod, action, body = {}) => api(base, `/api/callable/${mod}/${action}`, { token, body });
const login = async (base, username, password) => {
  const r = await api(base, "/api/auth/login", { body: { username, password } });
  if (r.status !== 200) throw new Error(`login ${username} on ${base}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.token;
};
function socket(base, token) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
    const frames = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type !== "heartbeat") frames.push(m);
    };
    ws.onerror = () => rej(new Error(`websocket to ${base} failed`));
    ws.onopen = () => res({ ws, frames });
  });
}
async function until(cond, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function main() {
  for (const [name, base] of [["A", A], ["B", B]]) {
    const h = await api(base, "/api/health");
    ok(h.status === 200 && h.body.ok === true && h.body.db === "up" && h.body.realtime === undefined,
      `replica ${name} /api/health (public, minimal)`, `HTTP ${h.status} db=${h.body.db}`);
  }
  const home = await fetch(A + "/");
  ok(home.status === 200 && (home.headers.get("content-type") || "").includes("text/html"), "web app served at /", `HTTP ${home.status}, CSP ${home.headers.get("content-security-policy") ? "set" : "missing"}`);
  const photo = await fetch(B + "/assets/menu/thumb/" + "x.webp");
  ok(photo.status === 404, "unknown photo is a 404, not the app shell");

  const admin = await login(A, "admin", adminPw);
  ok(true, "admin signs in on replica A (bootstrap account from its secret)");
  for (const [name, base] of [["A", A], ["B", B]]) {
    const r = await fetch(base + "/api/realtime/stats", { headers: { authorization: `Bearer ${admin}` } });
    const st = await r.json().catch(() => ({}));
    ok(r.status === 200 && st.fanout?.listening === true, `replica ${name} fan-out listening (/api/realtime/stats, admin)`,
      `HTTP ${r.status} fanout.listening=${st.fanout?.listening} instance=${st.fanout?.instanceId}`);
  }
  const anon = await fetch(A + "/api/realtime/stats");
  ok(anon.status === 401, "realtime stats refused without a session", `HTTP ${anon.status}`);

  const sfx = randomBytes(3).toString("hex");
  const pw = "Smoke#" + randomBytes(9).toString("base64url");
  for (const [u, role] of [[`cashier_${sfx}`, "billing"], [`cook_${sfx}`, "kitchen"]]) {
    const r = await call(A, admin, "staffAdmin", "createStaff", { username: u, password: pw, full_name: u, role });
    ok(r.status === 200, `admin creates ${role} account ${u}`, `HTTP ${r.status}`);
  }
  const cashierB = await login(B, `cashier_${sfx}`, pw);
  const cookB = await login(B, `cook_${sfx}`, pw);
  ok(true, "the new staff sign in on replica B (one JWT_SECRET across tasks)");

  /* a real bill */
  const items = await call(B, cashierB, "queries", "listCatalogItems", { kind: "food" });
  const list = items.body?.data ?? items.body?.items ?? items.body;
  const dish = Array.isArray(list) ? list.find((i) => i.status === "active" || i.status === undefined) : null;
  ok(Boolean(dish), "seeded menu is readable", dish ? `${Array.isArray(list) ? list.length : "?"} food items, e.g. ${dish.name} @ ${dish.price}` : JSON.stringify(items.body).slice(0, 200));
  const bill = await call(B, cashierB, "billing", "createBill", {
    type: "FOOD", client_ref: `smoke-${sfx}`, payment_method: "Cash",
    items: [{ item_id: dish.id, name: dish.name, price: dish.price, qty: 2 }],
  });
  const b = bill.body?.data ?? bill.body;
  ok(bill.status === 200 && /^FOOD-\d{6}$/.test(b?.bill_no || ""), "cashier makes a real bill on replica B", `HTTP ${bill.status} ${b?.bill_no} total=${b?.grand_total ?? b?.grandTotal ?? b?.bill?.grand_total ?? "(see bills table)"}`);
  const again = await call(A, cashierB, "billing", "createBill", {
    type: "FOOD", client_ref: `smoke-${sfx}`, payment_method: "Cash",
    items: [{ item_id: dish.id, name: dish.name, price: dish.price, qty: 2 }],
  });
  ok((again.body?.data ?? again.body)?.bill_no === b?.bill_no, "the same sale retried on replica A returns the same bill (idempotent across tasks)");

  /* the alarm, across replicas */
  const table = await call(A, admin, "tablesAdmin", "createTable", { table_no: `S${sfx}`, seats: 2 });
  const qr = (table.body?.data ?? table.body)?.qr_token;
  ok(table.status === 200 && Boolean(qr), "admin creates a QR table on replica A");
  const reception = await socket(B, cashierB);
  const kitchen = await socket(B, cookB);
  await until(() => reception.frames.length && kitchen.frames.length, 5000, "hello frames");
  reception.frames.length = 0;
  kitchen.frames.length = 0;

  const order = await api(A, "/api/qr/orders", { body: { token: qr, customer_name: "Smoke guest", items: [{ id: dish.id, kind: "food", qty: 1 }] } });
  const ref = order.body?.data?.public_ref;
  ok(order.status === 201 && Boolean(ref), "a guest places a QR order through replica A", `HTTP ${order.status} ref=${ref}`);
  await until(() => reception.frames.length >= 1, 10_000, "reception alarm");
  await sleep(700);
  const created = reception.frames.filter((f) => f.type === "qr_order.created" && f.ref === ref);
  ok(created.length === 1, "reception socket on replica B rings exactly once", JSON.stringify(reception.frames));
  ok(kitchen.frames.length === 0, "kitchen on replica B stays silent before acceptance");

  const accept = await call(A, cashierB, "kitchen", "acceptOrderToKitchen", { source: "qr", id: ref });
  ok(accept.status === 200, "cashier accepts the order on replica A", `HTTP ${accept.status}`);
  await until(() => kitchen.frames.length >= 1, 10_000, "kitchen alarm");
  await sleep(700);
  const tickets = kitchen.frames.filter((f) => f.type === "ticket.created");
  ok(tickets.length === 1, "kitchen socket on replica B rings exactly once", JSON.stringify(kitchen.frames).slice(0, 300));
  ok(!/"(price|total|grand_total|subtotal)"/.test(JSON.stringify(tickets[0] ?? {})), "the kitchen alarm carries no money");
  reception.ws.close();
  kitchen.ws.close();

  for (const [name, base] of [["A", A], ["B", B]]) {
    // /api/health is public and minimal (SEC-M5); the counters are on the admin-only stats endpoint.
    const s = await api(base, "/api/realtime/stats", { token: admin });
    const f = s.body?.fanout ?? {};
    console.log(`INFO replica ${name} fan-out counters (HTTP ${s.status}): published=${f.published} received=${f.received} ignoredOwn=${f.ignoredOwn} dropped=${f.dropped} reconnects=${f.reconnects}`);
  }
  console.log(failures ? `RESULT: FAIL (${failures})` : "RESULT: PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(`FAIL ${e.message}`);
  process.exit(1);
});
