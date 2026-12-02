import "./_env";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CALLABLE_MODULES } from "../src/server/callableModules";

/**
 * The role-matrix tests sweep CALLABLE_MODULES x actionNames, so those lists
 * must be exactly what the server routes and dispatches. Every listed action
 * must exist (an anonymous call reaches its auth check, never "unknown
 * action"), and a name that is not listed must not.
 */
const anon = (action: string) => ({
  headers: {}, body: "{}", isBase64Encoded: false, pathParameters: { action },
  requestContext: { http: { method: "POST", sourceIp: "127.0.0.1" } }, rawPath: "/api/test",
});

test("every module lists its actions, and every listed action is dispatched", async () => {
  const modules = Object.keys(CALLABLE_MODULES);
  assert.ok(modules.length >= 9, modules.join(","));
  for (const [name, handler] of Object.entries(CALLABLE_MODULES)) {
    assert.ok(handler.actionNames.length > 0, `${name} lists no actions`);
    for (const action of handler.actionNames) {
      // Dispatched means anything but "unknown action". (A few actions check
      // their body before the caller - billing.createBill says 422 - which
      // the server's own gate makes unreachable: it answers 401 first.)
      const res: any = await handler(anon(action) as any);
      assert.notEqual(res.statusCode, 404, `${name}.${action} is listed but not dispatched`);
      assert.notEqual(res.statusCode, 200, `${name}.${action} served an anonymous call`);
    }
    const missing: any = await handler(anon("noSuchAction") as any);
    assert.equal(missing.statusCode, 404, `${name}.noSuchAction`);
  }
});

test("the action lists cannot be changed at run time", () => {
  const h = CALLABLE_MODULES.billing as any;
  assert.throws(() => { h.actionNames.push("x"); });
  assert.throws(() => { (CALLABLE_MODULES as any).extra = h; });
});
