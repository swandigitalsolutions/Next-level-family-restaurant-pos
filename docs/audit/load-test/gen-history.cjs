// node gen-history.cjs <backendDir> <sqlFile> <startDate> <days> <ordersPerDay>
// POS_LOAD_SERVER_URL: as in setup-loaddb.cjs. Stops when C: has less than 12 GB free (Windows).
const { Client } = require(process.argv[2] + "/node_modules/pg");
const fs = require("fs"); const { execSync } = require("child_process");
const [,, , sqlFile, start, days, perDay] = process.argv;
const freeGB = () => Number(execSync("powershell -NoProfile -Command \"[math]::Round((Get-PSDrive C).Free/1GB,1)\"").toString().trim());
(async () => {
  const c = new Client({ connectionString: (process.env.POS_LOAD_SERVER_URL || "postgres://postgres@127.0.0.1:55432/").replace(/\/?$/, "/") + "posdb_load", statement_timeout: 0 }); await c.connect();
  await c.query(fs.readFileSync(sqlFile, "utf8"));
  const max = async (p) => Number((await c.query("select coalesce(max(substring(bill_no from '[0-9]+$')::int),0) m from bills where bill_no like $1", [p + "-%"])).rows[0].m);
  let f = await max("FOOD"), a = await max("ALC"), k = await max("CAFE");
  let q = Number((await c.query("select coalesce(max(substring(order_no from '[0-9]+$')::int),0) m from qr_orders")).rows[0].m);
  const t0 = Date.now(); const d0 = new Date(start + "T00:00:00Z");
  for (let i = 0; i < Number(days); i++) {
    const d = new Date(d0.getTime() + i * 86400000).toISOString().slice(0, 10);
    if ((await c.query("select 1 from bills where date_key=$1 limit 1", [d])).rowCount) continue;
    const r = (await c.query("select * from loadgen.gen_day($1::date,$2,$3,$4,$5,$6)", [d, Number(perDay), f, a, k, q])).rows[0];
    f += r.food; a += r.alc; k += r.cafe; q += r.qr;
    if ((i + 1) % 30 === 0 || i === Number(days) - 1) {
      const size = (await c.query("select pg_size_pretty(pg_database_size('posdb_load')) s")).rows[0].s;
      const free = freeGB();
      console.log(`${d} day ${i + 1}/${days} bills=${f + a + k} db=${size} free=${free}GB elapsed=${Math.round((Date.now() - t0) / 1000)}s`);
      if (free < 12) { console.log("STOP: free disk below 12 GB"); break; }
    }
  }
  await c.query("update counters set value=$2 where name=$1", ["foodBill", f]);
  await c.query("update counters set value=$2 where name=$1", ["alcoholBill", a]);
  await c.query("update counters set value=$2 where name=$1", ["cafeBill", k]);
  await c.query("update counters set value=$2 where name=$1", ["qrOrder", q]);
  console.log("counters", { f, a, k, q });
  await c.end();
})().catch((e) => { console.error("FAILED", e.message); process.exit(1); });
