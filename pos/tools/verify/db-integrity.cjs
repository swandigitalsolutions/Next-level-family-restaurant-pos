// Database integrity checks, run as the application role. Read-only, except for
// five statements that MUST be refused (bills and the audit log are immutable).
// Usage: POS_APP_DATABASE_URL=postgres://pos_app:<password>@127.0.0.1:<port>/posdb \
//        node pos/tools/verify/db-integrity.cjs
const path = require("path");
const { createRequire } = require("module");
const { Client } = createRequire(path.join(__dirname, "../../aws/backend/package.json"))("pg");

const url = process.env.POS_APP_DATABASE_URL;
if (!url) {
  console.error("Set POS_APP_DATABASE_URL (the pos_app connection string).");
  process.exit(2);
}
const host = new URL(url.replace(/^postgres(ql)?:/, "http:")).hostname;
if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(host) && process.env.POS_ALLOW_REMOTE !== "1") {
  console.error("Refusing a non-local database. Set POS_ALLOW_REMOTE=1 only for a disposable test database.");
  process.exit(2);
}

(async () => {
  const app = new Client(url);
  await app.connect();
  const user = (await app.query("select current_user u")).rows[0].u;
  if (user !== "pos_app") {
    console.error(`Connect as pos_app: the refusal checks prove nothing as ${user}.`);
    process.exit(2);
  }
  const out = [];
  const tryq = async (label, sql) => {
    try {
      await app.query(sql);
      out.push(`FAIL ${label}: succeeded`);
    } catch (e) {
      out.push(`PASS ${label}: ${e.message}`);
    }
  };
  await tryq("pos_app UPDATE bills", "UPDATE bills SET grand_total=0");
  await tryq("pos_app DELETE bills", "DELETE FROM bills");
  await tryq("pos_app DELETE audit_log", "DELETE FROM audit_log");
  await tryq("pos_app UPDATE bill_voids", "UPDATE bill_voids SET reason='x'");
  await tryq("pos_app TRUNCATE bills", "TRUNCATE bills");
  const su = (await app.query("select rolsuper, rolbypassrls from pg_roles where rolname=current_user")).rows[0];
  out.push(`${!su.rolsuper && !su.rolbypassrls ? "PASS" : "FAIL"} pos_app is not superuser/bypassrls`);

  // Gap-free numbering per series.
  const gaps = (await app.query(`SELECT split_part(bill_no,'-',1) s, count(*) n, max(split_part(bill_no,'-',2)::int) mx FROM bills GROUP BY 1`)).rows;
  for (const g of gaps) out.push(`${g.n == g.mx ? "PASS" : "FAIL"} ${g.s} series: ${g.n} bills, highest no ${g.mx} (gap-free)`);
  const ctr = (await app.query("select * from counters")).rows;
  out.push("INFO counters " + JSON.stringify(ctr));

  // Arithmetic consistency of every stored bill.
  const bad = (await app.query(`
    WITH l AS (SELECT b.id, b.bill_no, b.subtotal, b.tax, b.discount, b.round_off, b.grand_total,
                 (SELECT coalesce(sum((i->>'lineTotal')::numeric),0) FROM jsonb_array_elements(b.items) i) lines,
                 -- T-06: an ALC line is taxed on (line − its share of the discount). Bills
                 -- written before T-06 carry no line discount and were taxed on the full line.
                 (SELECT coalesce(sum(round(((i->>'lineTotal')::numeric - coalesce((i->>'discount')::numeric,0)) * coalesce((i->>'taxRate')::numeric,0)/100, 2)),0) FROM jsonb_array_elements(b.items) i) ltax,
                 (SELECT bool_or(i ? 'discount') FROM jsonb_array_elements(b.items) i) has_ldisc,
                 (SELECT coalesce(sum((i->>'discount')::numeric),0) FROM jsonb_array_elements(b.items) i) ldisc,
                 (SELECT bool_and((i->>'lineTotal')::numeric = round((i->>'price')::numeric * (i->>'qty')::numeric,2)) FROM jsonb_array_elements(b.items) i) lines_ok
               FROM bills b)
    SELECT * FROM l WHERE lines <> subtotal OR grand_total <> subtotal + tax - discount + round_off OR NOT lines_ok OR (tax <> ltax) OR (has_ldisc AND ldisc <> discount)`)).rows;
  const n = (await app.query("select count(*)::int n from bills")).rows[0].n;
  out.push(`${bad.length === 0 ? "PASS" : "FAIL"} ${n} bills: lines sum to subtotal, line = price×qty, tax = Σ line tax on the discounted value, line discounts = bill discount, grand = sub + tax − discount + round-off` + (bad.length ? " BAD: " + JSON.stringify(bad) : ""));
  // A FOOD/CAFE bill may carry GST only at one of the GST slabs the cashier
  // chose, recorded on every line (the sum itself is checked above).
  const foodTax = (await app.query(`select count(*)::int n from bills b where type in ('FOOD','CAFE') and tax<>0 and not (
      select bool_and(coalesce((i->>'taxRate')::numeric, -1) in (5,12,18,28)) and count(distinct i->>'taxRate') = 1
      from jsonb_array_elements(b.items) i)`)).rows[0].n;
  out.push(`${foodTax === 0 ? "PASS" : "FAIL"} FOOD/CAFE tax only as one GST slab recorded on every line (${foodTax})`);
  const orphan = (await app.query("select count(*)::int n from restaurant_tables t where status='occupied' and not exists (select 1 from table_sessions s where s.id=t.open_session_id and s.status='open')")).rows[0].n;
  out.push(`${orphan === 0 ? "PASS" : "FAIL"} no table marked occupied without an open session (${orphan})`);
  const settle = (await app.query(`select s.id, s.settled_bill_ids, (select count(*) from bills b where b.table_session_id=s.id) nb from table_sessions s where status='settled'`)).rows;
  out.push(`${settle.every((s) => Number(s.nb) === s.settled_bill_ids.length) ? "PASS" : "FAIL"} settled sessions link exactly their bills (${settle.length} sessions)`);
  const neg = (await app.query("select count(*)::int n from catalog where stock_qty < 0")).rows[0].n;
  out.push(`${neg === 0 ? "PASS" : "FAIL"} no negative stock`);

  console.log(out.join("\n"));
  await app.end();
  if (out.some((l) => l.startsWith("FAIL"))) process.exitCode = 1;
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
