/**
 * Migration 012: pos_app has no privilege on schema_migrations (finding from
 * migration work, project-manager decision 1 Dec 2026).
 *
 * migrate.sh and deploy/aws/ops/migrate.mjs create schema_migrations BEFORE
 * they run 002_privileges.sql, whose blanket GRANT then handed pos_app
 * SELECT/INSERT/UPDATE/DELETE on the migration ledger: the application role
 * could mark a migration applied (so it never runs) or delete the record (so a
 * one-time step re-runs). The app never reads that table.
 *
 * Runs as pos_app like app-role.test.ts; skipped with the reason when the
 * pos_app login is not available, never silently passed.
 */
import "./_env";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, before, after } from "node:test";
import { Pool } from "pg";

const adminUrl = process.env.TEST_ADMIN_DATABASE_URL || process.env.DATABASE_URL!;
const appUrl = process.env.TEST_APP_DATABASE_URL || (() => {
  const u = new URL(adminUrl);
  u.username = "pos_app";
  u.password = "dev";
  return u.toString();
})();

const admin = new Pool({ connectionString: adminUrl, max: 1, allowExitOnIdle: true });
const app = new Pool({ connectionString: appUrl, max: 1, allowExitOnIdle: true });
const MIG = join(__dirname, "../../db/migrations");
const sql = (name: string) => readFileSync(join(MIG, name), "utf8");
let skip: string | false = false;
let hadLedger = false;

before(async () => {
  try {
    const who = (await app.query("SELECT current_user AS u")).rows[0].u;
    if (who !== "pos_app") skip = `connected as ${who}, not pos_app`;
  } catch (e: any) {
    skip = `cannot log in as pos_app (${e.message}) - set TEST_APP_DATABASE_URL`;
  }
  if (skip) return;
  hadLedger = (await admin.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS x")).rows[0].x;
  // Exactly what migrate.sh / migrate.mjs do before applying any migration.
  await admin.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())");
  await admin.query("INSERT INTO schema_migrations(name) VALUES ('001_init') ON CONFLICT DO NOTHING");
});

after(async () => {
  if (!skip && !hadLedger) await admin.query("DROP TABLE IF EXISTS schema_migrations");
  await admin.end();
  await app.end();
});

/** What pos_app can do to the ledger: each statement's SQLSTATE, or "ok". */
async function appAttempts(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const tries: Record<string, string> = {
    select: "SELECT count(*) FROM schema_migrations",
    insert: "INSERT INTO schema_migrations(name) VALUES ('999_forged')",
    update: "UPDATE schema_migrations SET applied_at = now() WHERE name = '001_init'",
    delete: "DELETE FROM schema_migrations WHERE name = '999_forged'",
  };
  for (const [k, q] of Object.entries(tries)) {
    try {
      await app.query(q);
      out[k] = "ok";
    } catch (e: any) {
      out[k] = e.code;
    }
  }
  await admin.query("DELETE FROM schema_migrations WHERE name = '999_forged'");
  return out;
}
const DENIED = { select: "42501", insert: "42501", update: "42501", delete: "42501" };

test("012: on a database migrated with the old 002 (ledger present), 012 takes every privilege on it away from pos_app", async (t) => {
  if (skip) return t.skip(skip);
  // The state every existing database is in: the pre-012 002 ran its blanket GRANT with the ledger present.
  await admin.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO pos_app");
  await admin.query("REVOKE UPDATE, DELETE ON bills, audit_log, website_payments, bill_voids FROM pos_app");
  assert.deepEqual(await appAttempts(), { select: "ok", insert: "ok", update: "ok", delete: "ok" }, "reproduction: 002's blanket GRANT covers the ledger");
  await admin.query(sql("012_revoke_schema_migrations.sql"));
  assert.deepEqual(await appAttempts(), DENIED);
  const priv = (await admin.query("SELECT has_table_privilege('pos_app','schema_migrations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS any")).rows[0].any;
  assert.equal(priv, false);
});

test("012: re-running 002 (as 003's error message tells operators to) does not hand the ledger back", async (t) => {
  if (skip) return t.skip(skip);
  await admin.query(sql("012_revoke_schema_migrations.sql"));
  await admin.query(sql("002_privileges.sql"));
  assert.deepEqual(await appAttempts(), DENIED);
});

test("012: safe to run twice, and on a database with no ledger at all", async (t) => {
  if (skip) return t.skip(skip);
  await admin.query(sql("012_revoke_schema_migrations.sql"));
  await admin.query(sql("012_revoke_schema_migrations.sql"));
  await admin.query("ALTER TABLE schema_migrations RENAME TO schema_migrations_aside");
  try {
    await admin.query(sql("012_revoke_schema_migrations.sql"));
  } finally {
    await admin.query("ALTER TABLE schema_migrations_aside RENAME TO schema_migrations");
  }
});

test("012 rollback restores the previous grant, and the app keeps working either way", async (t) => {
  if (skip) return t.skip(skip);
  await admin.query(sql("rollback/012_revoke_schema_migrations.down.sql"));
  assert.deepEqual(await appAttempts(), { select: "ok", insert: "ok", update: "ok", delete: "ok" });
  await admin.query(sql("012_revoke_schema_migrations.sql"));
  assert.deepEqual(await appAttempts(), DENIED);
  // The app's own tables are untouched.
  const r = (await admin.query("SELECT has_table_privilege('pos_app','bills','INSERT') AND has_table_privilege('pos_app','users','UPDATE') AS ok")).rows[0].ok;
  assert.equal(r, true);
});
