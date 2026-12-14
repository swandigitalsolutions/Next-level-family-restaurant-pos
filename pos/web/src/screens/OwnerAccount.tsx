/**
 * #76: the owner's account — bills a manager or admin settled as "not
 * charged" (food for the owner, their family or guests). Each keeps its items
 * at full price, so the owner sees what was given, by whom and when; none of
 * it is in sales. Opening this list marks them seen (the badge clears).
 */
import { useState } from "react";
import { useQuery } from "../lib/useQuery";
import { money, plural, dayLabel, todayKey } from "../lib/format";
import { Card, EmptyState, ErrorNote, Field, Input, Spinner } from "../components/ui";
import type { OwnerAccountBill } from "../lib/types";
import "./OwnerAccount.css";

export function OwnerAccountScreen() {
  const thisMonth = todayKey().slice(0, 7);
  const [month, setMonth] = useState(thisMonth);
  const valid = /^\d{4}-\d{2}$/.test(month) && month <= thisMonth;
  const { data, error, initial, reload } = useQuery<{ month: string; bills: OwnerAccountBill[]; total: { bills: number; value: number } }>(
    "reports", "ownerAccount", { month }, { enabled: valid });

  return (
    <div className="oacc">
      <header className="board-head">
        <h1>Owner&apos;s account</h1>
        <p>Bills settled to you, not charged. Their value is not in sales.</p>
      </header>
      <Field label="Month" error={valid ? undefined : "Pick this month or an earlier one."}>
        <Input type="month" value={month} max={thisMonth} onChange={(e) => setMonth(e.target.value)} />
      </Field>
      {error ? <ErrorNote message={error} onRetry={reload} />
        : !valid ? null
        : initial || !data ? <Spinner label="Loading" />
        : !data.bills.length ? <EmptyState title="Nothing on the owner's account this month" hint="A manager's no-charge bills show up here." />
        : (
          <>
            <p className="oacc-total num">{plural(data.total.bills, "bill")} · {money(data.total.value)} not charged</p>
            <ul className="oacc-list">
              {data.bills.map((b) => (
                <li key={b.id}>
                  <Card className="oacc-bill">
                    <div className="oacc-top">
                      <strong>{b.bill_no}</strong>
                      <strong className="num">{b.cancelled ? <s>{money(b.value)}</s> : money(b.value)}</strong>
                    </div>
                    <p className="oacc-items">{b.items.map((i) => `${i.itemName} × ${i.qty}`).join(", ")}</p>
                    <p className="oacc-meta">{dayLabel(b.date)} · settled by {b.settled_by}</p>
                    {b.note && <p className="oacc-note">“{b.note}”</p>}
                    {b.cancelled && <p className="oacc-cancelled">Cancelled by {b.cancelled.by}: {b.cancelled.reason}. Not counted.</p>}
                  </Card>
                </li>
              ))}
            </ul>
          </>
        )}
    </div>
  );
}
