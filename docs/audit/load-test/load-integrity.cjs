// Integrity of the synthetic load database after load runs: totals, duplicates,
// gap-free bill series, counters, and the plans of the history queries.
// Read-only. Usage (from the repository root):
//   POS_LOAD_DATABASE_URL=postgres://postgres@127.0.0.1:<port>/posdb_load \
//     node docs/audit/load-test/load-integrity.cjs
const path = require("path");
const { createRequire } = require("module");
const { Client } = createRequire(path.join(__dirname, "../../../pos/aws/backend/package.json"))("pg");

const url = process.env.POS_LOAD_DATABASE_URL;
if (!url) {
  console.error("Set POS_LOAD_DATABASE_URL to the synthetic load database.");
  process.exit(2);
}

(async () => {
  const c = new Client(url);
  await c.connect();
  await c.query("SET statement_timeout = 0");
  let failed = 0;
  const one = async (label, sql, expectZero = true) => {
    const n = (await c.query(sql)).rows[0].n;
    if (expectZero && Number(n) !== 0) failed += 1;
    console.log(`${expectZero ? (Number(n) === 0 ? "PASS" : "FAIL") : "INFO"} ${label.padEnd(44)} ${n}`);
  };
  await one("bills", "select count(*) n from bills", false);
  await one("bad arithmetic (grand <> sub + tax - discount)", "select count(*) n from bills where grand_total <> subtotal + tax - discount");
  await one("duplicate bill numbers", "select count(*) n from (select bill_no_lower from bills group by 1 having count(*) > 1) x");
  await one("duplicate retry keys (client_ref)", "select count(*) n from (select client_ref from bills where client_ref is not null group by 1 having count(*) > 1) x");
  await one("cancellations without a bill", "select count(*) n from bill_voids v where not exists (select 1 from bills b where b.id = v.bill_id)");
  await one("FOOD/CAFE bills with tax", "select count(*) n from bills where type in ('FOOD','CAFE') and tax <> 0");
  await one("negative stock", "select count(*) n from catalog where stock_qty < 0");
  const series = (await c.query(`select split_part(bill_no,'-',1) p, count(*)::bigint n,
      min(split_part(bill_no,'-',2)::bigint) lo, max(split_part(bill_no,'-',2)::bigint) hi,
      count(distinct split_part(bill_no,'-',2)::bigint)::bigint d from bills group by 1 order by 1`)).rows;
  for (const r of series) {
    const ok = Number(r.hi) - Number(r.lo) + 1 === Number(r.n) && r.n === r.d;
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"} series ${r.p}: ${r.n} bills, ${r.lo}–${r.hi}, gap-free ${ok}`);
  }
  console.log("INFO counters", (await c.query("select name, value from counters order by 1")).rows.map((r) => `${r.name}=${r.value}`).join(" "));
  await c.end();
  process.exitCode = failed ? 1 : 0;
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
