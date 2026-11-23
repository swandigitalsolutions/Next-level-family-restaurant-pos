// Accuracy + latency of lib/billSearch on the isolated load database.
// From pos/aws/backend: npx ts-node ../../../docs/audit/load-test/verify-search.ts
// Pages through every result with the cursor and compares, bill for bill and
// in order, with a brute-force reference query (no windows, no limit).
import { Pool } from "pg";
import { listOrders } from "../../../pos/aws/backend/src/lib/billSearch";

const pool = new Pool({ connectionString: process.env.LOAD_DB || "postgres://postgres@127.0.0.1:55432/posdb_load", statement_timeout: 0 });

async function reference(search: string, type = "all"): Promise<string[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (type !== "all") { params.push(type); where.push(`type = $${params.length}`); }
  const s = search.trim().toLowerCase();
  const words = s.split(/[\s,]+/).filter(Boolean).slice(0, 8).map((w) => w.slice(0, 24));
  params.push(words);
  let cond = `search_tokens @> $${params.length}::text[]`;
  const digits = s.replace(/\D/g, "");
  if (/^[+\d\s-]+$/.test(s) && digits.length >= 4) {
    params.push(`%${digits}%`);
    cond = `(${cond} OR regexp_replace(coalesce(customer_phone, ''), '\\D', '', 'g') LIKE $${params.length})`;
  }
  where.push(cond);
  const r = await pool.query(`SELECT id FROM bills WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC`, params);
  return r.rows.map((x) => x.id);
}

async function viaCursor(search: string, type = "all", limit = 200, maxPages = 400) {
  const ids: string[] = []; const pageMs: number[] = [];
  let cursor: string | null = null;
  for (let p = 0; p < maxPages; p++) {
    const t = performance.now();
    const r = await listOrders(pool, { search, type, limit, cursor: cursor ?? undefined });
    pageMs.push(performance.now() - t);
    ids.push(...r.orders.map((o) => o.id));
    if (!r.has_more) return { ids, pageMs, complete: true };
    cursor = r.next_cursor;
  }
  return { ids, pageMs, complete: false };
}

(async () => {
  const cases: Array<[string, string, number]> = [
    // term, type, max pages to walk (common terms: compare the first pages only)
    ["food-0012", "all", 50], ["alc-00123", "all", 50], ["cafe-0001", "CAFE", 50],
    ["meera iyer", "all", 3], ["ravi", "all", 3], ["kumar", "FOOD", 3], ["98765", "all", 50],
    ["9000", "all", 3], ["zzznomatch", "all", 5], ["food-1000000", "all", 5], ["alc-0", "all", 3],
  ];
  let failures = 0;
  for (const [term, type, pages] of cases) {
    const ref = await reference(term, type);
    const got = await viaCursor(term, type, 200, pages);
    const n = got.complete ? ref.length : got.ids.length;
    const same = got.ids.length === n && got.ids.every((id, i) => id === ref[i]);
    const dup = new Set(got.ids).size !== got.ids.length;
    if (!same || dup) failures++;
    const first = Math.round(got.pageMs[0]);
    const worst = Math.round(Math.max(...got.pageMs));
    console.log(`${same && !dup ? "MATCH" : "DIFF "} ${JSON.stringify(term).padEnd(15)} ${type.padEnd(5)} reference=${String(ref.length).padStart(7)} compared=${String(n).padStart(6)} ${got.complete ? "(all pages)" : `(first ${pages} pages)`}  first page ${first} ms, worst page ${worst} ms${dup ? " DUPLICATES" : ""}`);
  }
  console.log(failures ? `FAILURES: ${failures}` : "ALL MATCH");
  await pool.end();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
