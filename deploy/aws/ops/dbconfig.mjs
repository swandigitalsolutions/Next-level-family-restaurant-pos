/**
 * Database connection settings for the one-off ops commands (migrate, seeds,
 * admin bootstrap, dump/restore). Shared by every script in this folder.
 *
 * Where the credentials come from, first match wins:
 *
 *   admin (the RDS master user, runs migrations):
 *     DATABASE_ADMIN_URL                          postgres://user:pw@host:port/db
 *     DB_HOST [+ DB_PORT, DB_NAME] with
 *       DB_ADMIN_SECRET   the secret's JSON as ECS injects it ({"username","password",...})
 *       or DB_ADMIN_USER + DB_ADMIN_PASSWORD
 *
 *   pos_app (the application role; its password is set FROM this secret):
 *     POS_APP_SECRET   JSON with "password" (and optionally "username")
 *     or POS_APP_PASSWORD
 *
 * TLS: DB_SSL=true|false wins; otherwise TLS is on for any non-local host and
 * always verifies the server certificate against DB_CA_BUNDLE (the Amazon RDS
 * global bundle is baked into the image at /etc/ssl/certs/rds-global-bundle.pem).
 *
 * Nothing here ever prints a password.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export const POS_ROOT = process.env.POS_ROOT || "/app";

/** `pg` from the db package (pos/aws/db), which the image installs. */
export function loadPg() {
  const require = createRequire(join(POS_ROOT, "pos/aws/db/package.json"));
  return require("pg");
}

export function log(msg) {
  console.log(`[ops ${new Date().toISOString()}] ${msg}`);
}

export function die(msg) {
  console.error(`[ops] ERROR: ${msg}`);
  process.exit(1);
}

function parseJsonSecret(name) {
  const raw = process.env[name];
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object") return v;
  } catch {
    /* fall through */
  }
  die(`${name} is set but is not a JSON object`);
}

const isLocal = (h) => !h || h === "localhost" || h === "::1" || h.startsWith("127.") || h.startsWith("/");

export function adminTarget() {
  let t;
  if (process.env.DATABASE_ADMIN_URL) {
    const u = new URL(process.env.DATABASE_ADMIN_URL);
    t = {
      host: u.hostname,
      port: Number(u.port || 5432),
      database: decodeURIComponent(u.pathname.replace(/^\//, "")) || "posdb",
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    };
  } else {
    const host = process.env.DB_HOST;
    if (!host) die("no admin database settings: set DATABASE_ADMIN_URL, or DB_HOST with DB_ADMIN_SECRET / DB_ADMIN_USER+DB_ADMIN_PASSWORD");
    const secret = parseJsonSecret("DB_ADMIN_SECRET");
    t = {
      host,
      port: Number(process.env.DB_PORT || secret?.port || 5432),
      database: process.env.DB_NAME || "posdb",
      user: secret?.username || process.env.DB_ADMIN_USER,
      password: secret?.password || process.env.DB_ADMIN_PASSWORD,
    };
  }
  if (!t.user || !t.password) die("admin database user or password missing");
  return t;
}

export function appPassword({ required = true } = {}) {
  const secret = parseJsonSecret("POS_APP_SECRET");
  const pw = secret?.password || process.env.POS_APP_PASSWORD;
  if (!pw && required) die("pos_app password missing: set POS_APP_SECRET (JSON) or POS_APP_PASSWORD");
  if (pw && pw.length < 16 && process.env.NODE_ENV === "production") die("pos_app password must be at least 16 characters");
  return pw || null;
}

export function tlsWanted(host) {
  const explicit = String(process.env.DB_SSL ?? "").trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  return !isLocal(host);
}

export function caBundlePath() {
  return process.env.DB_CA_BUNDLE || "/etc/ssl/certs/rds-global-bundle.pem";
}

/** node-postgres client config for a target (+ optional override of user/password). */
export function pgConfig(t, over = {}) {
  const cfg = { ...t, ...over, application_name: "pos-ops", connectionTimeoutMillis: 15_000 };
  if (tlsWanted(t.host)) cfg.ssl = { rejectUnauthorized: true, ca: readFileSync(caBundlePath(), "utf8") };
  return cfg;
}

/** Environment for psql / pg_dump / pg_restore children: credentials in env, never argv. */
export function libpqEnv(t, over = {}) {
  const env = {
    ...process.env,
    PGHOST: t.host,
    PGPORT: String(t.port),
    PGDATABASE: over.database || t.database,
    PGUSER: over.user || t.user,
    PGPASSWORD: over.password || t.password,
    PGAPPNAME: "pos-ops",
    PGCONNECT_TIMEOUT: "15",
  };
  if (tlsWanted(t.host)) {
    env.PGSSLMODE = "verify-full";
    env.PGSSLROOTCERT = caBundlePath();
  } else {
    env.PGSSLMODE = "disable";
  }
  return env;
}

/** postgres:// URL for scripts that only take DATABASE_URL (the menu seeds). */
export function urlFor(t, user, password) {
  const base = `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${t.host.includes(":") ? `[${t.host}]` : t.host}:${t.port}/${encodeURIComponent(t.database)}`;
  return tlsWanted(t.host) ? `${base}?sslmode=verify-full&sslrootcert=${encodeURIComponent(caBundlePath())}` : base;
}
