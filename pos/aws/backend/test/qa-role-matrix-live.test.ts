import "./_env";
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, seedUser } from "./_helpers";
import { writeCredential } from "../src/lib/repo";
import { generatePasswordHash } from "../src/lib/werkzeugHash";
import { setBroadcastSink } from "../src/lib/broadcastClient";
import { buildServer } from "../src/server";
import type { FastifyInstance } from "fastify";

/**
 * QA-03 role matrix, over the wire.
 *
 * Every privileged route the server exposes, called by every role, through
 * the real Fastify server and real sign-ins. The expected matrix is written
 * out here from the specification (README-POS.md "Roles", web lib/nav.ts),
 * NOT imported from lib/config, so a change to a role list in the source
 * that silently widens access fails this test instead of moving with it.
 *
 * "Allowed" means the role got past authorization: anything except 401/403
 * (most calls here carry an empty body, so 404/409/422 are expected answers).
 * "Denied" means exactly 403. Anonymous and bad tokens must get 401.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-only-secret-at-least-32-characters-long";

const ROLES = ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing"] as const;
type Role = (typeof ROLES)[number];

const ADMIN: Role[] = ["admin"];
const MANAGE: Role[] = ["admin", "manager"];
const OPS: Role[] = ["admin", "manager", "billing"]; // the restaurant tills
const TILLS_AND_CAFE: Role[] = ["admin", "manager", "billing", "cafe_billing"];
const KITCHEN: Role[] = ["admin", "manager", "kitchen"];
const AUDIT: Role[] = ["admin", "owner"];
const DASHBOARD: Role[] = ["admin", "manager", "owner", "billing"];
const REPORTS: Role[] = ["admin", "manager", "owner"];
const MENU_READERS: Role[] = ["admin", "manager", "billing", "cafe_billing", "kitchen"];

// [module, action, body, roles allowed]
const MATRIX: Array<[string, string, unknown, Role[]]> = [
  ["billing", "createBill", { type: "FOOD", items: [] }, OPS],
  ["billing", "createBill", { type: "ALCOHOL", items: [] }, OPS],
  ["billing", "createBill", { type: "CAFE", items: [] }, TILLS_AND_CAFE],
  ["billing", "findBillByClientRef", {}, TILLS_AND_CAFE],
  ["billing", "openTable", {}, OPS],
  ["billing", "settleTable", {}, OPS],
  ["billing", "releaseTable", {}, OPS],
  ["billing", "voidBill", {}, MANAGE],

  ["catalogAdmin", "upsertCategory", {}, MANAGE],
  ["catalogAdmin", "deleteCategory", {}, MANAGE],
  ["catalogAdmin", "upsertCatalogItem", {}, MANAGE],
  ["catalogAdmin", "deleteCatalogItem", {}, MANAGE],
  ["catalogAdmin", "uploadItemImage", {}, MANAGE],

  ["dashboard", "getRollingStats", {}, DASHBOARD],
  ["dashboard", "rebuildStats", {}, ADMIN],

  ["kitchen", "acceptOrderToKitchen", {}, OPS],
  ["kitchen", "setKitchenTicketStatus", {}, KITCHEN],

  ["qrOrdersAdmin", "setQrOrderStatus", {}, OPS],
  ["qrOrdersAdmin", "pushQrOrderToBill", {}, OPS],

  ["queries", "listCategories", {}, MENU_READERS],
  // Prices are money: the kitchen no longer reads the priced catalog
  // (Security, main 0e008c2). Category names stay readable to it.
  ["queries", "listCatalogItems", {}, ["admin", "manager", "billing", "cafe_billing"]],
  ["queries", "listTables", {}, OPS],
  ["queries", "getTableSession", {}, OPS],
  ["queries", "saveTableSession", {}, OPS],
  // The cafe till sees its own CAFE series only (data scope inside the action).
  ["queries", "listBills", { kind: "CAFE" }, TILLS_AND_CAFE],
  ["queries", "listBills", { kind: "FOOD" }, OPS],
  ["queries", "listBills", { kind: "ALCOHOL" }, OPS],
  ["queries", "dayTotals", { kind: "CAFE" }, TILLS_AND_CAFE],
  ["queries", "dayTotals", { kind: "FOOD" }, OPS],
  ["queries", "dayTotals", { kind: "ALCOHOL" }, OPS],
  ["queries", "getBill", {}, [...TILLS_AND_CAFE, "owner"]],
  ["queries", "listOrders", {}, [...OPS, "owner"]],
  ["queries", "auditLog", {}, AUDIT],
  ["queries", "dashboard", {}, DASHBOARD],
  ["queries", "listWebsiteOrders", {}, OPS],
  ["queries", "getWebsiteOrder", {}, OPS],
  ["queries", "listKitchenTickets", {}, KITCHEN],
  ["queries", "qrAdminTables", {}, OPS],
  ["queries", "qrAdminOrders", {}, OPS],
  ["queries", "qrPulse", {}, OPS],

  ["staffAdmin", "listStaff", {}, ["admin", "owner"]],
  ["staffAdmin", "createStaff", {}, ADMIN],
  ["staffAdmin", "updateStaff", {}, ADMIN],
  ["staffAdmin", "deactivateStaff", {}, ADMIN],

  ["reports", "gstReport", {}, REPORTS],
  ["reports", "dayEnd", {}, REPORTS],

  ["tablesAdmin", "createTable", {}, MANAGE],
  ["tablesAdmin", "updateTable", {}, MANAGE],
  ["tablesAdmin", "regenerateQrToken", {}, MANAGE],
  ["tablesAdmin", "deleteTable", {}, MANAGE],

  ["websiteOrdersAdmin", "setWebsiteOrderStatus", {}, OPS],
  ["websiteOrdersAdmin", "addItemsToWebsiteOrder", {}, OPS],
  ["websiteOrdersAdmin", "settleWebsiteOrder", {}, OPS],
];

let app: FastifyInstance;
let base: string;
const tokens = {} as Record<Role, string>;

before(async () => {
  await getPool();
  await resetDb();
  const built = buildServer({ logger: false, websiteOrders: true });
  app = built.app;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  const pool = await getPool();
  for (const role of ROLES) {
    const username = `qa_${role}`;
    const uid = await seedUser(pool, role, username);
    await writeCredential(uid, generatePasswordHash("Matrix#2026", "pbkdf2:sha256"), username);
    const res = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: "Matrix#2026" }),
    });
    const body = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(body));
    tokens[role] = body.token;
  }
});

after(async () => {
  await app?.close();
  setBroadcastSink(null);
});

function call(token: string | null, module: string, action: string, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}/api/callable/${module}/${action}`, { method: "POST", headers, body: JSON.stringify(body) });
}

test("QA-R1 every callable action x every role: allowed roles pass authorization, every other role gets 403", async () => {
  const wrong: string[] = [];
  for (const [module, action, body, allowed] of MATRIX) {
    for (const role of ROLES) {
      const res = await call(tokens[role], module, action, body);
      await res.arrayBuffer();
      const passed = res.status !== 401 && res.status !== 403;
      const expectAllowed = allowed.includes(role);
      if (expectAllowed ? !passed : res.status !== 403) {
        wrong.push(`${role} -> ${module}.${action}: expected ${expectAllowed ? "allowed" : "403"}, got ${res.status}`);
      }
    }
  }
  assert.deepEqual(wrong, [], "role matrix violations:\n" + wrong.join("\n"));
});

test("QA-R2 every callable action refuses an anonymous caller, a forged token and a malformed header with 401", async () => {
  const forged = tokens.admin.slice(0, -4) + (tokens.admin.endsWith("AAAA") ? "BBBB" : "AAAA");
  const wrong: string[] = [];
  for (const [module, action, body] of MATRIX) {
    for (const [label, token] of [["anonymous", null], ["forged signature", forged], ["not a JWT", "abc.def"]] as const) {
      const res = await call(token, module, action, body);
      await res.arrayBuffer();
      if (res.status !== 401) wrong.push(`${label} -> ${module}.${action}: got ${res.status}`);
    }
  }
  assert.deepEqual(wrong, [], wrong.join("\n"));
});

test("QA-R3 the CSV export is for admin and manager only; the owner, tills and kitchen get 403", async () => {
  for (const role of ROLES) {
    const res = await fetch(`${base}/api/reports/export?type=all`, { headers: { authorization: `Bearer ${tokens[role]}` } });
    await res.arrayBuffer();
    assert.equal(res.status, MANAGE.includes(role) ? 200 : 403, `${role} -> export`);
  }
  const anon = await fetch(`${base}/api/reports/export?type=all`);
  await anon.arrayBuffer();
  assert.equal(anon.status, 401);
});

test("QA-R4 the owner is strictly read-only: no write action anywhere answers anything but 403", async () => {
  const reads = ["dashboard.getRollingStats", "staffAdmin.listStaff", "reports.gstReport", "reports.dayEnd"];
  const writes = MATRIX.filter(([module, action]) =>
    module !== "queries" || action === "saveTableSession",
  ).filter(([module, action]) => !reads.includes(`${module}.${action}`));
  for (const [module, action, body] of writes) {
    const res = await call(tokens.owner, module, action, body);
    await res.arrayBuffer();
    assert.equal(res.status, 403, `owner -> ${module}.${action}`);
  }
  const pool = await getPool();
  const audit = await pool.query("SELECT count(*)::int n FROM audit_log WHERE actor_role='owner'");
  assert.equal(audit.rows[0].n, 0, "nothing was done in the owner's name");
});

test("QA-R5 a deactivated member of staff is refused on every action with the token they still hold", async () => {
  const pool = await getPool();
  await pool.query("UPDATE users SET status='inactive' WHERE username_lower='qa_manager'");
  try {
    for (const [module, action, body] of MATRIX) {
      const res = await call(tokens.manager, module, action, body);
      await res.arrayBuffer();
      assert.ok(res.status === 401 || res.status === 403, `deactivated manager -> ${module}.${action}: ${res.status}`);
    }
  } finally {
    await pool.query("UPDATE users SET status='active' WHERE username_lower='qa_manager'");
  }
});
