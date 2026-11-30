// Warm-cache first-page latency of lib/billSearch: 1 warm-up + 7 measured rounds per term.
import { Pool } from "pg";
import { listOrders } from "../../../pos/aws/backend/src/lib/billSearch";
const pool = new Pool({ connectionString: "postgres://postgres@127.0.0.1:55432/posdb_load", statement_timeout: 0, max: 5 });
const terms = ["ravi", "asha", "kumar", "reddy", "priya", "food-00", "alc-0", "food-0012", "98765", "9000", "zzznomatch"];
(async () => {
  const all: number[] = [];
  for (const search of terms) {
    await listOrders(pool, { search, type: "all", limit: 25 });
    const ms: number[] = [];
    for (let i = 0; i < 7; i++) { const t = performance.now(); await listOrders(pool, { search, type: "all", limit: 25 }); ms.push(performance.now() - t); }
    ms.sort((a, b) => a - b); all.push(...ms);
    console.log(search.padEnd(12), "median", String(Math.round(ms[3])).padStart(5), "ms  max", String(Math.round(ms[6])).padStart(5), "ms");
  }
  all.sort((a, b) => a - b);
  console.log("ALL TERMS   median", Math.round(all[Math.floor(all.length / 2)]), "ms  p95", Math.round(all[Math.floor(all.length * 0.95)]), "ms  max", Math.round(all[all.length - 1]), "ms");
  await pool.end();
})();
