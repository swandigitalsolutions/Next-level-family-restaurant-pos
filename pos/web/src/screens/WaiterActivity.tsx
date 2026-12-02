/**
 * Waiter activity (FEAT-W, W-UI-05): how many orders each waiter placed,
 * and how many were accepted, rejected or cancelled, over a date range, with
 * the waiter_order entries behind them. Admin, manager and owner; read-only.
 * This is not the audit log - the manager still cannot read that.
 */
import { useState } from "react";
import { useQuery } from "../lib/useQuery";
import { dateTime, todayKey } from "../lib/format";
import { Card, EmptyState, ErrorNote, Field, Input, Spinner } from "../components/ui";
import type { WaiterActivity } from "../lib/types";
import "./Boards.css";
import "./WaiterActivity.css";

const ACTION_LABEL: Record<string, string> = {
  "waiter_order.create": "Placed",
  "waiter_order.resubmit": "Resubmitted",
  "waiter_order.cancel": "Cancelled (pending)",
};

export function WaiterActivityScreen() {
  const [from, setFrom] = useState(todayKey());
  const [to, setTo] = useState(todayKey());
  const valid = from <= to;
  const { data, error, initial, loading, reload } = useQuery<WaiterActivity>("queries", "waiterActivity", { from, to }, { enabled: valid });

  return (
    <div className="board">
      <header className="board-head">
        <h1>Waiter activity</h1>
        <p>Orders taken on the waiter tablets, by waiter.</p>
      </header>

      <div className="wact-range">
        <Field label="From">
          <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To" error={valid ? undefined : "The end date is before the start date."}>
          <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>

      {error && <ErrorNote message={error} onRetry={reload} />}
      {!valid ? null : initial || (loading && !data) ? (
        <Spinner label="Loading waiter activity" />
      ) : !data || data.waiters.length === 0 ? (
        <EmptyState icon="🧑‍🍳" title="No waiter orders in this period" hint="Orders placed on the waiter tablet show up here." />
      ) : (
        <>
          <Card className="wact-card">
            <div className="wact-scroll">
              <table className="wact-table">
                <caption className="sr-only">Orders per waiter, {data.from} to {data.to}</caption>
                <thead>
                  <tr>
                    <th scope="col">Waiter</th>
                    <th scope="col" className="num">Orders</th>
                    <th scope="col" className="num">Accepted</th>
                    <th scope="col" className="num">Rejected</th>
                    <th scope="col" className="num">Cancelled</th>
                    <th scope="col" className="num">Pending</th>
                  </tr>
                </thead>
                <tbody>
                  {data.waiters.map((w) => (
                    <tr key={w.uid}>
                      <th scope="row">{w.full_name || w.username} <span className="wact-user">@{w.username}</span></th>
                      <td className="num">{w.orders}</td>
                      <td className="num">{w.accepted}</td>
                      <td className="num">{w.rejected}</td>
                      <td className="num">{w.cancelled}</td>
                      <td className="num">{w.pending}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <h2 className="wact-sub">What happened</h2>
          <ul className="wact-entries">
            {data.entries.map((e) => (
              <li key={e.id}>
                <span className="wact-when">{dateTime(e.created_at)}</span>
                <span>
                  <strong>{e.actor_username ?? "—"}</strong> · {ACTION_LABEL[e.action] ?? e.action}
                  {typeof e.details?.order_no === "string" && <> · <span className="num">{e.details.order_no}</span></>}
                  {typeof e.details?.table_no === "string" && <> · Table {e.details.table_no}</>}
                  {typeof e.details?.reason === "string" && <em> — {e.details.reason}</em>}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
