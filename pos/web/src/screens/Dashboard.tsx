/**
 * The owner's dashboard. Read-only for everyone, by design — there is not a
 * single write control on this screen.
 *
 * Ordered by what the owner actually asks: how much today, split by which
 * till, how are we paying, how does this week look, when are the peaks, what
 * is selling.
 */
import { useCallback, useState, type ReactNode } from "react";
import { useQuery } from "../lib/useQuery";
import { useRealtime, useSession } from "../lib/session";
import { money, titleCase, plural, shortDay } from "../lib/format";
import { Card, ErrorNote, Spinner, EmptyState, Segmented } from "../components/ui";
import type { DashboardStats, DashKpis, DashRange, OwnerDash } from "../lib/types";
import "./Dashboard.css";

/* Three tills, three hues that stay distinguishable in both themes. --ink was
   near-black, which vanished against a dark background. */
const TILL_COLORS: Record<string, string> = {
  Food: "var(--accent)",
  Bar: "var(--text-soft)",
  Cafe: "var(--warn)",
};

/** B14: where a bill without a table was sold. */
const PLACE: Record<string, string> = { counter: "Counter (direct sale)", cafe: "Cafe", website: "Website" };

export function DashboardScreen() {
  return useSession().role === "billing" ? <TillSummary /> : <OwnerDashboard />;
}

/** Billing's own till summary: today only, from the live stats. */
function TillSummary() {
  const { data, error, initial, reload } = useQuery<DashboardStats>("queries", "dashboard");
  const hasBar = useSession().user?.has_bar !== false;

  // Any settled bill changes these numbers; refresh quietly rather than
  // making the owner pull to refresh.
  useRealtime(useCallback(() => reload(), [reload]));

  if (error) return <ErrorNote message={error} onRetry={reload} />;
  if (initial || !data) return <Spinner label="Loading today" />;

  const tills = [
    { label: "Food", value: data.food_sales_today, bills: data.food_bills_today },
    { label: "Bar", value: data.alcohol_sales_today, bills: data.alcohol_bills_today },
    { label: "Cafe", value: data.cafe_sales_today, bills: data.cafe_bills_today },
  ].filter((t) => hasBar || t.label !== "Bar" || t.bills > 0); // M6
  const tillTotal = tills.reduce((a, t) => a + t.value, 0) || 1;
  const avgBill = data.total_bills_today ? data.total_sales_today / data.total_bills_today : 0;

  const trend = (data.trend ?? []).map((t) => ({
    label: String(t.date ?? t.day ?? ""),
    value: Number(t.total ?? t.sales ?? 0),
  }));
  const trendMax = Math.max(1, ...trend.map((t) => t.value));

  const hourly = (data.hourly_flow ?? []).map((h) => ({
    hour: Number(h.hour ?? 0),
    value: Number(h.total ?? h.sales ?? h.count ?? 0),
  }));
  const hourlyMax = Math.max(1, ...hourly.map((h) => h.value));

  const mixTotal = (data.payment_mix ?? []).reduce((a, m) => a + Number(m.total ?? 0), 0) || 1;

  return (
    <div className="dash">
      <h1 className="sr-only">Dashboard</h1>
      <section className="dash-tiles stagger">
        <Card className="dash-tile is-lead">
          <span className="dash-tile-label">Sales today</span>
          <strong className="num">{money(data.total_sales_today)}</strong>
        </Card>
        <Card className="dash-tile">
          <span className="dash-tile-label">Bills</span>
          <strong className="num">{data.total_bills_today}</strong>
        </Card>
        <Card className="dash-tile">
          <span className="dash-tile-label">Average bill</span>
          <strong className="num">{money(avgBill)}</strong>
        </Card>
      </section>

      <Card>
        <h2 className="dash-h">Where it came from</h2>
        <div className="dash-split" role="img" aria-label="Sales split by till">
          {tills.filter((t) => t.value > 0).map((t) => ( // B4: ₹0 leaves the grey track, no sliver
            <span
              key={t.label}
              style={{ width: `${(t.value / tillTotal) * 100}%`, background: TILL_COLORS[t.label] }}
              title={`${t.label} ${money(t.value)}`}
            />
          ))}
        </div>
        <ul className="dash-legend">
          {tills.map((t) => (
            <li key={t.label}>
              <i style={{ background: TILL_COLORS[t.label] }} aria-hidden="true" />
              <span>{t.label}</span>
              <strong className="num">{money(t.value)}</strong>
              <em className="num">{plural(t.bills, "bill")}</em>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <h2 className="dash-h">How they paid</h2>
        {data.payment_mix?.length ? (
          <ul className="dash-bars">
            {data.payment_mix.map((m) => (
              <li key={m.method}>
                <span className="dash-bar-label">{titleCase(m.method)}</span>
                <span className="dash-bar-track">
                  <span className="dash-bar-fill" style={{ width: `${(Number(m.total) / mixTotal) * 100}%` }} />
                </span>
                <strong className="num">{money(Number(m.total))}</strong>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="No payments yet today" />
        )}
      </Card>

      <Card>
        <h2 className="dash-h">Last 7 days</h2>
        {trend.length ? (
          <div className="dash-chart" role="img" aria-label="Daily sales, last 7 days">
            {trend.map((t) => (
              <span key={t.label} className="dash-chart-col" title={`${shortDay(t.label)}: ${money(t.value)}`}>
                <span className="dash-chart-bar" style={{ height: `${Math.max(3, (t.value / trendMax) * 100)}%` }} />
                <em>{shortDay(t.label)}</em>
              </span>
            ))}
          </div>
        ) : (
          <EmptyState title="Not enough history yet" hint="This fills in as the week goes on." />
        )}
      </Card>

      <Card>
        <h2 className="dash-h">Busiest hours today</h2>
        {hourly.length ? (
          <div className="dash-chart is-hours" role="img" aria-label="Sales by hour">
            {hourly.map((h) => (
              <span key={h.hour} className="dash-chart-col" title={`${h.hour}:00 — ${money(h.value)}`}>
                <span className="dash-chart-bar is-hour" style={{ height: `${Math.max(3, (h.value / hourlyMax) * 100)}%` }} />
                <em>{h.hour}</em>
              </span>
            ))}
          </div>
        ) : (
          <EmptyState title="Quiet so far" hint="Peaks appear once service starts." />
        )}
      </Card>

      <Card>
        <h2 className="dash-h">Top items today</h2>
        {data.top_items?.length ? (
          <ol className="dash-top">
            {data.top_items.slice(0, 8).map((it, i) => (
              <li key={`${it.name}-${i}`}>
                <span className="dash-top-rank num">{i + 1}</span>
                <span className="dash-top-name">{it.name}</span>
                <span className="dash-top-qty num">{it.qty}×</span>
                <strong className="num">{money(Number(it.revenue ?? it.total ?? 0))}</strong>
              </li>
            ))}
          </ol>
        ) : (
          <EmptyState title="Nothing sold yet today" hint="The kitchen has not sent anything out." />
        )}
      </Card>
    </div>
  );
}

/* ── #80 owner dashboard ─────────────────────────────────────────────────
   Owner: any range. Admin and manager: today (the server enforces both and
   leaves the trend and item analysis out for them). Every figure comes from
   the reports' own sums. Charts are single-series, accent only, each bar
   labelled with its value. */

const RANGES: Array<{ value: DashRange; label: string }> = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "month", label: "This month" },
];
const NONE = "No sales in this period";
const TYPE_LABEL: Record<string, string> = { FOOD: "Food", ALCOHOL: "Bar", CAFE: "Cafe" };
/** ₹1,23,456 — paise only when there are any. */
const rs = (n: number) => money(n).replace(/\.00$/, "");
const hourLabel = (h: number) => `${h % 12 || 12} ${h < 12 ? "am" : "pm"}`;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

function OwnerDashboard() {
  const { user, role } = useSession();
  const owner = role === "owner";
  const hasBar = user?.has_bar !== false;
  const [range, setRange] = useState<DashRange>("today");
  const { data, error, initial, loading, reload } = useQuery<OwnerDash>("reports", "ownerDashboard", { range });
  useRealtime(useCallback(() => reload(), [reload]));

  if (error) return <ErrorNote message={error} onRetry={reload} />;
  if (initial || !data) return <Spinner label="Loading the dashboard" />;

  const { now, prev, week_ago } = data.kpis;
  const vsPrev = data.range === "today" ? "yesterday" : `previous ${days(data.from, data.to)} days`;
  const weekday = new Date(data.to).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  const cmp = (pick: (k: DashKpis) => number, good = true) => [
    { before: pick(prev), label: vsPrev, good },
    ...(week_ago ? [{ before: pick(week_ago), label: `last ${weekday}`, good }] : []),
  ];
  const types = hasBar ? ["FOOD", "ALCOHOL", "CAFE"] : ["FOOD", "CAFE"];
  const split = types.map((key) => ({ key, label: TYPE_LABEL[key], value: data.by_type.find((t) => t.key === key)?.net ?? 0 }));
  const peak = Math.max(0, ...data.by_hour.map((h) => h.net));

  return (
    <div className="dash is-owner" aria-busy={loading}>
      <h1 className="sr-only">Dashboard</h1>
      <header className="dash-head">
        <p className="dash-period">
          {data.range === "today" ? `Today, ${shortDay(data.to)}` : `${shortDay(data.from)} – ${shortDay(data.to)}`}
        </p>
        {owner && <Segmented options={RANGES} value={range} onChange={setRange} />}
      </header>

      <div className="dash-kpis stagger">
        <Kpi lead label="Net sales" value={rs(now.net)} now={now.net} cmp={cmp((k) => k.net)} />
        <Kpi label="Bills" value={String(now.bills)} now={now.bills} cmp={cmp((k) => k.bills)} />
        <Kpi label="Average bill" value={rs(now.avg)} now={now.avg} cmp={cmp((k) => k.avg)} />
        <Kpi label="Discounts" value={rs(now.discount)} now={now.discount} cmp={cmp((k) => k.discount, false)} />
        <Kpi label="Cancelled bills" value={String(now.voids)} sub={rs(now.voided)} now={now.voids} cmp={cmp((k) => k.voids, false)} />
        {data.owner_account && ( // #76: given, not sold — never part of net sales
          <Kpi label="Owner's account" value={rs(data.owner_account.value)} sub={`${plural(data.owner_account.bills, "bill")} · not charged`} now={0} cmp={[]} />
        )}
      </div>

      <div className="dash-grid">
        {owner && data.trend && <Panel title="Last 30 days" wide><Trend points={data.trend} /></Panel>}
        <Panel title="Sales by hour">
          <Bars rows={data.by_hour.map((h) => ({ key: String(h.hour), label: hourLabel(h.hour), value: h.net, note: h.net === peak && peak > 0 ? "Peak" : undefined }))} />
        </Panel>
        <Panel title={hasBar ? "Food, Bar and Cafe" : "Food and Cafe"}>
          <Bars rows={split} />
        </Panel>
        <Panel title="How they paid">
          <Bars rows={data.by_payment.map((p) => ({ key: p.key, label: p.key, value: p.net, note: plural(p.bills, "bill") }))} />
        </Panel>
        <Panel title="Tables by sales">
          <Bars rows={data.tables.map((t) => ({ key: t.table_no ?? `~${t.source}`, label: t.table_no ? `Table ${t.table_no}` : PLACE[t.source ?? ""] ?? "Counter (direct sale)", value: t.net, note: plural(t.bills, "bill") }))} />
        </Panel>
        {owner && data.top_items && (
          <Panel title="Top 10 items">
            <Bars rows={data.top_items.map((i) => ({ key: i.name, label: i.name, value: i.amount, note: `${i.qty} sold` }))} />
          </Panel>
        )}
        {owner && data.range !== "today" && data.slow_items && ( // on Today it is only a list of 0-sold items
          <Panel title="Slow movers">
            {data.slow_items.length ? (
              <ol className="dash-slow">
                {data.slow_items.map((i) => (
                  <li key={i.name}><span>{i.name}</span><em className="num">{i.qty} sold</em></li>
                ))}
              </ol>
            ) : <p className="dash-none">Nothing on the menu yet</p>}
          </Panel>
        )}
      </div>
    </div>
  );
}

function Panel({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={`ui-card dash-panel${wide ? " is-wide" : ""}`}>
      <h2 className="dash-h">{title}</h2>
      {children}
    </section>
  );
}

/** One KPI with its change against each comparison; `good` says whether up is good news. */
function Kpi({ label, value, sub, now, cmp, lead }: {
  label: string; value: string; sub?: string; now: number; lead?: boolean;
  cmp: Array<{ before: number; label: string; good: boolean }>;
}) {
  return (
    <Card className={`dash-tile${lead ? " is-lead" : ""}`}>
      <span className="dash-tile-label">{label}</span>
      <strong className="num">{value}</strong>
      {sub && <span className="dash-tile-sub num">{sub}</span>}
      {cmp.map(({ before, label: vs, good }) => {
        if (!before) return <span key={vs} className="dash-delta">— vs {vs}</span>; // nothing to compare with
        const pct = Math.round(((now - before) / before) * 100);
        const tone = pct === 0 ? "" : (pct > 0) === good ? " is-up" : " is-down";
        return <span key={vs} className={`dash-delta${tone}`}>{`${pct > 0 ? "+" : ""}${pct}% vs ${vs}`}</span>;
      })}
    </Card>
  );
}

/** Labelled horizontal bars: every value printed, so the list is its own table. */
function Bars({ rows }: { rows: Array<{ key: string; label: string; value: number; note?: string }> }) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  return (
    <>
      {rows.length > 0 && (
        <ul className="dash-bars">
          {rows.map((r) => (
            <li key={r.key}>
              <span className="dash-bar-label" title={r.label}>{r.label}{r.note && <em>{r.note}</em>}</span>
              <span className="dash-bar-track" aria-hidden="true">
                <span className="dash-bar-fill" style={{ width: `${max ? (r.value / max) * 100 : 0}%` }} />
              </span>
              <strong className="num">{rs(r.value)}</strong>
            </li>
          ))}
        </ul>
      )}
      {!max && <p className="dash-none">{NONE}</p>}
    </>
  );
}

/** The 30-day line: hover a day for its figure; a hidden table carries every value. */
function Trend({ points }: { points: Array<{ date: string; net: number }> }) {
  const max = Math.max(0, ...points.map((p) => p.net));
  if (!max) return <p className="dash-none">{NONE}</p>;
  const W = 600, H = 140, step = W / Math.max(1, points.length - 1);
  const xy = points.map((p, i) => `${(i * step).toFixed(1)},${(H - 4 - (p.net / max) * (H - 12)).toFixed(1)}`);
  const best = points.find((p) => p.net === max)!;
  const first = shortDay(points[0].date), last = shortDay(points[points.length - 1].date);
  return (
    <figure className="dash-trend">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img"
        aria-label={`Daily net sales, ${first} to ${last}. Best day ${shortDay(best.date)}, ${rs(best.net)}.`}>
        <polygon className="dash-trend-area" points={`0,${H} ${xy.join(" ")} ${W},${H}`} />
        <polyline className="dash-trend-line" points={xy.join(" ")} vectorEffect="non-scaling-stroke" />
        {points.map((p, i) => (
          <rect key={p.date} x={i * step - step / 2} y={0} width={step} height={H} className="dash-trend-hit">
            <title>{`${shortDay(p.date)}: ${rs(p.net)}`}</title>
          </rect>
        ))}
      </svg>
      <figcaption className="dash-trend-axis">
        <span>{first}</span>
        <strong>Best day: {shortDay(best.date)}, {rs(best.net)}</strong>
        <span>{last}</span>
      </figcaption>
      <table className="sr-only">
        <thead><tr><th>Day</th><th>Sales</th></tr></thead>
        <tbody>{points.map((p) => <tr key={p.date}><td>{shortDay(p.date)}</td><td>{rs(p.net)}</td></tr>)}</tbody>
      </table>
    </figure>
  );
}
