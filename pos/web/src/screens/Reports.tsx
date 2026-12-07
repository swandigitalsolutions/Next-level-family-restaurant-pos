/**
 * Reports: the GST report over a date range and the day-end (Z) report for
 * one day. Admin, manager and owner; read-only (the server checks the role,
 * reports.ts). The Z report prints on the 80mm roll like a bill.
 */
import { useState } from "react";
import { useQuery } from "../lib/useQuery";
import { saveFile } from "../lib/api";
import { invoiceDate, money, todayKey } from "../lib/format";
import { Button, Card, EmptyState, ErrorNote, Field, Input, Segmented, Spinner } from "../components/ui";
import { PrintArea } from "../components/Receipt";
import { printWhenReady } from "../lib/receipts";
import type { DayEndReport, GstReport } from "../lib/types";
import "./Boards.css";
import "./WaiterActivity.css";

const GROUP_LABEL = { FOOD_CAFE: "Food & cafe", ALCOHOL: "Bar" } as const;
const TYPE_LABEL: Record<string, string> = { FOOD: "Food", ALCOHOL: "Bar", CAFE: "Cafe" };
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}`;

export function ReportsScreen() {
  const [tab, setTab] = useState<"gst" | "day">("gst");
  return (
    <div className="board">
      <header className="board-head">
        <h1>Reports</h1>
        <p>GST for your returns, and the day-end (Z) report. Cancelled bills are not counted as sales.</p>
      </header>
      <Segmented options={[{ value: "gst", label: "GST report" }, { value: "day", label: "Day-end (Z)" }]} value={tab} onChange={setTab} />
      {tab === "gst" ? <GstTab /> : <DayEndTab />}
    </div>
  );
}

function GstTab() {
  const [from, setFrom] = useState(todayKey());
  const [to, setTo] = useState(todayKey());
  const valid = from <= to;
  const { data, error, initial, loading, reload } = useQuery<GstReport>("reports", "gstReport", { from, to }, { enabled: valid });

  function downloadCsv(r: GstReport) {
    const n = (x: number | null) => (x === null ? "" : x.toFixed(2));
    const lines = [
      "Group,GST rate %,Taxable value,CGST,SGST,Total tax",
      ...r.rows.map((x) => [GROUP_LABEL[x.group], x.rate, n(x.taxable), n(x.cgst), n(x.sgst), n(x.tax)].join(",")),
      ["Total", "", n(r.totals.taxable), n(r.totals.cgst), n(r.totals.sgst), n(r.totals.tax)].join(","),
    ];
    saveFile(new Blob([lines.join("\r\n") + "\r\n"], { type: "text/csv" }), `gst-report-${r.from}-to-${r.to}.csv`);
  }

  return (
    <>
      <div className="wact-range">
        <Field label="From">
          <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To" error={valid ? undefined : "The end date is before the start date."} hint="Up to 92 days">
          <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>

      {error && <ErrorNote message={error} onRetry={reload} />}
      {!valid || error ? null : initial || (loading && !data) ? (
        <Spinner label="Loading the GST report" />
      ) : !data || data.rows.length === 0 ? (
        <EmptyState icon="🧾" title="No bills in this period" hint="Settled bills show up here by GST rate." />
      ) : (
        <>
          <Card className="wact-card">
            <div className="wact-scroll">
              <table className="wact-table">
                <caption className="sr-only">GST by rate, {data.from} to {data.to}</caption>
                <thead>
                  <tr>
                    <th scope="col">Bills</th>
                    <th scope="col" className="num">GST rate</th>
                    <th scope="col" className="num">Taxable value</th>
                    <th scope="col" className="num">CGST</th>
                    <th scope="col" className="num">SGST</th>
                    <th scope="col" className="num">Total tax</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={`${r.group}-${r.rate}`}>
                      <th scope="row">{GROUP_LABEL[r.group]}</th>
                      <td className="num">{r.rate}%</td>
                      <td className="num">{money(r.taxable)}</td>
                      <td className="num">{r.cgst === null ? "—" : money(r.cgst)}</td>
                      <td className="num">{r.sgst === null ? "—" : money(r.sgst)}</td>
                      <td className="num">{money(r.tax)}</td>
                    </tr>
                  ))}
                  <tr>
                    <th scope="row">Total ({data.bills} bills)</th>
                    <td />
                    <td className="num"><strong>{money(data.totals.taxable)}</strong></td>
                    <td className="num"><strong>{money(data.totals.cgst)}</strong></td>
                    <td className="num"><strong>{money(data.totals.sgst)}</strong></td>
                    <td className="num"><strong>{money(data.totals.tax)}</strong></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </Card>
          <Button onClick={() => downloadCsv(data)}>Download CSV</Button>
        </>
      )}
    </>
  );
}

function DayEndTab() {
  const [date, setDate] = useState(todayKey());
  const { data, error, initial, loading, reload } = useQuery<DayEndReport>("reports", "dayEnd", { date }, { enabled: date !== "" });

  return (
    <>
      <div className="wact-range">
        <Field label="Date">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>

      {error && <ErrorNote message={error} onRetry={reload} />}
      {error || !date ? null : initial || (loading && !data) || !data ? (
        <Spinner label="Loading the day-end report" />
      ) : data.totals.bills === 0 && data.voided.count === 0 ? (
        <EmptyState icon="🧾" title="No bills on this day" />
      ) : (
        <>
          <Card className="wact-card">
            <div className="wact-scroll">
              <table className="wact-table">
                <caption className="sr-only">Day-end totals for {data.date}</caption>
                <tbody>
                  {summaryRows(data).map(([label, value]) => (
                    <tr key={label}>
                      <th scope="row">{label}</th>
                      <td className="num">{value}</td>
                    </tr>
                  ))}
                  {[...data.by_payment.map((r) => [`Paid by ${r.key}`, r] as const), ...data.by_type.map((r) => [`${TYPE_LABEL[r.key] ?? r.key} bills`, r] as const)].map(([label, r]) => (
                    <tr key={label}>
                      <th scope="row">{label} ({r.bills})</th>
                      <td className="num">{money(r.net)}</td>
                    </tr>
                  ))}
                  <tr>
                    <th scope="row">Cancelled ({data.voided.count})</th>
                    <td className="num">{money(data.voided.amount)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </Card>
          {data.voided.count > 0 && (
            <ul className="wact-entries" aria-label="Cancelled bills">
              {data.voided.bills.map((v) => (
                <li key={v.bill_no}>
                  <span className="num">{v.bill_no}</span>
                  <span className="num">{money(v.grand_total)}</span>
                  <em>{v.reason}{v.voided_by ? ` — ${v.voided_by}` : ""}</em>
                </li>
              ))}
            </ul>
          )}
          <Button variant="primary" onClick={() => void printWhenReady()}>Print Z report</Button>
          <PrintArea receipts={[]}>
            <ZSlip data={data} />
          </PrintArea>
        </>
      )}
    </>
  );
}

function summaryRows(d: DayEndReport): Array<[string, string]> {
  return [
    ["Bills", String(d.totals.bills)],
    ["Gross sales", money(d.totals.gross)],
    ["Discounts", `−${money(d.totals.discount)}`],
    ["Tax", money(d.totals.tax)],
    ["Round off", signed(d.totals.round_off)],
    ["Net sales", money(d.totals.net)],
  ];
}

/** The Z report on the 80mm roll, in the bill's own layout (Receipt.css). */
function ZSlip({ data }: { data: DayEndReport }) {
  const row = (label: string, value: string) => (
    <div className="receipt-row" key={label}>
      <span>{label}</span>
      <span className="num">{value}</span>
    </div>
  );
  return (
    <div className="receipt" aria-hidden="true">
      <header className="receipt-head">
        <strong className="receipt-name">NEXT LEVEL FAMILY RESTAURANT</strong>
        <span className="receipt-kind">DAY-END (Z) REPORT</span>
        <span>{data.date}</span>
        <span className="receipt-small">Printed {invoiceDate(new Date())}</span>
      </header>
      <div className="receipt-items">{summaryRows(data).map(([l, v]) => row(l, v))}</div>
      <div className="receipt-totals">
        {data.by_payment.map((r) => row(`${r.key} (${r.bills})`, money(r.net)))}
        {data.by_type.map((r) => row(`${TYPE_LABEL[r.key] ?? r.key} (${r.bills})`, money(r.net)))}
      </div>
      <div className="receipt-totals">
        {row(`Cancelled (${data.voided.count})`, money(data.voided.amount))}
        {data.voided.bills.map((v) => row(v.bill_no, money(v.grand_total)))}
      </div>
    </div>
  );
}
