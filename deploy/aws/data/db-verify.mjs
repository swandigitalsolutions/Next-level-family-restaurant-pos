#!/usr/bin/env node
/**
 * Compare a SOURCE PostgreSQL database with a TARGET after dump/restore and
 * print PASS or FAIL. Read-only on both sides (REPEATABLE READ READ ONLY, so
 * each side is one consistent snapshot).
 *
 *   SOURCE_URL=postgres://... TARGET_URL=postgres://... node db-verify.mjs [--json report.json]
 *
 * Run it AFTER the migrate job on the target: until then pos_app is NOLOGIN
 * there (db-restore.sh creates it without a password) and the role check fails.
 *
 * URLs may carry ?sslmode=verify-full&sslrootcert=/etc/ssl/certs/rds-global-bundle.pem.
 *
 * Checks (FAIL unless noted):
 *   server major version (WARN), extensions (versions WARN), schema_migrations,
 *   tables, columns, exact row count per table, row-content checksum per table,
 *   primary/foreign/unique/check/exclusion constraints, indexes (+ none invalid
 *   on target), sequence positions, table/sequence grants (owner excluded, since
 *   the owner legitimately differs: postgres locally, the RDS master on AWS),
 *   application role attributes, bills per series (count, max number, gaps),
 *   counters not behind the highest bill number, and every money column summed
 *   in paise.
 *
 * Exit 0 = PASS, 1 = FAIL, 2 = could not run.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const POS_ROOT = process.env.POS_ROOT || join(import.meta.dirname ?? ".", "../../..");
const require = createRequire(join(POS_ROOT, "pos/aws/db/package.json"));
const pg = require("pg");

const SRC = process.env.SOURCE_URL;
const TGT = process.env.TARGET_URL;
if (!SRC || !TGT) {
  console.error("usage: SOURCE_URL=... TARGET_URL=... node db-verify.mjs [--json out.json]");
  process.exit(2);
}
const jsonOut = process.argv.includes("--json") ? process.argv[process.argv.indexOf("--json") + 1] : null;
const redact = (u) => u.replace(/\/\/([^:@/]+):[^@/]*@/, "//$1:***@");

const results = [];
const record = (status, check, detail = "") => {
  results.push({ status, check, detail });
  console.log(`${status.padEnd(4)} ${check}${detail ? ` — ${detail}` : ""}`);
};

async function open(url) {
  const c = new pg.Client({ connectionString: url, application_name: "pos-db-verify" });
  await c.connect();
  // One snapshot, and text output independent of each server's settings.
  await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await c.query("SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO, YMD'; SET LOCAL extra_float_digits = 3; SET LOCAL IntervalStyle = 'postgres'");
  return c;
}

const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

/** Run the same query on both sides; returns [sourceRows, targetRows]. */
async function both(s, t, sql, params) {
  const [a, b] = await Promise.all([s.query(sql, params), t.query(sql, params)]);
  return [a.rows, b.rows];
}

/** Compare two lists of rows as sets of JSON keys; report up to 5 differences. */
function compareSets(check, a, b, key = (r) => JSON.stringify(r)) {
  const A = new Map(a.map((r) => [key(r), r]));
  const B = new Map(b.map((r) => [key(r), r]));
  const onlyA = [...A.keys()].filter((k) => !B.has(k));
  const onlyB = [...B.keys()].filter((k) => !A.has(k));
  if (!onlyA.length && !onlyB.length) {
    record("PASS", check, `${A.size} identical`);
    return true;
  }
  const show = (l) => l.slice(0, 5).join(" | ") + (l.length > 5 ? ` | ... (+${l.length - 5})` : "");
  record("FAIL", check, `${onlyA.length ? `only in source: ${show(onlyA)}` : ""}${onlyA.length && onlyB.length ? "; " : ""}${onlyB.length ? `only in target: ${show(onlyB)}` : ""}`);
  return false;
}

async function main() {
  console.log(`source: ${redact(SRC)}`);
  console.log(`target: ${redact(TGT)}`);
  const s = await open(SRC);
  const t = await open(TGT);
  try {
    /* server + extensions */
    const [[sv], [tv]] = await both(s, t, "SELECT current_setting('server_version_num')::int / 10000 AS major");
    record(sv.major === tv.major ? "PASS" : "WARN", "server major version", `source ${sv.major}, target ${tv.major}`);

    const [se, te] = await both(s, t, "SELECT extname, extversion FROM pg_extension ORDER BY 1");
    compareSets("extensions installed", se.map((r) => r.extname), te.map((r) => r.extname), (x) => x);
    const verDiff = se.filter((r) => te.some((x) => x.extname === r.extname && x.extversion !== r.extversion));
    if (verDiff.length) record("WARN", "extension versions", verDiff.map((r) => r.extname).join(", "));

    /* schema bookkeeping */
    const [sm, tm] = await both(s, t, "SELECT name FROM schema_migrations ORDER BY 1").catch(() => [[], []]);
    compareSets("schema_migrations", sm.map((r) => r.name), tm.map((r) => r.name), (x) => x);

    const [st, tt] = await both(s, t, "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1");
    compareSets("tables", st.map((r) => r.tablename), tt.map((r) => r.tablename), (x) => x);
    const tables = st.map((r) => r.tablename).filter((n) => tt.some((x) => x.tablename === n));

    const [sc, tc] = await both(s, t, `
      SELECT table_name, column_name, data_type, udt_name, is_nullable, coalesce(column_default,'') AS dflt, ordinal_position
      FROM information_schema.columns WHERE table_schema='public' ORDER BY 1, ordinal_position`);
    compareSets("columns (name, type, nullability, default, position)", sc, tc);

    /* rows: count and content */
    let countFails = 0;
    let sumFails = 0;
    for (const tbl of tables) {
      const sql = `SELECT count(*)::bigint AS n,
                          coalesce(sum(('x' || substr(md5(x::text), 1, 15))::bit(60)::bigint), 0)::text AS h
                   FROM public.${ident(tbl)} x`;
      const [[a], [b]] = await both(s, t, sql);
      if (a.n !== b.n) {
        countFails++;
        record("FAIL", `row count ${tbl}`, `source ${a.n}, target ${b.n}`);
      } else if (a.h !== b.h) {
        sumFails++;
        record("FAIL", `row content ${tbl}`, `${a.n} rows each but their contents differ`);
      }
    }
    if (!countFails) record("PASS", "row counts", `${tables.length} tables, every count equal`);
    if (!sumFails) record("PASS", "row content checksums", `${tables.length} tables, every checksum equal`);

    /* constraints, indexes, sequences */
    const [sk, tk] = await both(s, t, `
      SELECT conrelid::regclass::text AS tbl, conname, contype, pg_get_constraintdef(oid) AS def
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype IN ('p','f','u','c','x') ORDER BY 1, 2`);
    for (const [type, label] of [["p", "primary keys"], ["f", "foreign keys"], ["u", "unique constraints"], ["c", "check constraints"], ["x", "exclusion constraints"]]) {
      compareSets(label, sk.filter((r) => r.contype === type), tk.filter((r) => r.contype === type));
    }

    const [si, ti] = await both(s, t, `
      SELECT c.relname AS tbl, i.relname AS idx, pg_get_indexdef(x.indexrelid) AS def
      FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid
      WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1, 2`);
    compareSets("indexes", si, ti);
    const [[inv]] = [(await t.query("SELECT count(*)::int AS n FROM pg_index WHERE NOT indisvalid")).rows];
    record(inv.n === 0 ? "PASS" : "FAIL", "no invalid indexes on target", `${inv.n} invalid`);

    const [sq, tq] = await both(s, t, "SELECT sequencename AS seq, coalesce(last_value, 0)::text AS last FROM pg_sequences WHERE schemaname='public' ORDER BY 1");
    compareSets("sequence positions", sq, tq);

    /* grants: who may do what, the owner excluded */
    const grantsSql = `
      SELECT c.relname AS obj, c.relkind::text AS kind, coalesce(r.rolname, 'PUBLIC') AS grantee, a.privilege_type AS priv
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a
      LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','S','v','m','p')
        AND a.grantee <> c.relowner
      ORDER BY 1, 3, 4`;
    const [sg, tg] = await both(s, t, grantsSql);
    compareSets("table and sequence grants", sg, tg);
    // Explicit column-level grants only (pg_attribute.attacl), owner excluded.
    const [scg, tcg] = await both(s, t, `
      SELECT c.relname AS tbl, a.attname AS col, coalesce(r.rolname, 'PUBLIC') AS grantee, x.privilege_type AS priv
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) x
      LEFT JOIN pg_roles r ON r.oid = x.grantee
      WHERE c.relnamespace = 'public'::regnamespace AND a.attacl IS NOT NULL AND x.grantee <> c.relowner
      ORDER BY 1, 2, 3, 4`);
    compareSets("column grants", scg, tcg);
    const [sr, tr] = await both(s, t, `
      SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles
      WHERE rolname IN (SELECT DISTINCT coalesce(r.rolname,'') FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                        JOIN pg_roles r ON r.oid = a.grantee WHERE c.relnamespace='public'::regnamespace AND a.grantee <> c.relowner)
      ORDER BY 1`);
    compareSets("application role attributes", sr, tr);
    const [[guard]] = [(await t.query(`SELECT has_table_privilege('pos_app','bills','UPDATE') OR has_table_privilege('pos_app','bills','DELETE') AS bad`).catch(() => ({ rows: [{ bad: null }] }))).rows];
    record(guard.bad === false ? "PASS" : "FAIL", "target: pos_app cannot UPDATE/DELETE bills", String(guard.bad));

    /* bills: series, numbering, gaps */
    if (tables.includes("bills")) {
      const seriesSql = `
        WITH b AS (
          SELECT substring(bill_no FROM '^([A-Z]+)-') AS series, substring(bill_no FROM '-([0-9]+)$')::int AS n FROM bills
          WHERE bill_no ~ '^[A-Z]+-[0-9]+$')
        SELECT series, count(*)::int AS bills, max(n) AS max_no, (max(n) - count(DISTINCT n))::int AS gaps
        FROM b GROUP BY series ORDER BY series`;
      const [sb, tb] = await both(s, t, seriesSql);
      compareSets("bills per series (count, max number, gaps)", sb, tb);
      for (const r of tb) record(r.gaps === 0 ? "PASS" : "WARN", `gap check ${r.series}`, `${r.bills} bills, numbers 1..${r.max_no}, ${r.gaps} missing${r.gaps ? " (same on source: see the line above)" : ""}`);
      const [[odd]] = [(await t.query("SELECT count(*)::int AS n FROM bills WHERE bill_no !~ '^[A-Z]+-[0-9]+$'")).rows];
      if (odd.n) record("WARN", "bills with a non-standard number", `${odd.n} (counted in the row checks, not in the series check)`);
      const behind = await t.query(`
        SELECT c.name, c.value, m.max_no FROM counters c
        JOIN (SELECT substring(bill_no FROM '^([A-Z]+)-') AS prefix, max(substring(bill_no FROM '-([0-9]+)$')::int) AS max_no
              FROM bills WHERE bill_no ~ '^[A-Z]+-[0-9]+$' GROUP BY 1) m ON m.prefix = c.prefix
        WHERE c.value < m.max_no`);
      record(behind.rowCount === 0 ? "PASS" : "FAIL", "target counters are not behind the highest bill number",
        behind.rowCount ? behind.rows.map((r) => `${r.name}=${r.value} < ${r.max_no}`).join(", ") : "");
    }

    /* money, in paise: every numeric column (rupees) x 100, every *_paise column as is */
    const money = (await s.query(`
      SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema='public' AND (data_type = 'numeric' OR (column_name LIKE '%\\_paise' AND data_type IN ('integer','bigint')))
      ORDER BY 1, 2`)).rows.filter((r) => tables.includes(r.table_name));
    let moneyFails = 0;
    const totals = [];
    for (const m of money) {
      const expr = m.data_type === "numeric" ? `round(${ident(m.column_name)} * 100)` : ident(m.column_name);
      const sql = `SELECT coalesce(sum(${expr}), 0)::text AS paise FROM public.${ident(m.table_name)}`;
      const [[a], [b]] = await both(s, t, sql);
      totals.push(`${m.table_name}.${m.column_name}=${a.paise}`);
      if (a.paise !== b.paise) {
        moneyFails++;
        record("FAIL", `money ${m.table_name}.${m.column_name}`, `source ${a.paise} paise, target ${b.paise} paise`);
      }
    }
    if (tables.includes("bills")) {
      const [sbt, tbt] = await both(s, t, "SELECT type, count(*)::int AS n, sum(round(grand_total*100))::text AS paise FROM bills GROUP BY type ORDER BY type");
      if (!compareSets("bills total per type (paise)", sbt, tbt)) moneyFails++;
    }
    if (!moneyFails) record("PASS", "money sums in paise", `${money.length} columns equal (${totals.filter((x) => !x.endsWith("=0")).join(", ") || "all zero"})`);
  } finally {
    await s.end().catch(() => undefined);
    await t.end().catch(() => undefined);
  }

  const failed = results.filter((r) => r.status === "FAIL").length;
  const warned = results.filter((r) => r.status === "WARN").length;
  const verdict = failed ? "FAIL" : "PASS";
  console.log(`RESULT: ${verdict} (${results.length} checks, ${failed} failed, ${warned} warnings)`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ verdict, at: new Date().toISOString(), source: redact(SRC), target: redact(TGT), results }, null, 2));
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(`db-verify could not run: ${e.message}`);
  process.exit(2);
});
