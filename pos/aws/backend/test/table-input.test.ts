import "./_env";
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { getPool } from "../src/lib/db";
import { resetDb, fakeEvent, seedUser } from "./_helpers";
import { CALLABLE_MODULES } from "../src/server/callableModules";

/* #15 (R1-01/R1-10): a table name is short - it is printed on KOTs, tiles and
   QR cards - so it is 1-16 characters, on create and on rename.
   #25 (R1-09): seats are a whole number 1-50; 0 is refused, not saved as 4. */
let mgr: { role: string; uid: string };
beforeEach(async () => {
  await resetDb();
  mgr = { role: "manager", uid: await seedUser(await getPool(), "manager", "mgr") };
});
async function call(action: string, body: unknown) {
  const res: any = await (CALLABLE_MODULES as any).tablesAdmin(fakeEvent({ role: mgr.role, uid: mgr.uid, action, body }));
  return { status: res.statusCode as number, body: JSON.parse(res.body || "null") };
}

test("#15 create and rename: a name of 1-16 characters; longer or blank is refused with a message", async () => {
  assert.equal((await call("createTable", { table_no: "Garden Table 16c", seats: 4 })).status, 200);
  const long = await call("createTable", { table_no: "Garden Table 16ch", seats: 4 });
  assert.equal(long.status, 422);
  assert.match(long.body.error.message, /16 characters/);
  const t = (await call("createTable", { table_no: "T1", seats: 4 })).body;
  assert.equal((await call("updateTable", { id: t.id, table_no: "x".repeat(17) })).status, 422);
  assert.equal((await call("updateTable", { id: t.id, table_no: "  " })).status, 422);
  assert.equal((await (await getPool()).query("SELECT table_no FROM restaurant_tables WHERE id=$1", [t.id])).rows[0].table_no, "T1");
});

test("#25 seats: 1-50 whole; 0, 51 and 2.5 are refused, on create and on edit", async () => {
  for (const seats of [0, 51, 2.5, -1]) assert.equal((await call("createTable", { table_no: `S${seats}`, seats })).status, 422, String(seats));
  const t = (await call("createTable", { table_no: "T2", seats: 50 })).body;
  assert.equal(t.seats, 50);
  assert.equal((await call("updateTable", { id: t.id, seats: 0 })).status, 422);
});
