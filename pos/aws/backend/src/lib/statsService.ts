/**
 * Dashboard rollups — Postgres port of firebase/functions/src/triggers/stats.ts,
 * DELIBERATELY SIMPLER than the Firestore version: Firestore couldn't afford a
 * live aggregate query (read pricing), so it maintained an incrementally-
 * folded `stats/daily/entries` cache with explicit at-least-once-delivery
 * dedup (`billIds`). Postgres can run the equivalent GROUP BY directly against
 * the indexed `bills` table in milliseconds at single-restaurant scale, so
 * there is no cache to keep consistent and therefore no double-count class of
 * bug to guard against — a genuine simplification, not a feature cut. Same
 * output contract (`rolling` shape) as the Firestore version; same fields
 * the dashboard already renders.
 *
 * After a bill-writing transaction commits, call `refreshRollingSoon()`;
 * the dashboard GET endpoint calls `computeRolling()` on demand.
 */
import { getPool } from "./db";
import { dateKey, round2 } from "./money";
import { RESTAURANT_TZ } from "./config";

function dayKeyOffset(offset: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - offset);
  return dateKey(d, RESTAURANT_TZ);
}
function weekdayLabel(key: string): string {
  const d = new Date(key + "T12:00:00Z");
  return new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(d).toUpperCase();
}

/* "Sales" means money the restaurant actually kept, so every figure below
   excludes bills that have been cancelled. A void is recorded in `bill_voids`
   rather than by editing the bill (see db/migrations/004_bill_voids.sql), so
   the exclusion has to be written into each query — a voided bill is still a
   perfectly valid row in `bills`. Miss one and the dashboard quietly reports
   takings the till never took. */
const NOT_VOIDED = "NOT EXISTS (SELECT 1 FROM bill_voids v WHERE v.bill_id = bills.id)";

/* Coalesced refresh after a bill commits. computeRolling() runs seven
   aggregate queries at once; firing it for EVERY bill meant a dinner rush of
   simultaneous settles queued hundreds of statistics queries in front of the
   bills themselves and exhausted the connection pool — measured at 30 tills:
   bills took 1–3 s and a third of them failed. Now at most one refresh runs,
   and bills that land while it runs trigger exactly one more afterwards, so
   the dashboard still ends up current. */
let refreshing = false;
let refreshAgain = false;
let idleWaiters: Array<() => void> = [];
export function refreshRollingSoon(): void {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  computeRolling()
    .catch((e) => console.error("stats refresh failed (non-fatal)", e))
    .finally(() => {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        refreshRollingSoon();
        return;
      }
      const w = idleWaiters;
      idleWaiters = [];
      for (const resolve of w) resolve();
    });
}

/** Resolves once no background refresh is running (tests reset the database
 * between cases and must not let a refresh from the last one write into the next). */
export function whenRefreshIdle(): Promise<void> {
  return refreshing ? new Promise((resolve) => idleWaiters.push(resolve)) : Promise.resolve();
}

/* ── per-day aggregates ──────────────────────────────────────────────────
   The 30-day figures used to be four aggregations over every bill of the
   last 30 days, recomputed after each burst of sales. Now each day is
   aggregated on its own; CLOSED days (two or more days ago) are kept in
   stats_day_cache (migration 010) and reused, and only today and yesterday
   are computed live. Yesterday stays live so a bill that commits just after
   midnight with yesterday's date can never be missed.

   Accuracy:
   - Money is summed as integer paise (round(x*100) of numeric(10,2) is
     exact) and only divided at the end, never as floating rupees.
   - A cached day records how many cancellations it had. A cancellation
     deletes its day's row (billing.voidBill) and, as a backstop against a
     rebuild racing that cancellation, a cached row whose count differs from
     bill_voids is recomputed.
   - Each set of days is aggregated in ONE repeatable-read snapshot, so the
     figures and the cancellation count always describe the same moment.
   - Bills are never written for past days by the app (created_at is now());
     after an import or data migration, admin rebuildStats clears the cache. */
const LIVE_DAYS = 2;
const WINDOW_DAYS = 30;

interface Agg { n: number; paise: number }
interface DayAgg {
  byType: Record<string, Agg>;
  byPayment: Record<string, Agg>;
  byHour: Record<string, Agg>;
  items: Record<string, { qty: number; paise: number }>;
  voids: number;
}
const emptyDay = (): DayAgg => ({ byType: {}, byPayment: {}, byHour: {}, items: {}, voids: 0 });

async function aggregateDays(keys: string[]): Promise<Map<string, DayAgg>> {
  const out = new Map<string, DayAgg>(keys.map((k) => [k, emptyDay()]));
  if (!keys.length) return out;
  const pool = await getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const group = (col: string) =>
      client.query(
        `SELECT date_key, ${col} AS k, count(*)::int AS n, coalesce(sum(round(grand_total * 100)), 0)::bigint AS paise
         FROM bills WHERE date_key = ANY($1::text[]) AND ${NOT_VOIDED} GROUP BY date_key, ${col}`,
        [keys],
      );
    const byType = await group("type");
    const byPayment = await group("payment_method");
    const byHour = await group("hour");
    const items = await client.query(
      `SELECT date_key, item->>'itemName' AS name, coalesce(sum((item->>'qty')::numeric), 0) AS qty,
              coalesce(sum(round((item->>'lineTotal')::numeric * 100)), 0)::bigint AS paise
       FROM bills, jsonb_array_elements(items) AS item
       WHERE date_key = ANY($1::text[]) AND ${NOT_VOIDED} GROUP BY date_key, item->>'itemName'`,
      [keys],
    );
    const voids = await client.query(
      "SELECT date_key, count(*)::int AS n FROM bill_voids WHERE date_key = ANY($1::text[]) GROUP BY date_key",
      [keys],
    );
    await client.query("COMMIT");
    const put = (rows: any[], field: "byType" | "byPayment" | "byHour") => {
      for (const r of rows) out.get(r.date_key)![field][String(r.k)] = { n: Number(r.n), paise: Number(r.paise) };
    };
    put(byType.rows, "byType");
    put(byPayment.rows, "byPayment");
    put(byHour.rows, "byHour");
    for (const r of items.rows) out.get(r.date_key)!.items[r.name] = { qty: Number(r.qty), paise: Number(r.paise) };
    for (const r of voids.rows) out.get(r.date_key)!.voids = Number(r.n);
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Closed days from the cache; anything missing or out of date is recomputed and stored. */
async function closedDays(keys: string[]): Promise<Map<string, DayAgg>> {
  const pool = await getPool();
  const out = new Map<string, DayAgg>();
  if (!keys.length) return out;
  const [cached, voids] = await Promise.all([
    pool.query("SELECT date_key, by_type, by_payment, by_hour, items, voids FROM stats_day_cache WHERE date_key = ANY($1::text[])", [keys]),
    pool.query("SELECT date_key, count(*)::int AS n FROM bill_voids WHERE date_key = ANY($1::text[]) GROUP BY date_key", [keys]),
  ]);
  const voidsNow = new Map<string, number>(voids.rows.map((r: any) => [r.date_key, Number(r.n)]));
  for (const r of cached.rows) {
    if (Number(r.voids) !== (voidsNow.get(r.date_key) ?? 0)) continue; // a cancellation since: recompute
    out.set(r.date_key, { byType: r.by_type, byPayment: r.by_payment, byHour: r.by_hour, items: r.items, voids: Number(r.voids) });
  }
  const missing = keys.filter((k) => !out.has(k));
  if (missing.length) {
    const fresh = await aggregateDays(missing);
    for (const [k, d] of fresh) {
      out.set(k, d);
      await pool.query(
        `INSERT INTO stats_day_cache (date_key, by_type, by_payment, by_hour, items, voids, computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (date_key) DO UPDATE SET by_type = EXCLUDED.by_type, by_payment = EXCLUDED.by_payment,
           by_hour = EXCLUDED.by_hour, items = EXCLUDED.items, voids = EXCLUDED.voids, computed_at = now()`,
        [k, JSON.stringify(d.byType), JSON.stringify(d.byPayment), JSON.stringify(d.byHour), JSON.stringify(d.items), d.voids],
      );
    }
  }
  return out;
}

/** Forget every cached day (admin rebuildStats; after an import). */
export async function clearDayCache(): Promise<void> {
  const pool = await getPool();
  await pool.query("DELETE FROM stats_day_cache");
}

const rupees = (paise: number) => round2(paise / 100);
function sumInto(target: Record<string, Agg>, src: Record<string, Agg>) {
  for (const [k, v] of Object.entries(src)) {
    const cur = target[k] || (target[k] = { n: 0, paise: 0 });
    cur.n += v.n;
    cur.paise += v.paise;
  }
}

export async function computeRolling() {
  const pool = await getPool();
  const today = dateKey(new Date(), RESTAURANT_TZ);
  const keys = Array.from({ length: WINDOW_DAYS }, (_, i) => dayKeyOffset(WINDOW_DAYS - 1 - i)); // oldest → today
  const liveKeys = keys.slice(-LIVE_DAYS);
  const closedKeys = keys.slice(0, -LIVE_DAYS);

  const [closed, live, menuCounts, recentRows] = await Promise.all([
    closedDays(closedKeys),
    aggregateDays(liveKeys),
    pool.query(`
      SELECT
        (SELECT count(*) FROM catalog WHERE kind='food' AND status='active')::int AS food_items,
        (SELECT count(*) FROM catalog WHERE kind='alcohol' AND status='active')::int AS alcohol_items,
        (SELECT count(*) FROM catalog WHERE kind='cafe' AND status='active')::int AS cafe_items,
        (SELECT count(*) FROM categories WHERE kind='food' AND status='active')::int AS food_categories,
        (SELECT count(*) FROM categories WHERE kind='alcohol' AND status='active')::int AS alcohol_categories,
        (SELECT count(*) FROM categories WHERE kind='cafe' AND status='active')::int AS cafe_categories
    `),
    pool.query(`SELECT id, bill_no, customer_name, grand_total, payment_method, created_at, type FROM bills WHERE ${NOT_VOIDED} ORDER BY created_at DESC LIMIT 6`),
  ]);
  const day = (k: string): DayAgg => live.get(k) ?? closed.get(k) ?? emptyDay();

  const t = day(today).byType;
  const tp = (k: string) => t[k]?.paise ?? 0, tn = (k: string) => t[k]?.n ?? 0;
  const todayBlock = {
    foodSales: rupees(tp("FOOD")),
    alcoholSales: rupees(tp("ALCOHOL")),
    cafeSales: rupees(tp("CAFE")),
    totalSales: rupees(tp("FOOD") + tp("ALCOHOL") + tp("CAFE")),
    foodBills: tn("FOOD"),
    alcoholBills: tn("ALCOHOL"),
    cafeBills: tn("CAFE"),
    totalBills: tn("FOOD") + tn("ALCOHOL") + tn("CAFE"),
  };

  const trend = [];
  for (let i = 6; i >= 0; i--) {
    const k = dayKeyOffset(i);
    const all = Object.values(day(k).byType);
    trend.push({ day: k, label: weekdayLabel(k), total: rupees(all.reduce((a, v) => a + v.paise, 0)), orders: all.reduce((a, v) => a + v.n, 0) });
  }

  const pay: Record<string, Agg> = {}, hours: Record<string, Agg> = {};
  const items: Record<string, { qty: number; paise: number }> = {};
  for (const k of keys) {
    const d = day(k);
    sumInto(pay, d.byPayment);
    sumInto(hours, d.byHour);
    for (const [name, v] of Object.entries(d.items)) {
      const cur = items[name] || (items[name] = { qty: 0, paise: 0 });
      cur.qty += v.qty;
      cur.paise += v.paise;
    }
  }
  const paymentMix = Object.entries(pay)
    .sort((a, b) => b[1].paise - a[1].paise || a[0].localeCompare(b[0]))
    .map(([method, v]) => ({ method, total: rupees(v.paise), orders: v.n }));
  const hourlyFlow = Object.entries(hours)
    .map(([hour, v]) => ({ hour: Number(hour), orders: v.n, total: rupees(v.paise) }))
    .sort((a, b) => a.hour - b.hour);
  const topItems = Object.entries(items)
    .sort((a, b) => b[1].qty - a[1].qty || b[1].paise - a[1].paise || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([name, v]) => ({ name, qty: v.qty, total: rupees(v.paise) }));
  const m = menuCounts.rows[0];
  const recentOrders = recentRows.rows.map((r) => ({
    id: r.id, bill_no: r.bill_no, customer_name: r.customer_name, grand_total: round2(Number(r.grand_total)),
    payment_method: r.payment_method, created_at: new Date(r.created_at).toISOString(), type: r.type,
  }));

  const rolling = {
    today: todayBlock,
    trend,
    paymentMix,
    topItems,
    hourlyFlow,
    menuSummary: {
      foodItems: m.food_items, alcoholItems: m.alcohol_items, cafeItems: m.cafe_items,
      foodCategories: m.food_categories, alcoholCategories: m.alcohol_categories, cafeCategories: m.cafe_categories,
    },
    recentOrders,
    updatedAt: new Date().toISOString(),
  };
  // UPSERT, not UPDATE.
  //
  // `stats_rolling` holds a single row seeded by 001_init.sql. A bare UPDATE
  // against a missing row does nothing and reports no error, so if that row is
  // ever lost — a partial restore, a hand-run cleanup, a migration replayed on
  // an existing database — the owner's dashboard reads zero for the rest of
  // time while every till keeps working perfectly. There is no symptom to
  // trace back. Recreating the row costs nothing and makes the screen
  // self-healing on the next recompute.
  await pool.query(
    `INSERT INTO stats_rolling (id, today, trend, payment_mix, top_items, hourly_flow, menu_summary, updated_at)
     VALUES ('rolling', $1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (id) DO UPDATE SET
       today = EXCLUDED.today, trend = EXCLUDED.trend, payment_mix = EXCLUDED.payment_mix,
       top_items = EXCLUDED.top_items, hourly_flow = EXCLUDED.hourly_flow,
       menu_summary = EXCLUDED.menu_summary, updated_at = now()`,
    [JSON.stringify(todayBlock), JSON.stringify(trend), JSON.stringify(paymentMix), JSON.stringify(topItems), JSON.stringify(hourlyFlow),
     JSON.stringify({ ...rolling.menuSummary })],
  );
  return rolling;
}

/** Admin-only: recompute is a no-op distinct function here (computeRolling IS
 * a full recompute, unlike the Firestore version's separate rebuild path) —
 * kept as a named export so the callable handler reads the same either way. */
export const rebuildAllStats = computeRolling;
