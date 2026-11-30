// Single-user latency of history-dependent read paths. node bench-reads.mjs <label>
import { writeFileSync } from "fs";
const BASE = process.env.BASE_URL || "http://127.0.0.1:8081";
const label = process.argv[2];
const login = async (u, p) => (await (await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: p }) })).json()).token;
const admin = await login("admin", "admin123"), cashier = await login("cashier", "cashier123"), cook = await login("cook", "cook1234");
const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const day = (n) => new Date(Date.now() + 5.5 * 3600e3 - n * 86400e3).toISOString().slice(0, 10);
async function time(fn, runs = 5) {
  const ms = []; let status;
  for (let i = 0; i < runs; i++) { const t = performance.now(); const r = await fn(); status = r.status; await r.text(); ms.push(performance.now() - t); }
  ms.sort((a, b) => a - b);
  return { median: Math.round(ms[Math.floor(runs / 2)]), max: Math.round(ms[runs - 1]), status };
}
const call = (tok, mod, act, body) => fetch(`${BASE}/api/callable/${mod}/${act}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + tok }, body: JSON.stringify(body) });
const get = (tok, path) => fetch(BASE + path, { headers: { authorization: "Bearer " + tok } });
const cases = {
  "dashboard.rebuild (30-day aggregation, runs after bills)": () => call(admin, "dashboard", "rebuildStats", {}),
  "dashboard.read (cached snapshot)": () => call(admin, "dashboard", "getRollingStats", {}),
  "history page 1 (all types, with total count)": () => call(admin, "queries", "listOrders", { type: "all", limit: 25, offset: 0 }),
  "history page 400 (offset 10,000)": () => call(admin, "queries", "listOrders", { type: "all", limit: 25, offset: 10000 }),
  "history FOOD page 1": () => call(admin, "queries", "listOrders", { type: "FOOD", limit: 25, offset: 0 }),
  "history one day": () => call(admin, "queries", "listOrders", { type: "all", date: day(3), limit: 25 }),
  "history search name 'ravi kumar'": () => call(admin, "queries", "listOrders", { type: "all", search: "ravi kumar", limit: 25 }),
  "history search bill no 'food-0012'": () => call(admin, "queries", "listOrders", { type: "all", search: "food-0012", limit: 25 }),
  "history search phone '98765'": () => call(admin, "queries", "listOrders", { type: "all", search: "98765", limit: 25 }),
  "till: today's FOOD bills (listBills date)": () => call(cashier, "queries", "listBills", { kind: "FOOD", date: today, limit: 2000 }),
  "export CSV 1 day": () => get(admin, `/api/reports/export?type=all&from=${day(1)}&to=${day(1)}`),
  "export CSV 3 days (~15k rows)": () => get(admin, `/api/reports/export?type=all&from=${day(3)}&to=${day(1)}`),
  "audit log page 1 (with total count)": () => call(admin, "queries", "auditLog", { limit: 100 }),
  "QR board (today)": () => call(cashier, "queries", "qrAdminOrders", { scope: "active" }),
  "kitchen open tickets": () => call(cook, "queries", "listKitchenTickets", { scope: "open" }),
};
const out = {};
for (const [name, fn] of Object.entries(cases)) { out[name] = await time(fn); console.log(`${String(out[name].median).padStart(6)} ms median, ${String(out[name].max).padStart(6)} max  [${out[name].status}]  ${name}`); }
writeFileSync(`bench-${label}.json`, JSON.stringify(out, null, 2));
