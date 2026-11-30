/**
 * Worst case for phone search: a number so rare (or absent) that every date
 * window is visited, including "all older history". Read-only.
 * Run from pos/aws/backend against the synthetic load database only:
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/posdb_load \
 *   NODE_PATH="$PWD/node_modules" npx ts-node -P tsconfig.json --transpile-only \
 *     ../../../docs/audit/load-test/verify-rare-phone.ts
 */
import { Pool } from "pg";
import { listOrders } from "../../../pos/aws/backend/src/lib/billSearch";

const url = process.env.DATABASE_URL ?? "";
if (!/posdb_load/.test(url)) throw new Error("Refusing to run: point DATABASE_URL at posdb_load");

async function main() {
  const pool = new Pool({ connectionString: url, max: 2 });
  const old = await pool.query(
    `SELECT regexp_replace(customer_phone, '\\D', '', 'g') AS p FROM bills
     WHERE customer_phone <> '-' AND created_at < now() - interval '400 days' LIMIT 1`,
  );
  const terms: Array<[string, string]> = [
    ["no such number (10 digits)", "9000000001"],
    ["no such number (6 digits)", "000001"],
    ["full number from an old bill", old.rows[0]?.p ?? "9876500000"],
  ];
  for (const [label, search] of terms) {
    const times: number[] = [];
    let found = 0;
    for (let i = 0; i < 5; i++) {
      const t = Date.now();
      const r = await listOrders(pool, { search, limit: 25 });
      times.push(Date.now() - t);
      found = r.orders.length;
    }
    times.sort((a, b) => a - b);
    console.log(`${label}: found ${found}, median ${times[2]} ms, max ${times[4]} ms`);
  }
  const plan = await pool.query(
    `EXPLAIN (COSTS OFF)
     SELECT b.id FROM bills b
     WHERE (b.search_tokens @> $1::text[]
            OR (b.customer_phone <> '-' AND regexp_replace(coalesce(b.customer_phone, ''), '\\D', '', 'g') LIKE $2))
       AND b.created_at < now() - interval '365 days'`,
    [["9000000001"], "%9000000001%"],
  );
  console.log("oldest-window plan:");
  for (const row of plan.rows) console.log("  " + row["QUERY PLAN"]);
  await pool.end();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
