/**
 * The live QR-orders board — reception's screen.
 *
 * This is stage one of the alarm chain: a guest scans the code on their table,
 * orders, and this board rings. The single most important control on it is
 * "Accept to Kitchen", which is what puts the order in front of the cooks.
 *
 * Newest first here (the opposite of the kitchen screen) because reception
 * works the arrival queue, not the cooking queue.
 *
 * 25 Dec 2026: a waiter's request to edit or delete an accepted order sits at
 * the top as its own card; billing approves or rejects it.
 */
import { useCallback, useMemo, useState } from "react";
import { useQuery, useTicker, useAction } from "../lib/useQuery";
import { useRealtime } from "../lib/session";
import { callable } from "../lib/api";
import { elapsed, minutesSince, money, time } from "../lib/format";
import { useAlarm } from "../alarm/useAlarm";
import { Button, Card, EmptyState, ErrorNote, Field, Input, Pill, Segmented, Sheet, Spinner, Toast, type PillTone } from "../components/ui";
import { reasonError, cleanNote, MAX_REASON } from "../lib/waiterCart";
import type { ChangeRequest, QrOrder, QrStatus } from "../lib/types";
import "./Boards.css";

type Filter = QrStatus | "ALL" | "CLOSED";
const FILTERS: Array<{ value: Filter; label: string }> = [
  { value: "ALL", label: "All" },
  { value: "NEW", label: "New" },
  { value: "ACCEPTED", label: "Accepted" },
  { value: "PREPARING", label: "Cooking" },
  { value: "READY", label: "Ready" },
  { value: "SERVED", label: "Served" },
  { value: "CLOSED", label: "Closed" },
];

/** Cancelled or rejected: off the working board, kept under Closed (FW-01). */
const isClosed = (o: QrOrder) => o.status === "CANCELLED" || o.status === "REJECTED";

const TONE: Record<QrStatus, PillTone> = {
  NEW: "new",
  ACCEPTED: "working",
  PREPARING: "working",
  READY: "ready",
  SERVED: "done",
  CANCELLED: "danger",
  REJECTED: "danger",
};

type Source = "all" | "waiter" | "guest";
const SUBTITLE: Record<Source, string> = {
  all: "Guest QR and waiter orders waiting for the kitchen.",
  waiter: "Orders waiters took at the table on their tablets.",
  guest: "Orders guests placed by scanning the code on their table.",
};
const isWaiter = (o: QrOrder) => o.origin === "waiter";

/** A reject or cancel that needs a reason (FEAT-W). */
interface ReasonAsk { order: QrOrder; kind: "reject" | "cancel" }

/** Where the order really is, including the kitchen's progress. The stored
 * status stays ACCEPTED while the kitchen cooks, so the tabs were empty. */
function shownStatus(order: QrOrder): QrStatus {
  return order.effective_status ?? order.status;
}

/** Still being worked on: the timer runs and the All view lists it. Served
 * and closed orders are done and kept under their own filters only. */
const isLive = (o: QrOrder) => ["NEW", "ACCEPTED", "PREPARING", "READY"].includes(shownStatus(o));

export function QrOrdersScreen() {
  const [filter, setFilter] = useState<Filter>("ALL");
  const [source, setSource] = useState<Source>("all");
  const [ask, setAsk] = useState<ReasonAsk | null>(null);
  const { data, error, initial, reload } = useQuery<{ orders: QrOrder[]; change_requests?: ChangeRequest[] }>("queries", "qrAdminOrders", { scope: "all" });
  const [declining, setDeclining] = useState<ChangeRequest | null>(null);
  const now = useTicker(1000);
  const action = useAction();
  const alarm = useAlarm();
  const [toast, setToast] = useState<string | null>(null);
  const [justAccepted, setJustAccepted] = useState<Set<string>>(new Set());

  useRealtime(useCallback(() => reload(), [reload]));

  // Stable between refetches, so the once-a-second ticker does not recount.
  const allOrders = useMemo(() => data?.orders ?? [], [data]);
  const orders = useMemo(
    () => (source === "all" ? allOrders : allOrders.filter((o) => (source === "waiter") === isWaiter(o))),
    [allOrders, source],
  );
  const counts = useMemo(() => {
    const out: Record<string, number> = { ALL: 0, CLOSED: 0 };
    for (const o of orders) {
      if (isClosed(o)) { out.CLOSED += 1; continue; }
      if (isLive(o)) out.ALL += 1;
      out[shownStatus(o)] = (out[shownStatus(o)] ?? 0) + 1;
    }
    return out;
  }, [orders]);

  const visible = filter === "CLOSED"
    ? orders.filter(isClosed)
    : orders.filter((o) => !isClosed(o) && (filter === "ALL" ? isLive(o) : shownStatus(o) === filter));

  function flash(message: string) {
    setToast(message);
    setTimeout(() => setToast(null), 2600);
  }

  async function accept(order: QrOrder) {
    // Mark it accepted in the UI straight away. Accepting is idempotent on the
    // server, but a cashier who taps twice because the tablet felt slow should
    // never be left wondering whether they just ordered the food twice.
    setJustAccepted((s) => new Set(s).add(order.public_ref));
    alarm.acknowledge("qr");
    const out = await action.run(() =>
      callable("kitchen", "acceptOrderToKitchen", { source: "qr", id: order.public_ref }),
    );
    if (out) flash(`${order.order_no} sent to the kitchen and table ${order.table_label}'s bill`);
    else setJustAccepted((s) => {
      const next = new Set(s);
      next.delete(order.public_ref);
      return next;
    });
    reload();
  }

  async function pushToBill(order: QrOrder) {
    const out = await action.run(() => callable("qrOrdersAdmin", "pushQrOrderToBill", { ref: order.public_ref }));
    if (out) flash(`${order.order_no} added to table ${order.table_label}'s bill`);
    reload();
  }

  async function setStatus(order: QrOrder, status: QrStatus, reason?: string) {
    const out = await action.run(() => callable("qrOrdersAdmin", "setQrOrderStatus", { ref: order.public_ref, status, ...(reason ? { reason } : {}) }));
    reload();
    return out !== null;
  }

  async function approveRequest(r: ChangeRequest) {
    alarm.acknowledge("qr");
    const out = await action.run(() => callable("qrOrdersAdmin", "approveChangeRequest", { id: r.id }));
    if (out) flash(r.kind === "edit" ? `${r.order_no}: edit approved. The kitchen has been told.` : `${r.order_no} deleted. The kitchen has been told.`);
    reload();
  }

  async function rejectRequest(r: ChangeRequest, reason: string) {
    alarm.acknowledge("qr");
    const out = await action.run(() => callable("qrOrdersAdmin", "rejectChangeRequest", { id: r.id, reason }));
    if (out) {
      setDeclining(null);
      flash(`${r.order_no}: request rejected. The waiter sees why.`);
    }
    reload();
  }

  // Requests are waiters' only: not on the Guest QR view.
  const requests = source === "guest" ? [] : data?.change_requests ?? [];

  async function confirmReason(reason: string) {
    if (!ask) return;
    const { order, kind } = ask;
    const ok = kind === "reject"
      ? (await action.run(() => callable("qrOrdersAdmin", "rejectQrOrder", { ref: order.public_ref, reason }))) !== null
      : await setStatus(order, "CANCELLED", reason);
    if (ok) {
      setAsk(null);
      flash(kind === "reject" ? `${order.order_no} rejected. The waiter sees why.` : `${order.order_no} cancelled`);
    }
    reload();
  }

  return (
    <div className="board">
      <header className="board-head">
        <h1>QR orders</h1>
        <p>{SUBTITLE[source]}</p>
      </header>

      {alarm.settings.muted && (
        <p className="board-muted" role="status">
          Sound is muted — new orders will not ring on this device.
        </p>
      )}

      <Segmented<Source>
        scroll
        value={source}
        onChange={setSource}
        options={[
          { value: "all", label: "All orders", count: allOrders.filter(isLive).length },
          { value: "waiter", label: "Waiter orders", count: allOrders.filter((o) => isWaiter(o) && isLive(o)).length },
          { value: "guest", label: "Guest QR", count: allOrders.filter((o) => !isWaiter(o) && isLive(o)).length },
        ]}
      />

      <Segmented
        scroll
        value={filter}
        onChange={setFilter}
        options={FILTERS.map((f) => ({ ...f, count: counts[f.value] ?? 0 }))}
      />

      {action.error && <ErrorNote message={action.error} />}
      {error && <ErrorNote message={error} onRetry={reload} />}

      {requests.length > 0 && (
        <section className="board-requests" aria-label="Waiting for your approval">
          {requests.map((r) => (
            <Card key={r.id} className={`board-req is-${r.kind}`}>
              <strong className="board-req-head">{`${r.order_no} · Table ${r.table_no} · ${r.kind === "edit" ? "EDIT" : "DELETE"} REQUEST by ${r.waiter ?? "a waiter"}`}</strong>
              {r.kind === "edit" ? (
                <>
                  <ul className="board-req-lines">
                    {r.added.map((l, i) => <li key={`a${i}`} className="is-added">{`+ ${l.qty} ${l.name}${l.note ? ` — ${l.note}` : ""}`}</li>)}
                    {r.removed.map((l, i) => <li key={`r${i}`} className="is-removed"><s>{`− ${l.qty} ${l.name}`}</s></li>)}
                  </ul>
                  {r.new_total !== null && <p className="board-req-total">{`New total ${money(r.new_total)}`}</p>}
                </>
              ) : (
                <p className="board-req-reason">{`Reason: ${r.reason ?? ""}`}</p>
              )}
              <div className="board-actions-row">
                <Button variant="primary" onClick={() => approveRequest(r)} disabled={action.busy}>Approve</Button>
                <Button variant="danger" onClick={() => setDeclining(r)} disabled={action.busy}>Reject</Button>
              </div>
            </Card>
          ))}
        </section>
      )}

      {initial ? (
        <Spinner label="Loading orders" />
      ) : visible.length === 0 ? (
        <EmptyState
          title={filter === "ALL" ? "No QR orders yet today" : `Nothing ${FILTERS.find((f) => f.value === filter)?.label.toLowerCase()}`}
          hint="When a guest scans a table code and orders, it lands here and this device rings."
        />
      ) : (
        <div className="board-grid">
          {visible.map((order) => {
            const mins = isLive(order) ? minutesSince(order.created_at, now) : 0;
            const accepted = order.kitchen_ticket_id !== null || justAccepted.has(order.public_ref);
            return (
              <Card
                key={order.public_ref}
                className={`board-card${order.status === "NEW" ? " is-new" : ""}${mins >= 10 ? " is-late" : mins >= 5 ? " is-ageing" : ""}`}
              >
                <div className="board-card-top">
                  <div>
                    <strong className="board-ref">{order.order_no}</strong>
                    {order.edited_at && <Pill tone="new">Edited</Pill>}
                    <span className="board-where">Table {order.table_label}</span>
                  </div>
                  <div className="board-card-meta">
                    <Pill tone={TONE[shownStatus(order)]}>{shownStatus(order)}</Pill>
                    {isLive(order) ? (
                      <span className="board-age num">{elapsed(order.created_at, now)}</span>
                    ) : shownStatus(order) === "SERVED" ? (
                      <span className="board-age">Served {time(order.updated_at)}</span>
                    ) : null}
                  </div>
                </div>

                {isWaiter(order) ? (
                  <p className="board-customer">Waiter: {order.customer_name || order.waiter_username}</p>
                ) : (
                  order.customer_name && <p className="board-customer">{order.customer_name}</p>
                )}

                <ul className="board-items">
                  {order.items.map((line, i) => (
                    <li key={`${line.item_name}-${i}`}>
                      <span className="num">{line.qty}×</span>
                      <span>
                        {line.item_name}
                        {line.note && <small className="board-line-note"> — {line.note}</small>}
                      </span>
                      <em className="num">{money(line.line_total)}</em>
                    </li>
                  ))}
                </ul>

                {order.note && <p className="board-note">“{order.note}”</p>}
                {order.status === "REJECTED" && order.reject_reason && <p className="board-flag">Rejected: {order.reject_reason}</p>}

                <div className="board-total">
                  <span>Total{order.items.some((l) => l.item_kind !== "alcohol") && <small> + GST at billing</small>}</span>
                  <strong className="num">{money(order.grand_total)}</strong>
                </div>

                <div className="board-actions">
                  {order.status === "NEW" && !accepted ? (
                    <Button variant="primary" large block onClick={() => accept(order)} disabled={action.busy}>
                      Accept to Kitchen
                    </Button>
                  ) : accepted ? (
                    <p className="board-status">✓ Accepted{order.kitchen_status ? ` — ${order.kitchen_status.toLowerCase()}` : ""}</p>
                  ) : null}

                  <div className="board-actions-row">
                    {order.status === "NEW" && !accepted && isWaiter(order) && (
                      <Button variant="danger" onClick={() => setAsk({ order, kind: "reject" })} disabled={action.busy}>
                        Reject
                      </Button>
                    )}
                    {!isWaiter(order) && accepted && !justAccepted.has(order.public_ref) && !order.pushed_to_bill && order.status !== "CANCELLED" && (
                      <Button onClick={() => pushToBill(order)} disabled={action.busy}>
                        Add to table bill
                      </Button>
                    )}
                    {order.status === "READY" && !isWaiter(order) && (
                      <Button onClick={() => setStatus(order, "SERVED")} disabled={action.busy}>
                        Mark served
                      </Button>
                    )}
                    {isWaiter(order) && order.status === "ACCEPTED" && order.kitchen_status !== "DONE" && order.kitchen_status !== "CANCELLED" && (
                      <Button variant="danger" onClick={() => setAsk({ order, kind: "cancel" })} disabled={action.busy}>
                        Cancel
                      </Button>
                    )}
                    {!isWaiter(order) && ["NEW", "ACCEPTED"].includes(order.status) && order.kitchen_status !== "DONE" && (
                      <Button
                        variant="danger"
                        onClick={() => {
                          if (order.pushed_to_bill) setAsk({ order, kind: "cancel" }); // its items come off the bill: say why
                          else if (confirm(`Cancel ${order.order_no}? The guest will not be served.`)) setStatus(order, "CANCELLED");
                        }}
                        disabled={action.busy}
                      >
                        Cancel
                      </Button>
                    )}
                  </div>
                </div>

                {order.pushed_to_bill ? <p className="board-flag">Already on the table bill</p> : null}
              </Card>
            );
          })}
        </div>
      )}

      {ask && (
        <ReasonSheet key={ask.order.public_ref + ask.kind} ask={ask} busy={action.busy} onClose={() => setAsk(null)} onConfirm={confirmReason} />
      )}
      {declining && (
        <DeclineSheet key={declining.id} request={declining} busy={action.busy} onClose={() => setDeclining(null)} onConfirm={(reason) => rejectRequest(declining, reason)} />
      )}
      {toast && <Toast message={toast} />}
    </div>
  );
}

/** Turn down a waiter's edit or delete request: the reason is required, and the waiter sees it. */
function DeclineSheet({ request, busy, onClose, onConfirm }: { request: ChangeRequest; busy: boolean; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const problem = reasonError(reason);
  return (
    <Sheet
      open
      onClose={onClose}
      title={`Reject the ${request.kind} request for ${request.order_no}?`}
      subtitle={`${request.waiter ?? "The waiter"} will see your reason. The order stays as it is.`}
      footer={
        <>
          <Button onClick={onClose}>Keep it waiting</Button>
          <Button variant="danger" onClick={() => onConfirm(cleanNote(reason, MAX_REASON))} disabled={busy || problem !== null}>
            {busy ? "Saving…" : "Reject request"}
          </Button>
        </>
      }
    >
      <Field label="Reason" error={touched && problem ? problem : undefined} hint={`Required, up to ${MAX_REASON} characters`}>
        <Input value={reason} maxLength={MAX_REASON} required onBlur={() => setTouched(true)} onChange={(e) => setReason(e.target.value)} placeholder="e.g. the food is already cooked" />
      </Field>
    </Sheet>
  );
}

/** Reject a waiter order, or cancel an accepted one: a reason is required, and
 * the waiter sees it. Shown and stored as plain text. */
function ReasonSheet({ ask, busy, onClose, onConfirm }: { ask: ReasonAsk; busy: boolean; onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const problem = reasonError(reason);
  const reject = ask.kind === "reject";
  return (
    <Sheet
      open
      onClose={onClose}
      title={reject ? `Reject ${ask.order.order_no}?` : `Cancel ${ask.order.order_no}?`}
      subtitle={reject
        ? `${ask.order.waiter_username ?? "The waiter"} will see your reason and can send a corrected order.`
        : "The kitchen stops this order and its items come off the table bill."}
      footer={
        <>
          <Button onClick={onClose}>{reject ? "Keep it" : "Keep the order"}</Button>
          <Button variant="danger" onClick={() => onConfirm(cleanNote(reason, MAX_REASON))} disabled={busy || problem !== null}>
            {busy ? "Saving…" : reject ? "Reject order" : "Cancel order"}
          </Button>
        </>
      }
    >
      <Field label="Reason" error={touched && problem ? problem : undefined} hint={`Required, up to ${MAX_REASON} characters`}>
        <Input
          value={reason}
          maxLength={MAX_REASON}
          required
          onBlur={() => setTouched(true)}
          onChange={(e) => setReason(e.target.value)}
          placeholder={reject ? "e.g. Dal Fry finished, offer Dal Tadka" : "e.g. guest left"}
        />
      </Field>
    </Sheet>
  );
}
