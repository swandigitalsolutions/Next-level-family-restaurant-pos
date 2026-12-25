/**
 * Reports: the GST report over a date range and the day-end (Z) report for
 * one day. Admin, manager and owner; read-only (the server checks the role,
 * reports.ts). The Z report prints on the 80mm roll like a bill. The owner
 * also gets the month: totals, GST, day by day, top items, every bill, and
 * its PDF (closed months are saved on the server, never deleted).
 */
import { useState } from "react";
import { useAction, useQuery } from "../lib/useQuery";
import { callable, saveFile } from "../lib/api";
import { useSession } from "../lib/session";
import { dateTime, dayLabel, invoiceDate, money, monthLabel, todayKey, TYPE_LABEL, plural } from "../lib/format";
import { Button, Card, EmptyState, ErrorNote, Field, Input, Segmented, Spinner } from "../components/ui";
import { PrintArea } from "../components/Receipt";
import { printWhenReady } from "../lib/receipts";
import type { DayEndReport, GstReport, MonthlyArchives, MonthReport } from "../lib/types";
import "./Boards.css";
import "./WaiterActivity.css";
import "./Reports.css";

const GROUP_LABEL = { FOOD_CAFE: "Food & cafe", ALCOHOL: "Bar" } as const;
const SOURCE_LABEL: Record<string, string> = { counter: "Counter", cafe: "Cafe", website: "Website", table: "Table" };
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}`;

export function ReportsScreen() {
  const owner = useSession().role === "owner";
  const [tab, setTab] = useState<"gst" | "day" | "month">("gst");
  return (
    <div className="board">
      <header className="board-head">
        <h1>Reports</h1>
        <p>GST for your returns, and the day-end (Z) report. Cancelled bills are not counted as sales.</p>
      </header>
      <Segmented
        options={[{ value: "gst", label: "GST report" }, { value: "day", label: "Day-end (Z)" }, ...(owner ? [{ value: "month" as const, label: "Month" }] : [])]}
        value={tab}
        onChange={setTab}
      />
      {tab === "gst" ? <GstTab /> : tab === "day" ? <DayEndTab /> : <MonthTab />}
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
        <EmptyState title="No bills in this period" hint="Settled bills show up here by GST rate." />
      ) : (
        <>
          <GstTable caption={`GST by rate, ${data.from} to ${data.to}`} rows={data.rows} total={{ label: `Total (${plural(data.bills, "bill")})`, ...data.totals }} />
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
        <EmptyState title="No bills on this day" />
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

function summaryRows(d: Pick<DayEndReport, "totals">): Array<[string, string]> {
  return [
    ["Bills", String(d.totals.bills)],
    ["Gross sales", money(d.totals.gross)],
    ["Discounts", `−${money(d.totals.discount)}`],
    // Shown only on days that had them, so a normal day's report reads as before.
    ...(d.totals.ac_charge ? [["AC Hall Charges", money(d.totals.ac_charge)] as [string, string]] : []),
    ...(d.totals.packing_charge ? [["Packing Charges", money(d.totals.packing_charge)] as [string, string]] : []),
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

function GstTable({ caption, rows, total }: { caption: string; rows: GstReport["rows"]; total?: GstReport["totals"] & { label: string } }) {
  return (
    <Card className="wact-card">
      <div className="wact-scroll">
        <table className="wact-table gst-table">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">Type</th>
              <th scope="col" className="num">GST rate</th>
              <th scope="col" className="num">Taxable value</th>
              <th scope="col" className="num">CGST</th>
              <th scope="col" className="num">SGST</th>
              <th scope="col" className="num">Total tax</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.group}-${r.rate}`}>
                <th scope="row">{GROUP_LABEL[r.group]}</th>
                <td className="num" data-label="GST rate">{r.rate}%</td>
                <td className="num" data-label="Taxable value">{money(r.taxable)}</td>
                <td className="num" data-label="CGST">{r.cgst === null ? "—" : money(r.cgst)}</td>
                <td className="num" data-label="SGST">{r.sgst === null ? "—" : money(r.sgst)}</td>
                <td className="num" data-label="Total tax">{money(r.tax)}</td>
              </tr>
            ))}
            {total && (
              <tr>
                <th scope="row">{total.label}</th>
                <td className="gst-empty" />
                <td className="num" data-label="Taxable value"><strong>{money(total.taxable)}</strong></td>
                <td className="num" data-label="CGST"><strong>{money(total.cgst)}</strong></td>
                <td className="num" data-label="SGST"><strong>{money(total.sgst)}</strong></td>
                <td className="num" data-label="Total tax"><strong>{money(total.tax)}</strong></td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** A simple table: a caption, column heads (the first is the row head), rows. */
function Table({ caption, head, rows }: { caption: string; head: string[]; rows: string[][] }) {
  return (
    <Card className="wact-card">
      <div className="wact-scroll">
        <table className="wact-table" aria-label={caption}>
          <thead>
            <tr>{head.map((h, i) => <th scope="col" key={h} className={i ? "num" : undefined}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map(([first, ...rest]) => (
              <tr key={first}>
                <th scope="row">{first}</th>
                {rest.map((v, i) => <td className="num" key={i}>{v}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function MonthTab() {
  const thisMonth = todayKey().slice(0, 7);
  const [month, setMonth] = useState(thisMonth);
  const [allBills, setAllBills] = useState(false);
  const valid = /^\d{4}-\d{2}$/.test(month) && month <= thisMonth;
  const { data, error, initial, loading, reload } = useQuery<MonthReport>("reports", "monthReport", { month }, { enabled: valid });
  const archives = useQuery<MonthlyArchives>("reports", "monthlyArchives");
  const pdf = useAction();
  const [pdfMonth, setPdfMonth] = useState("");
  const storage = archives.data?.storage;

  async function download(m: string) {
    setPdfMonth(m);
    const r = await pdf.run(() => callable<{ filename: string; pdf_base64: string }>("reports", "monthReportPdf", { month: m }));
    if (r) saveFile(new Blob([Uint8Array.from(atob(r.pdf_base64), (c) => c.charCodeAt(0))], { type: "application/pdf" }), r.filename);
  }

  return (
    <>
      {storage?.warn && (
        <ErrorNote message={`The database is at ${storage.used_mb} MB of ${storage.limit_mb} MB. Saved reports are never deleted, so ask for more space soon.`} />
      )}
      <div className="wact-range">
        <Field label="Month" error={valid ? undefined : "Pick this month or an earlier one."}>
          <Input type="month" value={month} max={thisMonth} onChange={(e) => { setMonth(e.target.value); setAllBills(false); }} />
        </Field>
      </div>

      {error && <ErrorNote message={error} onRetry={reload} />}
      {pdf.error && <ErrorNote message={pdf.error} />}
      {!valid || error ? null : initial || (loading && !data) || !data ? (
        <Spinner label="Loading the month" />
      ) : data.totals.bills === 0 && !data.owner_account?.bills ? (
        <EmptyState title="No bills in this month" hint="Settled bills show up here." />
      ) : (
        <>
          <Table
            caption={`Month totals, ${data.month}`}
            head={["Month", "Amount"]}
            rows={[
              ...summaryRows(data),
              ["CGST", money(data.totals.cgst)],
              ["SGST", money(data.totals.sgst)],
              ...data.by_payment.map((r) => [`Paid by ${r.key} (${r.bills})`, money(r.net)]),
              // #76: given on the owner's account — a value, not a sale.
              ...(data.owner_account?.bills ? [["Owner's account, not charged (not in sales)", `${plural(data.owner_account.bills, "bill")}, ${money(data.owner_account.value)}`]] : []),
              ...(data.cancelled?.bills ? [["Cancelled bills (not in sales)", `${plural(data.cancelled.bills, "bill")}, ${money(data.cancelled.value)}`]] : []),
            ]}
          />
          <GstTable caption={`GST by rate, ${data.month}`} rows={data.gst} />
          <Table caption="Day by day" head={["Day", "Bills", "Tax", "Net sales"]} rows={data.by_day.map((d) => [dayLabel(d.date), String(d.bills), money(d.tax), money(d.net)])} />
          <Table caption="Top items" head={["Item", "Qty", "Amount"]} rows={data.top_items.map((t) => [t.name, String(t.qty), money(t.amount)])} />
          {!!data.owner_bills?.length && (<>
            <h2 className="rep-saved-title">Owner&apos;s account (not charged): {plural(data.owner_account?.bills ?? 0, "bill")}, {money(data.owner_account?.value ?? 0)}</h2>
            <Table caption="Owner's account bills (not charged)" head={["Day", "Bill", "Value", "Settled by"]}
              rows={data.owner_bills.map((b) => [dayLabel(b.date), b.bill_no, b.cancelled ? `Cancelled (${money(b.value)})` : money(b.value), b.settled_by])} />
          </>)}
          {allBills ? (
            <Table
              caption={data.bills_capped ? `All bills (the first ${data.bills.length.toLocaleString("en-IN")} only)` : "All bills"}
              head={["Bill", "Time", "Where", "Paid by", "Amount"]}
              rows={data.bills.map((b) => [b.bill_no, dateTime(b.created_at), b.table_no ? `Table ${b.table_no}` : SOURCE_LABEL[b.source] ?? b.source, b.payment_method ?? "—", money(b.grand_total)])}
            />
          ) : (
            <Button onClick={() => setAllBills(true)}>{data.bills_capped ? "Show the first" : "Show all"} {plural(data.bills.length, "bill")}</Button>
          )}
          <Button variant="primary" disabled={pdf.busy} onClick={() => void download(data.month)}>
            {pdf.busy && pdfMonth === data.month ? "Preparing the PDF…" : "Download PDF"}
          </Button>
        </>
      )}

      {archives.data && archives.data.months.length > 0 && (
        <section aria-label="Saved month reports">
          <h2 className="rep-saved-title">Saved month reports</h2>
          <ul className="rep-saved">
            {archives.data.months.map((m) => (
              <li key={m.month}>
                <span>{monthLabel(m.month)}</span>
                <Button disabled={pdf.busy} aria-label={`Download ${monthLabel(m.month)}`} onClick={() => void download(m.month)}>
                  {pdf.busy && pdfMonth === m.month ? "Preparing…" : "Download PDF"}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
