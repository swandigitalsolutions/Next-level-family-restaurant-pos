#!/usr/bin/env node
/**
 * The one-off migration task (ECS RunTask with command ["migrate"], or
 * `docker compose run migrate` locally). Mirrors deploy/scripts/db-init.sh +
 * migrate.sh + verify-schema.sh from the VPS kit, minus anything host-level:
 *
 *   1. wait for the database, take an advisory lock (two runs never interleave)
 *   2. create or update the pos_app role: LOGIN NOSUPERUSER NOBYPASSRLS, its
 *      password set from the pos_app secret as a SCRAM verifier (the plain
 *      password never reaches the server, so it cannot land in a server log)
 *   3. pg_trgm / pg_stat_statements extensions
 *   4. apply every migration not yet in schema_migrations, in order, one
 *      `psql -f` per file and no wrapping transaction (008/009 build indexes
 *      CONCURRENTLY); 005 is Supabase-only and skipped
 *   5. verify: all 10 migrations recorded, no invalid index, pg_trgm, 21
 *      tables, pos_app cannot UPDATE/DELETE bills, pos_app not superuser,
 *      pos_app can log in with the secret's password
 *   6. optional, once: menu + cafe seeds (SEED_MENU=true), first admin
 *      (BOOTSTRAP_ADMIN_SECRET / BOOTSTRAP_ADMIN_PASSWORD), photo assets
 *      (ASSETS_DIR empty -> copy the bundled ones)
 *
 * Exit code 0 only if every step and every check passed.
 */
import { spawnSync } from "node:child_process";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  POS_ROOT, adminTarget, appPassword, die, libpqEnv, loadPg, log, pgConfig, urlFor,
} from "./dbconfig.mjs";
import { seedAssets } from "./seed-assets.mjs";

const MIGRATIONS = process.env.MIGRATIONS_DIR || join(POS_ROOT, "pos/aws/db/migrations");
const APP_ROLE = "pos_app";
const LOCK_KEY = 4_242_001; // pg_advisory_lock key for "pos migrations"

/** SCRAM-SHA-256 verifier, the same format Postgres stores in pg_authid. */
export function scramVerifier(password, iterations = 4096, salt = randomBytes(16)) {
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

async function connectWithRetry(pg, cfg, what, attempts = Number(process.env.DB_WAIT_ATTEMPTS || 30)) {
  for (let i = 1; ; i++) {
    const c = new pg.Client(cfg);
    try {
      await c.connect();
      return c;
    } catch (e) {
      await c.end().catch(() => undefined);
      if (i >= attempts) die(`cannot connect to ${what}: ${e.code || ""} ${e.message}`);
      log(`waiting for ${what} (${i}/${attempts}): ${e.code || e.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

function psqlFile(target, file) {
  const r = spawnSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", file], { env: libpqEnv(target), stdio: "inherit" });
  if (r.status !== 0) die(`migration ${file} failed (psql exit ${r.status})`);
}

async function ensureDatabase(pg, t) {
  // RDS creates the database itself; a bare Postgres (compose, a new VPS) may not have it.
  const c = await connectWithRetry(pg, pgConfig(t, { database: "postgres" }), `${t.host}:${t.port}/postgres`);
  try {
    const r = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [t.database]);
    if (!r.rowCount) {
      log(`creating database ${t.database}`);
      await c.query(`CREATE DATABASE "${t.database.replace(/"/g, '""')}"`);
    }
  } finally {
    await c.end();
  }
}

async function main() {
  const pg = loadPg();
  const t = adminTarget();
  const appPw = appPassword();
  log(`target ${t.host}:${t.port}/${t.database} as ${t.user} (TLS ${pgConfig(t).ssl ? "verify-full" : "off"})`);

  if (process.env.SKIP_CREATE_DATABASE !== "true") await ensureDatabase(pg, t);
  const db = await connectWithRetry(pg, pgConfig(t), `${t.host}:${t.port}/${t.database}`);
  const q = (sql, params) => db.query(sql, params);
  let failed = false;

  try {
    await q("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    log("migration lock held");

    /* 2. the application role, before 002 (which refuses to run without it) */
    const exists = (await q("SELECT 1 FROM pg_roles WHERE rolname = $1", [APP_ROLE])).rowCount > 0;
    const verifier = scramVerifier(appPw);
    await q(`${exists ? "ALTER" : "CREATE"} ROLE ${APP_ROLE} WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${verifier.replace(/'/g, "''")}'`);
    log(`${exists ? "updated" : "created"} role ${APP_ROLE} (password from its secret)`);

    /* 3. extensions (009 also creates pg_trgm; pg_stat_statements is for Performance Insights / ops) */
    await q("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    await q("CREATE EXTENSION IF NOT EXISTS pg_stat_statements").catch((e) => log(`pg_stat_statements not available (${e.message}); continuing`));

    /* 4. migrations */
    await q("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())");
    const hasBills = (await q("SELECT to_regclass('public.bills') IS NOT NULL AS x")).rows[0].x;
    const recorded = Number((await q("SELECT count(*) FROM schema_migrations WHERE name ~ '^[0-9]{3}_'")).rows[0].count);
    if (hasBills && recorded === 0) {
      die("the database has tables but no schema_migrations records. Record what was applied first (DEPLOYMENT_GUIDE.md §3.2), then re-run.");
    }
    const applied = new Set((await q("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const pending = readdirSync(MIGRATIONS)
      .filter((f) => /^\d{3}_.+\.sql$/.test(f))
      .sort()
      .map((f) => f.replace(/\.sql$/, ""))
      .filter((n) => !n.startsWith("005_") && !applied.has(n));
    if (!pending.length) log("migrations: up to date");
    for (const name of pending) {
      log(`applying ${name}`);
      psqlFile(t, join(MIGRATIONS, `${name}.sql`));
      await q("INSERT INTO schema_migrations(name) VALUES ($1)", [name]);
    }
    if (pending.length) log(`migrations applied: ${pending.join(" ")}`);

    /* 5. verify (deploy/scripts/verify-schema.sh, minus WAL archiving, which RDS manages) */
    const check = async (label, sql, want, params) => {
      const got = String(Object.values((await q(sql, params)).rows[0])[0]);
      if (got === String(want)) log(`PASS ${label}`);
      else {
        log(`FAIL ${label} (got '${got}', expected '${want}')`);
        failed = true;
      }
    };
    await check("migrations 001-004, 006-019 recorded", "SELECT count(*) FROM schema_migrations WHERE name ~ '^(00[1-4]|00[6-9]|01[0-9])_'", 18);
    await check("pos_app has no privilege on schema_migrations",
      "SELECT has_table_privilege('pos_app','schema_migrations','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')", false);
    await check("no invalid indexes", "SELECT count(*) FROM pg_index WHERE NOT indisvalid", 0);
    await check("pg_trgm installed", "SELECT count(*) FROM pg_extension WHERE extname='pg_trgm'", 1);
    await check("21 application tables", "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename <> 'schema_migrations'", 21);
    await check("pos_app cannot update or delete bills",
      "SELECT has_table_privilege('pos_app','bills','UPDATE') OR has_table_privilege('pos_app','bills','DELETE')", false);
    await check("pos_app is not a superuser", "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname='pos_app'", false);
    const appClient = new pg.Client(pgConfig(t, { user: APP_ROLE, password: appPw }));
    try {
      await appClient.connect();
      await appClient.query("SELECT count(*) FROM bills");
      log("PASS pos_app logs in with its secret and can read bills");
    } catch (e) {
      log(`FAIL pos_app login/read: ${e.code || ""} ${e.message}`);
      failed = true;
    } finally {
      await appClient.end().catch(() => undefined);
    }
    if (failed) die("schema verification failed");

    /* 6a. menu seeds, once */
    if (process.env.SEED_MENU === "true") {
      const done = (await q("SELECT 1 FROM schema_migrations WHERE name = 'seed:menu-card'")).rowCount > 0;
      if (done) log("menu seeds: already loaded once (schema_migrations 'seed:menu-card'); skipped");
      else {
        const env = { ...process.env, DATABASE_URL: urlFor(t, APP_ROLE, appPw) };
        for (const s of ["seed-menu.mjs", "seed-cafe.mjs"]) {
          log(`running ${s}`);
          const r = spawnSync(process.execPath, [join(POS_ROOT, "pos/aws/db/scripts", s)], { env, stdio: "inherit" });
          if (r.status !== 0) die(`${s} failed (exit ${r.status})`);
        }
        await q("INSERT INTO schema_migrations(name) VALUES ('seed:menu-card') ON CONFLICT DO NOTHING");
        log("menu seeds loaded");
      }
    }

    /* 6b. first admin, only while no admin exists */
    await bootstrapAdmin(q);
  } finally {
    await q("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    await db.end().catch(() => undefined);
  }

  /* 6c. photos onto the shared volume (EFS on AWS) */
  if (process.env.ASSETS_DIR && process.env.SEED_ASSETS !== "false") seedAssets();
  log("migrate: done");
}

async function bootstrapAdmin(q) {
  let pw = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (process.env.BOOTSTRAP_ADMIN_SECRET) {
    try {
      pw = JSON.parse(process.env.BOOTSTRAP_ADMIN_SECRET).password || pw;
    } catch {
      die("BOOTSTRAP_ADMIN_SECRET is not JSON");
    }
  }
  if (!pw) return;
  const username = (process.env.BOOTSTRAP_ADMIN_USERNAME || "admin").trim();
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(username)) die("BOOTSTRAP_ADMIN_USERNAME has invalid characters");
  if (pw.length < 12) die("the bootstrap admin password must be at least 12 characters");
  const has = (await q("SELECT 1 FROM users WHERE role = 'admin' AND status = 'active' LIMIT 1")).rowCount > 0;
  if (has) {
    log("first admin: an active admin already exists; nothing created");
    return;
  }
  const require = createRequire(join(POS_ROOT, "pos/aws/backend/package.json"));
  const { generatePasswordHash } = require(join(POS_ROOT, "pos/aws/backend/dist/lib/werkzeugHash.js"));
  const hash = generatePasswordHash(pw);
  await q("BEGIN");
  try {
    const u = await q(
      `INSERT INTO users(uid, username, username_lower, full_name, role, status)
       VALUES ('u_' || gen_random_uuid(), $1, lower($1), 'Owner', 'admin', 'active') RETURNING uid`,
      [username],
    );
    await q("INSERT INTO user_credentials(uid, username_lower, password_hash) VALUES ($1, lower($2), $3)", [u.rows[0].uid, username, hash]);
    await q(
      `INSERT INTO audit_log (actor_role, actor_username, action, entity_type, entity_id, details)
       VALUES ('system', 'ops/migrate', 'user.bootstrap_admin', 'users', $1, '{}'::jsonb)`,
      [u.rows[0].uid],
    );
    await q("COMMIT");
    log(`first admin '${username}' created (password from its secret; change it after the first sign-in)`);
  } catch (e) {
    await q("ROLLBACK").catch(() => undefined);
    throw e;
  }
}

main().catch((e) => die(e.stack || e.message));
