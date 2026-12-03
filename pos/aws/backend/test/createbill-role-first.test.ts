import "./_env";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeEvent } from "./_helpers";
import { handler as billing } from "../src/handlers/callable/billing";

/**
 * Security Low (FEAT-W review): createBill checked the bill type before the
 * caller, so a role with no till - the kitchen, the owner, a waiter - got a
 * 422 describing the request instead of a 403. Who you are comes first.
 */
const call = async (role: string | undefined, body: unknown) => {
  const r: any = await billing(fakeEvent({ role, action: "createBill", body }));
  return r.statusCode as number;
};

test("a role with no till is refused before its bill is looked at", async () => {
  for (const role of ["kitchen", "owner", "waiter"]) {
    for (const body of [{}, { type: "NOPE" }, { type: "FOOD", items: [] }]) {
      assert.equal(await call(role, body), 403, `${role} ${JSON.stringify(body)}`);
    }
  }
});

test("a cafe till is still refused a FOOD or ALCOHOL bill, and an anonymous caller is 401", async () => {
  assert.equal(await call("cafe_billing", { type: "FOOD", items: [] }), 403);
  assert.equal(await call("cafe_billing", { type: "ALCOHOL", items: [] }), 403);
  assert.equal(await call(undefined, { type: "NOPE" }), 401);
});

test("a till with a bad type still gets the 422 that explains it", async () => {
  assert.equal(await call("billing", { type: "NOPE" }), 422);
  assert.equal(await call("cafe_billing", { type: "NOPE" }), 422);
});
