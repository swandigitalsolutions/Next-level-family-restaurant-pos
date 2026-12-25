/**
 * The waiter tablet (FEAT-W): take an order at the table, send it to billing,
 * and watch it go through the kitchen.
 *
 *   Tables     every table, free / pending / occupied, and my orders on it
 *   Order      the table menu and a cart; Send puts it on billing's board
 *   My orders  today's orders, live: pending, accepted, cooking, ready,
 *              completed; a rejected one shows why and can be resubmitted.
 *              25 Dec 2026: a pending order can be edited; an accepted one,
 *              until served, can be edited or deleted through billing.
 *
 * The server prices, validates and owns everything (handlers/callable/
 * waiter.ts); this screen only shows its answers. A draft and its retry key
 * survive a reload or a lost reply (lib/waiterCart), so a waiter can always
 * press Send again without ordering twice.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useAction, useTicker, type QueryState } from "../lib/useQuery";
import { useRealtime, useSession } from "../lib/session";
import { callable, ApiError } from "../lib/api";
import { RESYNC_EVENT } from "../lib/realtime";
import { elapsed, money, time, plural } from "../lib/format";
import { MenuFilter } from "../components/MenuFilter";
import { useMediaQuery } from "../lib/useMediaQuery";
import { useMenuSync, useTableSync } from "../lib/useTableSync";
import {
  addItem, setQty, removeLine, setLineNote, quote, cartLinesForServer, reasonError, cleanNote,
  loadDraft, saveDraft, clearDraft, MAX_QTY, MAX_LINE_NOTE, MAX_ORDER_NOTE, type Draft,
} from "../lib/waiterCart";
import { newOrderKey } from "../lib/guestOrderKey";
import { DishPhoto } from "../components/DishPhoto";
import { Button, Card, EmptyState, ErrorNote, Field, Input, NumberStepper, Pill, Segmented, Sheet, Spinner, Toast, type PillTone } from "../components/ui";
import type { WaiterMenuItem, WaiterOrder, WaiterStatus, WaiterTable } from "../lib/types";
import "./Waiter.css";

const STATUS_LABEL: Record<WaiterStatus, string> = {
  PENDING: "Pending", ACCEPTED: "Accepted", PREPARING: "Preparing", READY: "Ready",
  COMPLETED: "Served", REJECTED: "Rejected", CANCELLED: "Cancelled",
};
/** R1-20: still in play, so its card counts the time since it was placed. */
const LIVE: WaiterStatus[] = ["PENDING", "ACCEPTED", "PREPARING", "READY"];
const STATUS_TONE: Record<WaiterStatus, PillTone> = {
  PENDING: "new", ACCEPTED: "working", PREPARING: "working", READY: "ready",
  COMPLETED: "done", REJECTED: "danger", CANCELLED: "neutral",
};
const TABLE_STATE: Record<WaiterTable["state"], { label: string; tone: PillTone }> = {
  free: { label: "Free", tone: "neutral" },
  pending: { label: "Order pending", tone: "new" },
  occupied: { label: "Occupied", tone: "working" },
};
const WAITER_EVENTS = [
  "waiter_order.created", "waiter_order.accepted", "waiter_order.status", "waiter_order.rejected", "waiter_order.cancelled",
  // 25 Dec 2026: the same waiter's other tablets follow their edits and requests.
  "waiter_order.edited", "waiter_order.change_requested", "waiter_order.change_withdrawn",
  RESYNC_EVENT,
];
/** Accepted and not yet served: changed only through a request to billing. */
const THROUGH_BILLING: WaiterStatus[] = ["ACCEPTED", "PREPARING", "READY"];

type Tab = "tables" | "orders";

/** My orders still in play: not completed or cancelled, and not a rejection already resubmitted. */
const needsAttention = (list: WaiterOrder[]) =>
  list.filter((o) => !["COMPLETED", "CANCELLED"].includes(o.display_status) && !(o.display_status === "REJECTED" && list.some((x) => x.resubmitted_from === o.ref))).length;

export function WaiterScreen() {
  const { user, connection } = useSession();
  const uid = user?.id ?? "anon";
  const [tab, setTab] = useState<Tab>("tables");
  const [table, setTable] = useState<WaiterTable | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: "ok" | "error" } | null>(null);

  const tables = useQuery<{ tables: WaiterTable[] }>("waiter", "listTables");
  const orders = useQuery<{ orders: WaiterOrder[] }>("waiter", "listMyOrders");
  const reloadAll = useCallback(() => { tables.reload(); orders.reload(); }, [tables.reload, orders.reload]); // eslint-disable-line react-hooks/exhaustive-deps
  useRealtime(reloadAll, WAITER_EVENTS);
  useTableSync(tables.reload);

  function flash(message: string, tone: "ok" | "error" = "ok") {
    setToast({ message, tone });
    setTimeout(() => setToast(null), 3200);
  }

  /** Open the order screen for a table, optionally to edit a rejected order
   * (resubmit) or to edit one of mine (edit). Tapping the table is always a
   * new order: an Edit & resubmit or an edit left unsent does not hold it. */
  function openTable(t: WaiterTable, resubmit?: WaiterOrder, edit?: WaiterOrder) {
    const was = loadDraft(uid, t.id);
    if (!resubmit && !edit && (was.resubmitOf || was.editOf)) clearDraft(uid, t.id);
    if (edit) {
      // Its own key: this is a change to an order, not the table's next order.
      saveDraft(uid, t.id, {
        clientRef: newOrderKey(),
        resubmitOf: null,
        editOf: edit.ref,
        editPending: edit.display_status === "PENDING",
        note: edit.note ?? "",
        lines: edit.items.map((l) => ({ itemId: l.id, name: l.name, kind: l.kind === "alcohol" ? "alcohol" : "food", price: l.price, taxRate: l.tax_rate, qty: l.qty, note: l.note ?? "" })),
      });
    }
    if (resubmit) {
      const d = loadDraft(uid, t.id);
      saveDraft(uid, t.id, {
        ...d,
        resubmitOf: resubmit.ref,
        note: resubmit.note ?? "",
        lines: resubmit.items.map((l) => ({ itemId: l.id, name: l.name, kind: l.kind === "alcohol" ? "alcohol" : "food", price: l.price, taxRate: l.tax_rate, qty: l.qty, note: l.note ?? "" })),
      });
    }
    setTable(t);
  }

  if (table) {
    return (
      <OrderView
        uid={uid}
        table={table}
        offline={connection === "offline"}
        onBack={() => { setTable(null); reloadAll(); }}
        onSent={(message) => {
          flash(message);
          setTable(null);
          setTab("orders");
          reloadAll();
        }}
      />
    );
  }

  const byId = new Map((tables.data?.tables ?? []).map((t) => [t.id, t]));
  return (
    <div className="wtr">
      <header className="wtr-head">
        <h1>{tab === "tables" ? "Tables" : "My orders"}</h1>
        <Segmented<Tab>
          value={tab}
          onChange={setTab}
          options={[
            { value: "tables", label: "Tables" },
            { value: "orders", label: "My orders", count: needsAttention(orders.data?.orders ?? []) },
          ]}
        />
      </header>
      {connection === "offline" && <OfflineBanner />}

      {tab === "tables" ? (
        <TablesView state={tables} onOpen={(t) => openTable(t)} />
      ) : (
        <MyOrders
          state={orders}
          onResubmit={(o) => {
            const t = byId.get(o.table_id) ?? { id: o.table_id, table_no: o.table_no, seats: 0, state: "free" as const, my_orders: [] };
            openTable(t, o);
          }}
          onEdit={(o) => {
            const t = byId.get(o.table_id) ?? { id: o.table_id, table_no: o.table_no, seats: 0, state: "free" as const, my_orders: [] };
            openTable(t, undefined, o);
          }}
          onChanged={(msg, tone) => { flash(msg, tone); reloadAll(); }}
        />
      )}
      {toast && <Toast message={toast.message} tone={toast.tone} />}
    </div>
  );
}

function OfflineBanner() {
  return (
    <p className="wtr-offline" role="status">
      Offline — orders will update when the connection is back. You can still prepare an order.
    </p>
  );
}

/* ── tables ──────────────────────────────────────────────────────────── */

function TablesView({ state, onOpen }: { state: QueryState<{ tables: WaiterTable[] }>; onOpen: (t: WaiterTable) => void }) {
  if (state.initial) return <Spinner label="Loading tables" />;
  if (state.error) return <ErrorNote message={state.error} onRetry={state.reload} />;
  const list = state.data?.tables ?? [];
  if (list.length === 0) return <EmptyState title="No tables yet" hint="A manager adds tables under Tables & QR." />;
  return (
    <ul className="wtr-tables" aria-label="Tables">
      {list.map((t) => {
        const st = TABLE_STATE[t.state];
        // A rejected, cancelled or completed order never sticks to the table.
        const live = t.my_orders.filter((o) => !["COMPLETED", "CANCELLED", "REJECTED"].includes(o.display_status));
        return (
          <li key={t.id}>
            <button type="button" className={`wtr-table is-${t.state}`} onClick={() => onOpen(t)}>
              <span className="wtr-table-no">{t.table_no}</span>
              <Pill tone={st.tone}>{st.label}</Pill>
              {live.length > 0 && (
                <span className="wtr-table-mine">
                  {live.map((o) => (
                    <span key={o.ref}>{o.order_no} · {STATUS_LABEL[o.display_status]}</span>
                  ))}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/* ── order ───────────────────────────────────────────────────────────── */

/* V16: what is already on the table, so a waiter adding a course does not
   re-order what the kitchen is cooking. Folded: the menu stays the main thing. */
type TableLine = { name: string; qty: number; note: string | null };
const KOT_STATUS: Record<string, string> = { QUEUED: "In queue", PREPARING: "Preparing", READY: "Ready", DONE: "Served", CANCELLED: "Cancelled" };
function OnTable({ tableId }: { tableId: string }) {
  const { data, error, reload } = useQuery<{ kots: Array<{ kot_no: string | null; status: string; by: string; items: TableLine[] }>; waiting: Array<{ order_no: string; by: string; items: TableLine[] }> }>("waiter", "tableOrders", { tableId });
  useRealtime(reload, WAITER_EVENTS);
  useTableSync(reload);
  if (error) return <ErrorNote message={error} onRetry={reload} />;
  if (!data || data.kots.length + data.waiting.length === 0) return null;
  const lines = (items: TableLine[]) => (
    <ul>{items.map((i, n) => <li key={n}>{`${i.qty} × ${i.name}${i.note ? ` — ${i.note}` : ""}`}</li>)}</ul>
  );
  const groups = [
    ...data.kots.map((k) => ({ head: `${k.kot_no ?? "KOT"} · ${k.by}`, status: KOT_STATUS[k.status] ?? k.status, items: k.items })),
    ...data.waiting.map((o) => ({ head: `${o.order_no} · ${o.by}`, status: "Waiting for billing", items: o.items })),
  ];
  return (
    <details className="wtr-ontable">
      <summary>{`Already on this table · ${plural(data.kots.length, "KOT")}${data.waiting.length ? `, ${data.waiting.length} waiting` : ""}`}</summary>
      {groups.map((g) => (
        <section key={g.head}>
          <p><strong>{g.head}</strong><span>{g.status}</span></p>
          {lines(g.items)}
        </section>
      ))}
    </details>
  );
}

function OrderView({ uid, table, offline, onBack, onSent }: {
  uid: string; table: WaiterTable; offline: boolean; onBack: () => void; onSent: (message: string) => void;
}) {
  const menu = useQuery<{ categories: Array<{ category: string; items: WaiterMenuItem[] }> }>("waiter", "getMenu");
  useMenuSync(menu.reload); // #41
  const [draft, setDraft] = useState<Draft>(() => loadDraft(uid, table.id));
  const [category, setCategory] = useState<string>("");
  const [search, setSearch] = useState("");
  const [cartOpen, setCartOpen] = useState(false);
  const [notConfirmed, setNotConfirmed] = useState(false);
  const send = useAction();
  const wide = useMediaQuery("(min-width: 1024px)");

  useEffect(() => saveDraft(uid, table.id, draft), [uid, table.id, draft]);
  const update = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const categories = useMemo(() => menu.data?.categories ?? [], [menu.data]);
  const current = category || categories[0]?.category || "";
  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q) return categories.flatMap((c) => c.items).filter((i) => i.name.toLowerCase().includes(q));
    return categories.find((c) => c.category === current)?.items ?? [];
  }, [categories, current, search]);

  const total = quote(draft.lines);
  const count = draft.lines.reduce((n, l) => n + l.qty, 0);

  async function submit() {
    if (draft.lines.length === 0 || send.busy) return;
    setNotConfirmed(false);
    const body = { items: cartLinesForServer(draft.lines), note: cleanNote(draft.note, MAX_ORDER_NOTE) || undefined, clientRef: draft.clientRef };
    try {
      let message: string;
      if (draft.editOf) {
        // A pending order is saved as edited (its note too, even emptied); an
        // accepted one sends its dishes to billing as a request.
        const out = await callable<{ mode: "edited" | "requested"; order: WaiterOrder }>("waiter", "editOrder", {
          ref: draft.editOf, items: body.items, ...(draft.editPending ? { note: cleanNote(draft.note, MAX_ORDER_NOTE) } : {}), clientRef: draft.clientRef,
        });
        message = out.mode === "edited" ? `${out.order.order_no} updated` : "Edit sent to billing";
      } else {
        const out = await (draft.resubmitOf
          ? callable<WaiterOrder>("waiter", "resubmitOrder", { ...body, ref: draft.resubmitOf })
          : callable<WaiterOrder>("waiter", "createOrder", { ...body, tableId: table.id }));
        message = out.deduplicated ? `${out.order_no} was already sent` : `${out.order_no} sent to billing`;
      }
      clearDraft(uid, table.id);
      onSent(message);
    } catch (err) {
      // No answer: the order may or may not have arrived. Keep the cart and the
      // key; Send again returns the same order if it did.
      if (err instanceof ApiError && err.status === 0) setNotConfirmed(true);
      else send.run(() => Promise.reject(err));
      if (err instanceof ApiError && err.status === 422) menu.reload();
    }
  }

  const cart = (
    <CartPanel
      draft={draft}
      total={total}
      busy={send.busy}
      offline={offline}
      notConfirmed={notConfirmed}
      error={send.error}
      onQty={(i, q) => update({ lines: setQty(draft.lines, i, q) })}
      onRemove={(i) => update({ lines: removeLine(draft.lines, i) })}
      onLineNote={(i, n) => update({ lines: setLineNote(draft.lines, i, n) })}
      onNote={(n) => update({ note: n.slice(0, MAX_ORDER_NOTE) })}
      onSend={() => { setCartOpen(false); void submit(); }}
    />
  );

  return (
    <div className={`wtr wtr-order${wide ? " is-wide" : ""}`}>
      <header className="wtr-head">
        <Button variant="ghost" onClick={onBack} aria-label="Back to tables">← Tables</Button>
        <h1>Table {table.table_no}{draft.editOf ? " · edit order" : draft.resubmitOf ? " · edit & resubmit" : ""}</h1>
      </header>
      {offline && <OfflineBanner />}

      <div className="wtr-order-body">
        <section className="wtr-menu" aria-label="Menu">
          <OnTable tableId={table.id} />
          <MenuFilter
            search={search}
            onSearch={setSearch}
            label="Search the menu"
            value={current}
            onChange={setCategory}
            categories={search ? [] : categories.map((c) => ({ value: c.category, label: c.category }))}
          />
          {menu.initial ? (
            <Spinner label="Loading the menu" />
          ) : menu.error ? (
            <ErrorNote message={menu.error} onRetry={menu.reload} />
          ) : items.length === 0 ? (
            <EmptyState title={search ? "No dish matches" : "Nothing in this category"} />
          ) : (
            <ul className="wtr-items">
              {items.map((it) => {
                const inCart = draft.lines.filter((l) => l.itemId === it.id).reduce((n, l) => n + l.qty, 0);
                return (
                  <li key={it.id}>
                    <button
                      type="button"
                      className="wtr-item"
                      disabled={!it.available || inCart >= MAX_QTY}
                      onClick={() => update({ lines: addItem(draft.lines, it) })}
                      aria-label={`Add ${it.name}, ${money(it.price)}${it.available ? "" : ", unavailable"}`}
                    >
                      {it.image_url && <DishPhoto src={it.image_url} width={96} height={72} />}
                      <span className="wtr-item-name">{it.name}{it.bottle_size ? ` · ${it.bottle_size}` : ""}</span>
                      <span className="wtr-item-price num">{money(it.price)}{it.kind === "alcohol" && it.tax_rate ? ` + ${it.tax_rate}%` : ""}</span>
                      {!it.available && <span className="wtr-item-off">Unavailable</span>}
                      {inCart > 0 && <span className="wtr-item-count num" aria-hidden="true">{inCart}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {wide ? (
          <aside className="wtr-cart-side" aria-label="Order">{cart}</aside>
        ) : (
          <>
            <div className="wtr-cart-bar">
              <Button variant="primary" large block onClick={() => setCartOpen(true)} disabled={count === 0}>
                {count === 0 ? "Cart is empty" : `Review order · ${plural(count, "item")} · ${money(total.total)}`}
              </Button>
            </div>
            <Sheet open={cartOpen} onClose={() => setCartOpen(false)} title={`Table ${table.table_no}`} subtitle="Check the order with the table">
              {cart}
            </Sheet>
          </>
        )}
      </div>
    </div>
  );
}

function CartPanel({ draft, total, busy, offline, notConfirmed, error, onQty, onRemove, onLineNote, onNote, onSend }: {
  draft: Draft; total: { subtotal: number; tax: number; total: number }; busy: boolean; offline: boolean; notConfirmed: boolean; error: string | null;
  onQty: (i: number, q: number) => void; onRemove: (i: number) => void; onLineNote: (i: number, n: string) => void; onNote: (n: string) => void; onSend: () => void;
}) {
  if (draft.lines.length === 0) {
    return draft.editOf
      ? <EmptyState title="No items left" hint="To remove everything, delete the order instead." />
      : <EmptyState title="No items yet" hint="Tap a dish to add it." />;
  }
  // An accepted order's edit changes its dishes only (billing approves those).
  const editRequest = !!draft.editOf && !draft.editPending;
  return (
    <div className="wtr-cart">
      <ul className="wtr-cart-lines">
        {draft.lines.map((l, i) => (
          <li key={`${l.itemId}-${i}`}>
            <div className="wtr-cart-row">
              <span className="wtr-cart-name">{l.name}</span>
              <span className="num">{money(l.price * l.qty)}</span>
            </div>
            <div className="wtr-cart-row">
              <NumberStepper value={l.qty} min={1} max={MAX_QTY} onChange={(q) => onQty(i, q)} ariaLabel={`Quantity of ${l.name}`} />
              <Button variant="ghost" onClick={() => onRemove(i)} aria-label={`Remove ${l.name}`}>Remove</Button>
            </div>
            <Field label={`Note for ${l.name}`} hint={`Optional, up to ${MAX_LINE_NOTE} characters`}>
              <Input value={l.note} maxLength={MAX_LINE_NOTE} onChange={(e) => onLineNote(i, e.target.value)} placeholder="e.g. less spicy" />
            </Field>
          </li>
        ))}
      </ul>
      {!editRequest && (
        <Field label="Note for the order" hint={`Optional, up to ${MAX_ORDER_NOTE} characters`}>
          <Input value={draft.note} maxLength={MAX_ORDER_NOTE} onChange={(e) => onNote(e.target.value)} placeholder="e.g. window seat" />
        </Field>
      )}
      {editRequest && <p className="wtr-cart-hint">Billing checks this change before it reaches the kitchen.</p>}
      <dl className="wtr-cart-total">
        <div><dt>Items</dt><dd className="num">{money(total.subtotal)}</dd></div>
        {total.tax > 0 && <div><dt>Tax (bar)</dt><dd className="num">{money(total.tax)}</dd></div>}
        {/* Food GST is chosen at the till, so the waiter's total leaves it out. */}
        {draft.lines.some((l) => l.kind === "food") && <div><dt>GST</dt><dd>at billing</dd></div>}
        <div className="is-grand"><dt>Total</dt><dd className="num">{money(total.total)}</dd></div>
      </dl>
      {notConfirmed && (
        <p className="ui-error" role="alert">
          Not confirmed — the tablet did not hear back. Check the wifi and press Send again: it will not order twice.
        </p>
      )}
      {error && <ErrorNote message={error} />}
      <Button variant="primary" large block onClick={onSend} disabled={busy || draft.lines.length === 0} aria-busy={busy}>
        {busy ? "Sending…" : draft.editOf ? (draft.editPending ? "Save changes" : "Send edit to billing") : draft.resubmitOf ? "Resubmit to billing" : offline ? "Send to billing (offline?)" : "Send to billing"}
      </Button>
    </div>
  );
}

/* ── my orders ───────────────────────────────────────────────────────── */

function MyOrders({ state, onResubmit, onEdit, onChanged }: {
  state: QueryState<{ orders: WaiterOrder[] }>;
  onResubmit: (o: WaiterOrder) => void;
  onEdit: (o: WaiterOrder) => void;
  onChanged: (message: string, tone: "ok" | "error") => void;
}) {
  const [cancelling, setCancelling] = useState<WaiterOrder | null>(null);
  const [deleting, setDeleting] = useState<WaiterOrder | null>(null);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  async function withdraw(o: WaiterOrder) {
    setWithdrawing(o.ref);
    try {
      await callable("waiter", "withdrawRequest", { ref: o.ref });
      onChanged("Request withdrawn", "ok");
    } catch (err) {
      onChanged(err instanceof Error ? err.message : "Could not withdraw the request.", "error");
    } finally {
      setWithdrawing(null);
    }
  }
  const now = useTicker(1000);
  if (state.initial) return <Spinner label="Loading your orders" />;
  if (state.error) return <ErrorNote message={state.error} onRetry={state.reload} />;
  const list = state.data?.orders ?? [];
  if (list.length === 0) return <EmptyState title="No orders yet today" hint="Open a table to take an order." />;
  const byRef = new Map(list.map((o) => [o.ref, o]));
  return (
    <>
      <ul className="wtr-orders">
        {list.map((o) => (
          <li key={o.ref}>
            <Card className={`wtr-ord is-${o.display_status.toLowerCase()}`}>
              <div className="wtr-ord-top">
                <div>
                  <strong className="num">{o.order_no}</strong>
                  {o.edited && <span className="wtr-ord-edited">Edited</span>}
                  <span className="wtr-ord-where">Table {o.table_no} · {LIVE.includes(o.display_status) ? <span className="num">{elapsed(o.created_at, now)}</span> : time(o.created_at)}</span>
                </div>
                <Pill tone={STATUS_TONE[o.display_status]}>{STATUS_LABEL[o.display_status]}</Pill>
              </div>
              {o.resubmitted_from_no && <p className="wtr-ord-link">Resubmitted from {o.resubmitted_from_no}</p>}
              <ul className="wtr-ord-items">
                {o.items.map((l, i) => (
                  <li key={i}>
                    <span className="num">{l.qty}×</span> {l.name}
                    {l.note && <em> — {l.note}</em>}
                  </li>
                ))}
              </ul>
              {o.note && <p className="wtr-ord-note">“{o.note}”</p>}
              <div className="wtr-ord-total"><span>Total{o.items.some((l) => l.kind === "food") && <small> + GST at billing</small>}</span><strong className="num">{money(o.grand_total)}</strong></div>
              {o.display_status === "REJECTED" && (
                <div className="wtr-ord-reject" role="note">
                  <strong>Rejected by billing:</strong> <span>{o.reject_reason}</span>
                  {!list.some((x) => x.resubmitted_from === o.ref) && (
                    <Button variant="primary" block onClick={() => onResubmit(o)}>Edit &amp; resubmit</Button>
                  )}
                </div>
              )}
              {!o.pending_request && o.last_decision?.status === "REJECTED" && LIVE.includes(o.display_status) && (
                <p className="wtr-ord-reject" role="note">{`Billing rejected your ${o.last_decision.kind}: ${o.last_decision.note ?? "no reason given"}`}</p>
              )}
              {o.pending_request ? (
                <div className="wtr-ord-request" role="status">
                  <p>{o.pending_request.kind === "delete" ? "Delete requested – waiting for billing" : "Edit requested – waiting for billing"}</p>
                  <Button block onClick={() => void withdraw(o)} disabled={withdrawing === o.ref}>{withdrawing === o.ref ? "Withdrawing…" : "Withdraw request"}</Button>
                </div>
              ) : o.display_status === "PENDING" ? (
                <div className="wtr-ord-actions">
                  <Button onClick={() => onEdit(o)}>Edit order</Button>
                  <Button variant="danger" onClick={() => setCancelling(o)}>Cancel order</Button>
                </div>
              ) : THROUGH_BILLING.includes(o.display_status) ? (
                <div className="wtr-ord-actions">
                  <Button onClick={() => onEdit(o)}>Edit order</Button>
                  <Button variant="danger" onClick={() => setDeleting(o)}>Delete order</Button>
                </div>
              ) : null}
            </Card>
          </li>
        ))}
      </ul>
      <CancelSheet
        key={cancelling?.ref ?? "none"}
        order={cancelling ? byRef.get(cancelling.ref) ?? cancelling : null}
        onClose={() => setCancelling(null)}
        onDone={(msg, tone) => { setCancelling(null); onChanged(msg, tone); }}
      />
      <DeleteSheet
        key={deleting ? `del-${deleting.ref}` : "del-none"}
        order={deleting}
        onClose={() => setDeleting(null)}
        onDone={(msg, tone) => { setDeleting(null); onChanged(msg, tone); }}
      />
    </>
  );
}

/** Ask billing to delete an accepted order. The reason is required: food may be cooking. */
function DeleteSheet({ order, onClose, onDone }: { order: WaiterOrder | null; onClose: () => void; onDone: (m: string, t: "ok" | "error") => void }) {
  const [reason, setReason] = useState("");
  // One key per sheet, so a double tap or a resend never makes two requests.
  const [clientRef] = useState(() => newOrderKey());
  const act = useAction();
  if (!order) return null;
  const problem = reasonError(reason);
  async function confirm() {
    const out = await act.run(() => callable("waiter", "requestDelete", { ref: order!.ref, reason: cleanNote(reason, 300), clientRef }));
    if (out) onDone("Delete request sent to billing", "ok");
  }
  return (
    <Sheet
      open
      onClose={onClose}
      title={`Delete ${order.order_no}?`}
      subtitle="Billing checks it first. Nothing changes until billing approves."
      footer={
        <>
          <Button onClick={onClose}>Keep the order</Button>
          <Button variant="danger" onClick={confirm} disabled={act.busy || problem !== null}>{act.busy ? "Sending…" : "Send delete request"}</Button>
        </>
      }
    >
      <Field label="Reason (required)" error={reason && problem ? problem : undefined} hint="Up to 300 characters">
        <Input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="e.g. guest left before the food came" />
      </Field>
      {act.error && <ErrorNote message={act.error} />}
    </Sheet>
  );
}

function CancelSheet({ order, onClose, onDone }: { order: WaiterOrder | null; onClose: () => void; onDone: (m: string, t: "ok" | "error") => void }) {
  const [reason, setReason] = useState("");
  const act = useAction();
  // A fresh sheet per order (keyed by the caller), so the reason starts empty.
  if (!order) return null;
  const problem = reasonError(reason, { optional: true });
  async function confirm() {
    const out = await act.run(() => callable("waiter", "cancelOrder", { ref: order!.ref, reason: cleanNote(reason, 300) || undefined }));
    if (out) onDone(`${order!.order_no} cancelled`, "ok");
  }
  return (
    <Sheet
      open
      onClose={onClose}
      title={`Cancel ${order.order_no}?`}
      subtitle="Billing has not accepted it yet, so nothing has gone to the kitchen."
      footer={
        <>
          <Button onClick={onClose}>Keep the order</Button>
          <Button variant="danger" onClick={confirm} disabled={act.busy || problem !== null}>{act.busy ? "Cancelling…" : "Cancel order"}</Button>
        </>
      }
    >
      <Field label="Reason (optional)" error={problem ?? undefined} hint="Up to 300 characters">
        <Input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="e.g. guest changed their mind" />
      </Field>
      {act.error && <ErrorNote message={act.error} />}
    </Sheet>
  );
}
