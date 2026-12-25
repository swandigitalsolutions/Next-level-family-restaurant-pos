import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";
import { VALID_ROLES, normalizeRole } from "../src/lib/config";
import { handler as exportReport } from "../src/handlers/http/exportReport";
import { setIdentityProvider } from "../src/lib/cognitoAuth";
import { localIdentityProvider } from "../src/server/localIdentity";

// Staff accounts live in Postgres on the self-hosted server (buildServer installs this).
setIdentityProvider(localIdentityProvider);

/**
 * FEAT-W role matrix (WAITER_ACCEPTANCE_TESTS.md W-SEC-01, W-SEC-02, W-UI-05).
 *
 * The waiter's 403 sweep is generated from CALLABLE_MODULES x actionNames -
 * the same map the server routes by - so a callable added later is covered
 * without editing this file. The expected waiter surface is written out here
 * from the plan, not imported, so widening it in the source fails the test.
 */
const WAITER_ACTIONS = ["listTables", "getMenu", "createOrder", "listMyOrders", "resubmitOrder", "cancelOrder", "tableOrders", "editOrder", "requestDelete", "withdrawRequest"]; // V16: tableOrders reads a table, places nothing
const WAITER_WRITES = ["createOrder", "resubmitOrder", "cancelOrder", "listMyOrders", "editOrder", "requestDelete", "withdrawRequest"]; // 25 Dec 2026: edit / delete requests
const OTHER_ROLES = ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing"];

async function call(module: string, action: string, role: string, body: unknown = {}, uid?: string) {
  const res: any = await (CALLABLE_MODULES as any)[module](fakeEvent({ role, action, body, uid }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

beforeEach(resetDb);

test("'waiter' is a valid role and normalises to itself", () => {
  assert.ok((VALID_ROLES as readonly string[]).includes("waiter"));
  assert.equal(normalizeRole(" Waiter "), "waiter");
});

test("the waiter module exposes exactly the planned actions", () => {
  const w = (CALLABLE_MODULES as any).waiter;
  assert.ok(w, "no waiter module");
  assert.deepEqual([...w.actionNames].sort(), [...WAITER_ACTIONS].sort());
});

test("W-SEC-01: a waiter gets 403, with no data, on every callable outside its own module", async () => {
  const pool = await getPool();
  const uid = await seedUser(pool, "waiter", "waiter1");
  let checked = 0;
  for (const [module, handler] of Object.entries(CALLABLE_MODULES)) {
    if (module === "waiter") continue;
    for (const action of handler.actionNames) {
      const r = await call(module, action, "waiter", {}, uid);
      assert.equal(r.status, 403, `${module}.${action} answered ${r.status} to a waiter`);
      assert.deepEqual(Object.keys(r.body), ["error"], `${module}.${action} 403 body`);
      checked++;
    }
  }
  assert.ok(checked >= 45, `only ${checked} actions swept`);
});

test("W-SEC-01: a waiter cannot export reports", async () => {
  const ev = fakeEvent({ role: "waiter" });
  ev.queryStringParameters = { kind: "FOOD" };
  const r: any = await exportReport(ev);
  assert.equal(r.statusCode, 403);
});

test("W-SEC-02: no other role can place, list, resubmit or cancel waiter orders", async () => {
  for (const role of OTHER_ROLES) {
    for (const action of WAITER_WRITES) {
      const r = await call("waiter", action, role, {});
      assert.equal(r.status, 403, `${role} -> waiter.${action} answered ${r.status}`);
    }
  }
});

test("W-SEC-02: manager and admin may read the waiter's tables and menu for support; the rest may not", async () => {
  for (const role of OTHER_ROLES) {
    for (const action of ["listTables", "getMenu"]) {
      const r = await call("waiter", action, role, {});
      if (role === "admin" || role === "manager") assert.equal(r.status, 200, `${role} -> waiter.${action}`);
      else assert.equal(r.status, 403, `${role} -> waiter.${action} answered ${r.status}`);
    }
  }
});

test("reject is for billing, manager and admin only", async () => {
  for (const role of [...OTHER_ROLES, "waiter"]) {
    const r = await call("qrOrdersAdmin", "rejectQrOrder", role, { ref: "nope", reason: "x" });
    if (["admin", "manager", "billing"].includes(role)) assert.notEqual(r.status, 403, role);
    else assert.equal(r.status, 403, `${role} -> rejectQrOrder answered ${r.status}`);
  }
});

test("W-UI-05 / #20: waiter activity is for admin and manager only (the owner has no such screen)", async () => {
  for (const role of [...OTHER_ROLES, "waiter"]) {
    const r = await call("queries", "waiterActivity", role, {});
    if (["admin", "manager"].includes(role)) assert.equal(r.status, 200, role);
    else assert.equal(r.status, 403, `${role} -> waiterActivity answered ${r.status}`);
  }
});

test("W-HP-01: an admin creates a waiter through staffAdmin; it is stored and audited", async () => {
  const pool = await getPool();
  const admin = await seedUser(pool, "admin", "boss");
  const r = await call("staffAdmin", "createStaff", "admin", { username: "waiter1", password: "Waiter#2026a", full_name: "Waiter One", role: "waiter" }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const u = (await pool.query("SELECT role, status FROM users WHERE username_lower='waiter1'")).rows[0];
  assert.deepEqual(u, { role: "waiter", status: "active" });
  const a = (await pool.query("SELECT details FROM audit_log WHERE action='staff.create'")).rows;
  assert.equal(a.length, 1);
  assert.equal(a[0].details.role, "waiter");
});
