// Test-environment stand-in for `psql -v ON_ERROR_STOP=1 -f <file>`: sends a
// migration file one statement at a time (no wrapping transaction), which is
// what CREATE/DROP INDEX CONCURRENTLY require.
// node apply-migration.cjs <backendDir> <databaseUrl> <file.sql>
const { Client } = require(process.argv[2] + "/node_modules/pg");
const fs = require("fs");

function splitSql(sql) {
  const out = []; let cur = ""; let i = 0; let dollar = null; let quote = false;
  while (i < sql.length) {
    const ch = sql[i], two = sql.slice(i, i + 2);
    if (!dollar && !quote && two === "--") { const nl = sql.indexOf("\n", i); i = nl === -1 ? sql.length : nl + 1; cur += "\n"; continue; }
    if (!quote) {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (m) { if (!dollar) dollar = m[0]; else if (dollar === m[0]) dollar = null; cur += m[0]; i += m[0].length; continue; }
    }
    if (!dollar && ch === "'") quote = !quote;
    if (!dollar && !quote && ch === ";") { if (cur.trim()) out.push(cur.trim()); cur = ""; i++; continue; }
    cur += ch; i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

(async () => {
  const c = new Client({ connectionString: process.argv[3], statement_timeout: 0 });
  await c.connect();
  for (const stmt of splitSql(fs.readFileSync(process.argv[4], "utf8"))) {
    const t = Date.now();
    await c.query(stmt);
    console.log(`${String(Date.now() - t).padStart(7)} ms  ${stmt.replace(/\s+/g, " ").slice(0, 90)}`);
  }
  await c.end();
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
