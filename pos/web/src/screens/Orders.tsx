/**
 * Bill history.
 *
 * There is no edit and no delete here, and there never will be: bills are
 * immutable, enforced by the database itself (`REVOKE UPDATE, DELETE` in
 * 002_privileges.sql). Drawing those controls would only produce an error.
 * A correction is a new, corrective bill — not an edit.
 *
 * Cancelling is the one exception, and it is not an edit either. A till has
 * to be able to take a wrong bill off the day's takings — rung against the
 * wrong table, charged twice — so `billing.voidBill` writes the cancellation
 * as its own permanent record and the bill row is never touched. Cancelled
 * bills stay in this list, marked, because a gap in the bill numbers with no
 * explanation is worse than a struck-through line. Manager and above only.
 */
import { useState } from "react";
import { useQuery, useAction } from "../lib/useQuery";
import { callable, downloadReport } from "../lib/api";
import { useSession } from "../lib/session";
import { money, dateTime, todayKey, TYPE_LABEL, plural, payLabel } from "../lib/format";
import { Card, EmptyState, ErrorNote, Input, Pill, Segmented, Sheet, Spinner, Button, Field } from "../components/ui";
import { PrintArea, type ReceiptData } from "../components/Receipt";
import type { Bill, OrderSummary } from "../lib/types";
import { billToReceipt, printWhenReady } from "../lib/receipts";
import "./Orders.css";

/** Every print from history is a copy of a bill already handed over. */
const toReceipt = (bill: Bill): ReceiptData => billToReceipt(bill, { reprint: true });

type TypeFilter = "all" | "FOOD" | "ALCOHOL" | "CAFE";

/** queries.listOrders. `summary` covers the whole day and is present only
 * when a date is chosen; `next_cursor` fetches the next (older) page. */
interface OrdersPage {
  orders: OrderSummary[];
  has_more?: boolean;
  next_cursor?: string | null;
  summary?: { bills: number; voided: number; gross: number } | null;
}

export function OrdersScreen() {
  const [type, setType] = useState<TypeFilter>("all");
  const [date, setDate] = useState(todayKey());
  const [search, setSearch] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [toPrint, setToPrint] = useState<ReceiptData[]>([]);
  const [voidFor, setVoidFor] = useState<Bill | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const voidAction = useAction();
  const exportAction = useAction();
  const { role, user } = useSession();
  const mayVoid = role === "admin" || role === "manager";

  const filters = { type, date: date || "", search: search.trim() };
  const filterKey = JSON.stringify(filters);
  const list = useQuery<OrdersPage>("queries", "listOrders", { ...filters, limit: 100 });
  const detail = useQuery<Bill>("queries", "getBill", { id: openId }, { enabled: !!openId });

  /* Older pages, fetched with the server's cursor. Kept per filter, so
     changing the filters starts again from the first page. */
  const [more, setMore] = useState<{ key: string; orders: OrderSummary[]; cursor: string | null }>({ key: "", orders: [], cursor: null });
  const moreAction = useAction();
  const extra = more.key === filterKey ? more : { key: filterKey, orders: [], cursor: null };
  const orders = [...(list.data?.orders ?? []), ...extra.orders];
  // B5: nothing filtered and nothing sold yet: not a "no match", nothing to clear.
  const emptyToday = !list.initial && orders.length === 0 && date === todayKey() && !search.trim() && type === "all";
  const nextCursor = extra.orders.length ? extra.cursor : (list.data?.next_cursor ?? null);
  async function loadMore() {
    if (!nextCursor) return;
    const page = await moreAction.run(() => callable<OrdersPage>("queries", "listOrders", { ...filters, limit: 100, cursor: nextCursor }));
    if (page) setMore({ key: filterKey, orders: [...extra.orders, ...page.orders], cursor: page.next_cursor ?? null });
  }

  /* Cancelled bills stay in the list, but not in the takings. For a day, the
     figures come from the server over the WHOLE day: summing the bills on
     screen showed only the latest 100 as the day's takings on any busy day.
     Without a date there is no day total, only what is shown. */
  const summary = list.data?.summary ?? null;
  const shownGross = orders.reduce((a, o) => a + (o.voided ? 0 : o.grand_total), 0);
  const shownVoided = orders.filter((o) => o.voided).length;
  const gross = summary ? summary.gross : shownGross;
  const summaryText = summary
    ? `${plural(summary.bills, "bill")}${summary.voided > 0 ? ` · ${summary.voided} cancelled, not counted` : ""}`
    : `${plural(orders.length, "bill")} shown${shownVoided > 0 ? ` · ${shownVoided} cancelled, not counted` : ""}`;

  return (
    <div className="orders">
      <header className="board-head">
        <h1>Bill history</h1>
        <p>Every settled bill. Bills cannot be edited or deleted — a correction is a new bill.</p>
      </header>

      <Segmented
        value={type}
        onChange={setType}
        options={[
          { value: "all" as const, label: "All" },
          { value: "FOOD" as const, label: "Food" },
          { value: "ALCOHOL" as const, label: "Bar" },
          { value: "CAFE" as const, label: "Cafe" },
        ].filter((o) => o.value !== "ALCOHOL" || user?.has_bar !== false)}
      />

      <div className="orders-filters">
        <Field label="Date">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Search bill no, name or phone">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. FOOD-000123" />
        </Field>
      </div>

      <Card className="orders-summary">
        <div>
          <span>{summaryText}</span>
          <strong className="num">{money(gross)}</strong>
        </div>
        {date && !emptyToday && (
          <Button onClick={() => setDate("")} variant="ghost">
            Clear date
          </Button>
        )}
        {/* The sales book for the accountant: exactly what the filters show
            (till and day). It existed only as an API, so nobody could use it. */}
        {mayVoid && (
          <Button onClick={() => exportAction.run(() => downloadReport({ type: type.toLowerCase(), from: date, to: date }))} disabled={exportAction.busy || !orders.length} title={orders.length ? undefined : "No bills to export"}>
            {exportAction.busy ? "Exporting…" : "Export CSV"}
          </Button>
        )}
      </Card>

      {exportAction.error && <ErrorNote message={exportAction.error} />}
      {list.error && <ErrorNote message={list.error} onRetry={list.reload} />}

      {list.initial ? (
        <Spinner label="Loading bills" />
      ) : orders.length === 0 ? (
        emptyToday ? <EmptyState title="No bills yet today" hint="Settled bills show up here." />
          : <EmptyState title="No bills match" hint="Try clearing the date or the search." />
      ) : (
        <ul className="orders-list stagger">
          {orders.map((o) => (
            <li key={o.id}>
              <button type="button" onClick={() => setOpenId(o.id)} className={o.voided ? "is-voided" : undefined}>
                <span className="orders-no">{o.bill_no}</span>
                <span className="orders-mid">
                  <Pill tone={o.type === "ALCOHOL" ? "danger" : o.type === "CAFE" ? "warn" : "neutral"}>{TYPE_LABEL[o.type] ?? o.type}</Pill>
                  {o.voided && <Pill tone="danger">Cancelled</Pill>}
                  <em>{o.customer_name && o.customer_name !== "-" ? o.customer_name : "Walk-in"}</em>
                </span>
                <span className="orders-when">{dateTime(o.created_at)}</span>
                <strong className="num">{money(o.grand_total)}</strong>
              </button>
            </li>
          ))}
        </ul>
      )}

      {moreAction.error && <ErrorNote message={moreAction.error} />}
      {!list.initial && nextCursor && (
        <div className="orders-more">
          <Button onClick={loadMore} disabled={moreAction.busy}>
            {moreAction.busy ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}

      <Sheet
        open={openId !== null}
        onClose={() => setOpenId(null)}
        title={detail.data?.bill_no ?? "Bill"}
        subtitle={detail.data ? `${TYPE_LABEL[detail.data.type] ?? detail.data.type} · ${dateTime(detail.data.created_at)}` : undefined}
        footer={
          <>
            {mayVoid && detail.data?.month_closed && !detail.data.voided && (
              <p className="orders-closed">Month closed — this bill can't be cancelled.</p>
            )}
            {mayVoid && detail.data && !detail.data.voided && !detail.data.month_closed && (
              <Button
                onClick={() => {
                  setVoidReason("");
                  voidAction.clearError();
                  setVoidFor(detail.data!);
                }}
              >
                Cancel bill
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!detail.data}
              onClick={() => {
                if (!detail.data) return;
                setToPrint([toReceipt(detail.data)]);
                void printWhenReady();
              }}
            >
              Print receipt
            </Button>
          </>
        }
      >
        {detail.loading && !detail.data ? (
          <Spinner label="Loading bill" />
        ) : detail.data ? (
          <>
            <p className="orders-customer">
              {detail.data.customer_name !== "-" ? detail.data.customer_name : "Walk-in"}
              {detail.data.customer_phone !== "-" ? ` · ${detail.data.customer_phone}` : ""}
            </p>
            {detail.data.website_order_no && <p className="orders-customer">Website order {detail.data.website_order_no}</p>}

            <ul className="orders-lines">
              {detail.data.items.map((line, i) => (
                <li key={`${line.item_name}-${i}`}>
                  <span className="num">{line.qty}×</span>
                  <span>
                    {line.item_name}
                    {line.bottle_size ? ` (${line.bottle_size})` : ""}
                  </span>
                  <strong className="num">{money(line.line_total)}</strong>
                </li>
              ))}
            </ul>

            <dl className="till-totals">
              <dt>Subtotal</dt>
              <dd className="num">{money(detail.data.subtotal)}</dd>
              {detail.data.discount > 0 && (
                <>
                  <dt>Discount</dt>
                  <dd className="num">−{money(detail.data.discount)}</dd>
                </>
              )}
              {!!detail.data.ac_charge && (
                <>
                  <dt>AC Hall Charges</dt>
                  <dd className="num">{money(detail.data.ac_charge)}</dd>
                </>
              )}
              {!!detail.data.packing_charge && (
                <>
                  <dt>Packing Charges</dt>
                  <dd className="num">{money(detail.data.packing_charge)}</dd>
                </>
              )}
              {detail.data.tax > 0 && (
                <>
                  <dt>Tax</dt>
                  <dd className="num">{money(detail.data.tax)}</dd>
                </>
              )}
              {!!detail.data.round_off && (
                <>
                  <dt>Round off</dt>
                  <dd className="num">{detail.data.round_off > 0 ? "+" : "−"}{money(Math.abs(detail.data.round_off))}</dd>
                </>
              )}
              <dt className="is-total">Total</dt>
              <dd className="is-total num">{money(detail.data.grand_total)}</dd>
            </dl>

            {detail.data.voided ? (
              <ErrorNote
                message={`Cancelled${detail.data.voided_by ? ` by ${detail.data.voided_by}` : ""}${
                  detail.data.voided_at ? ` on ${dateTime(detail.data.voided_at)}` : ""
                } — ${detail.data.void_reason ?? "no reason recorded"}. It does not count towards takings.`}
              />
            ) : (
              <p className="orders-meta">
                {payLabel(detail.data.payment_method)} · this bill is final and cannot be changed.
              </p>
            )}
          </>
        ) : null}
      </Sheet>


      {/* Cancelling a bill. Deliberately a second, explicit step with a
          required reason rather than a one-tap action behind a confirm(): it
          takes money off the day's takings and the reason is the only record
          anyone will have of why. */}
      <Sheet
        open={voidFor !== null}
        onClose={() => setVoidFor(null)}
        title={`Cancel ${voidFor?.bill_no ?? "bill"}?`}
        subtitle="The bill stays on record, marked cancelled. It stops counting towards takings."
        footer={
          <>
            <Button onClick={() => setVoidFor(null)} disabled={voidAction.busy}>
              Keep it
            </Button>
            <Button
              variant="danger"
              disabled={voidAction.busy || voidReason.trim().length < 4}
              onClick={async () => {
                if (!voidFor) return;
                const out = await voidAction.run(() =>
                  callable("billing", "voidBill", { bill_id: voidFor.id, reason: voidReason.trim() }),
                );
                if (out) {
                  setVoidFor(null);
                  setVoidReason("");
                  detail.reload();
                  setMore({ key: "", orders: [], cursor: null }); // the pages restart from the newest bill
                  list.reload();
                }
              }}
            >
              {voidAction.busy ? "Cancelling…" : `Cancel ${voidFor ? money(voidFor.grand_total) : ""}`}
            </Button>
          </>
        }
      >
        {voidAction.error && <ErrorNote message={voidAction.error} />}
        <Field label="Why is this being cancelled?" hint="Whoever reads the day's takings will only have this line to go on.">
          <Input
            value={voidReason}
            onChange={(e) => setVoidReason(e.target.value)}
            placeholder="e.g. rung against the wrong table"
            maxLength={300}
          />
        </Field>
      </Sheet>

      <PrintArea receipts={toPrint} />
    </div>
  );
}
