/**
 * The main till. One component serves both the food counter and the bar,
 * because the flow is identical and only the catalog, the tax behaviour and
 * the accent differ — keeping them as one file means a fix to the settle flow
 * cannot land on one till and be forgotten on the other.
 *
 * Two modes:
 *   TABLE  — open a table, build a session across the meal, settle at the end.
 *   DIRECT — a counter sale, built and settled in one go.
 *
 * The one subtlety worth knowing: settling a table that has BOTH food and
 * alcohol produces TWO separate immutable bills, because only alcohol is
 * taxed, and any discount is split pro-rata between them. The settle sheet
 * shows both before anything is committed.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useAction } from "../lib/useQuery";
import { useMenuSync, useTableSync } from "../lib/useTableSync";
import { useMediaQuery } from "../lib/useMediaQuery";
import { callable } from "../lib/api";
import { usePendingSale } from "../lib/usePendingSale";
import { PendingSaleBanner } from "../components/PendingSaleBanner";
import { menuChips, inChip } from "../lib/menuChips";
import { MenuFilter } from "../components/MenuFilter";
import type { PendingSale } from "../lib/pendingSale";
import { byTableNo, invoiceDate, money, plural } from "../lib/format";
import { useSession } from "../lib/session";
import { draftKey, readDraft, writeDraft } from "../lib/draftCart";
import { AC_HALL_CHARGE, DEFAULT_GST_PERCENT, discountError, GST_ERROR, GST_SLABS, packingError, percentOff, previewBills, splitGst, toPaise } from "../lib/billMath";
import {
  Button, Card, EmptyState, ErrorNote, Field, Input, NumberStepper, Segmented, Select, Sheet, Spinner, Toast,
} from "../components/ui";
import { PrintArea, type ReceiptData } from "../components/Receipt";
import { billToReceipt, fetchBills, printWhenReady } from "../lib/receipts";
import type { CatalogItem, Category, Kind, TableRow, TableSession } from "../lib/types";
import { DishPhoto } from "../components/DishPhoto";
import "./Billing.css";

interface Line {
  item_id: string | null;
  item_name: string;
  item_kind: Kind;
  brand: string;
  bottle_size: string;
  price: number;
  qty: number;
  tax_rate: number;
  /** The waiter order this line came from (FEAT-W). Sent back unchanged on
   * save, so a cancel of that order can find exactly its lines. Never printed. */
  order_ref?: string | null;
}

const lineTotal = (l: Line) => l.price * l.qty;
/* A tap adds to the item's own line, never into a waiter order's line: that
   line must stay exactly as the order added it, or the order can no longer
   be cancelled cleanly. */
const addLine = (ls: Line[], t: Line): Line[] => {
  const at = t.order_ref ? -1 : ls.findIndex((l) => l.item_id === t.item_id && !l.order_ref);
  return at < 0 ? [...ls, t] : ls.map((l, i) => (i === at ? { ...l, qty: l.qty + t.qty } : l));
};
/** What the cashier added to a table since it was loaded: untagged qty beyond
 * the loaded bill (all of it on a table not yet opened). */
const unsaved = (ls: Line[], loaded: Line[]): Line[] => {
  const had = new Map<string, number>();
  for (const l of loaded) if (!l.order_ref) had.set(String(l.item_id), (had.get(String(l.item_id)) ?? 0) + l.qty);
  const out: Line[] = [];
  for (const l of ls) {
    if (l.order_ref) continue;
    const covered = Math.min(l.qty, had.get(String(l.item_id)) ?? 0);
    had.set(String(l.item_id), (had.get(String(l.item_id)) ?? 0) - covered);
    if (l.qty > covered) out.push({ ...l, qty: l.qty - covered });
  }
  return out;
};
/* The bill has one line per dish and price (server mergeLines). Tax is rounded
   per line, so rounds taxed apart could be ₹1 off the saved bill. */
const mergeLines = (ls: Line[]): Line[] => {
  const out = new Map<string, Line>();
  for (const l of ls) {
    const k = JSON.stringify([l.item_kind, l.item_id, l.item_name, l.brand, l.bottle_size, l.price, l.tax_rate]);
    out.set(k, { ...l, qty: (out.get(k)?.qty ?? 0) + l.qty });
  }
  return [...out.values()];
};
const VOID_REASONS = ["Guest changed mind", "Wrong item entered", "Item not available", "Quality complaint"];

export function BillingScreen({ kind }: { kind: "food" | "alcohol" }) {
  const isBar = kind === "alcohol";
  const [mode, setMode] = useState<"table" | "direct">("table");
  const [sessionId, setSessionId] = useState<string | null>(null);
  // #65: a free table tapped is only selected; its first save opens (occupies) it.
  const [picked, setPicked] = useState<TableRow | null>(null);
  // Table mode bills a table: nothing is added or settled until one is chosen.
  const needsTable = mode === "table" && !sessionId && !picked;
  const [lines, setLines] = useState<Line[]>([]);
  const [search, setSearch] = useState("");
  const [categoryId, setCategoryId] = useState<string | "all">("all");
  const [billOpen, setBillOpen] = useState(false);
  const [settleOpen, setSettleOpen] = useState(false);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [showCustomer, setShowCustomer] = useState(false);
  const me = useSession({ optional: true });
  const role = me?.role;
  const [discount, setDiscount] = useState("0");
  /* Cashiers are told "give them ten percent" as often as "take fifty off",
     and doing that arithmetic by hand at the counter is where wrong discounts
     come from. The server only ever accepts rupees, so a percentage is
     resolved here and the bill still carries one plain amount. */
  const [discountMode, setDiscountMode] = useState<"amount" | "percent">("amount");
  /* GST on the food bill, as a rate (3 Dec owner decision). It stays as set
     between sales, the way a restaurant's GST rate does; the bar till keeps
     each drink's own rate and shows no field. */
  const [gst, setGst] = useState(String(DEFAULT_GST_PERCENT));
  /* 25 Dec 2026 (owner): seating in the AC hall adds a flat ₹15 to the food
     bill, and a packing charge can be typed for parcels. Both sit on the FOOD
     bill only, taxed at its GST rate, and start off / ₹0 for every sale. */
  const [acHall, setAcHall] = useState(false);
  const [packing, setPacking] = useState("0");
  const [method, setMethod] = useState("Cash");
  /* #76: the optional note on an Owner's account (no-charge) settle. */
  const [ownerNote, setOwnerNote] = useState("");
  /* Cash handed over at the counter. Kept as a string so the field can be
     empty, which means "exact" rather than zero. */
  const [tendered, setTendered] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  // What the printer is about to be handed. Held in state because the receipt
  // has to be in the DOM before window.print() is called.
  const [toPrint, setToPrint] = useState<ReceiptData[]>([]);
  const action = useAction();
  /* Wide enough to hold a 340px bill beside a usable menu grid. Below this the
     bill stays a sheet reached from the running-total bar. */
  const docked = useMediaQuery("(min-width: 1100px)");

  const categories = useQuery<Category[]>("queries", "listCategories", { kind });
  const items = useQuery<CatalogItem[]>("queries", "listCatalogItems", { kind });
  const tables = useQuery<TableRow[]>("queries", "listTables", undefined, { enabled: mode === "table" });
  // Another till, a waiter or Live Orders changed a table: show it now, the
  // strip and the open bill alike (the cashier's unsaved additions kept).
  useTableSync(() => { tables.reload(); reloadTable(); });
  useMenuSync(() => { categories.reload(); items.reload(); }); // #41: new prices and items, live
  const session = useQuery<TableSession>("queries", "getTableSession", { id: sessionId }, { enabled: !!sessionId });

  /* When a table session's saved lines arrive, they become the working bill.
     This has to be an effect: selecting an already-open table sets sessionId
     and the fetch starts, so there is nothing to copy until a later render.
     Doing it inline (or on a timer straight after setSessionId) read the
     previous render's empty data and silently left the till blank — the
     cashier saw no lines for a table holding a full meal, could not settle it,
     and a "Save to table" after adding one item OVERWROTE the saved items
     (queries.saveTableSession replaces `items` wholesale).

     Guarded by the session id, so this copies once per table opened and a
     later refetch cannot wipe out lines the cashier has since added. */
  /* The idempotency key for the counter sale being rung up.
     It has to survive a RETRY, which is the whole point: the server has a
     unique index on bills.client_ref and returns the existing bill for a
     repeat, so the same cart settled twice bills once. Generating it inside
     the settle call — as this did — made a fresh key every attempt, so if the
     response was lost to a wifi blip and the cashier pressed Settle again,
     the restaurant charged the customer twice and double-counted the takings.
     Minted lazily and rotated only once a bill actually comes back. It is
     kept in localStorage until then (lib/pendingSale), so a reload does not
     lose it either: the till asks the server about it on the next load. */
  const pending = usePendingSale(isBar ? "ALCOHOL" : "FOOD");
  const loadedSessionId = useRef<string | null>(null);
  /* R1-17: the bill as last loaded and its server version. A save names that
     version; a bill that moved on since (a waiter order accepted, another
     till) is refused, reloaded here, and the cashier's own unsaved additions
     are laid back on top so nothing they rang up is lost. */
  const baseline = useRef<Line[]>([]);
  const loadedVersion = useRef(0);
  /* #53: a table left empty and idle is released by the server; a save to it
     is a 404. What the cashier rang up waits here for that table to reopen. */
  const orphan = useRef<{ tableId: string; lines: Line[] } | null>(null);
  const sessionLines = session.data?.items;
  const loadedId = session.data?.id;
  useEffect(() => {
    // No table open: forget what was loaded, so reopening it later copies
    // its saved lines in afresh rather than being treated as already done.
    if (!sessionId) {
      loadedSessionId.current = null;
      return;
    }
    if (!sessionLines || loadedId !== sessionId || session.loading) return;
    if (loadedSessionId.current === sessionId) return;
    loadedSessionId.current = sessionId;
    loadedVersion.current = session.data?.version ?? 0;
    const had = baseline.current;
    baseline.current = sessionLines.map((l) => ({
      item_id: l.item_id, item_name: l.item_name, item_kind: l.item_kind, brand: l.brand,
      bottle_size: l.bottle_size, price: l.price, qty: l.qty, tax_rate: l.tax_rate, order_ref: l.order_ref ?? null,
    }));
    // Only what the cashier added goes back on top, taps made while it loaded included (B18).
    const base = baseline.current;
    setLines((now) => unsaved(now, had).reduce(addLine, base));
    setCustomerName(session.data?.customer_name === "Walk-in" ? "" : session.data?.customer_name ?? "");
    setCustomerPhone(session.data?.customer_phone === "-" ? "" : session.data?.customer_phone ?? "");
  }, [sessionId, loadedId, sessionLines, session.data, session.loading]);

  /* #38: leaving a table with lines not saved to it asks first (Save to
     table / Discard / Cancel), never silently drops them. */
  const [leaving, setLeaving] = useState<null | (() => void)>(null);
  const sig = (ls: Line[]) => JSON.stringify(ls.map((l) => [l.item_id, l.qty, l.order_ref ?? null]));
  const dirty = !!(sessionId || picked) && sig(lines) !== sig(baseline.current);
  const leave = (next: () => void) => (dirty ? setLeaving(() => next) : next());

  /** Reload the open table from the server, keeping what the cashier added
   * since it was loaded on top. */
  function reloadTable() {
    if (!sessionId) return;
    loadedSessionId.current = null;
    session.reload();
  }

  /* A6: a session that ends mid-sale (expired, signed out elsewhere) must not
     lose what was rung up. The unsaved part of the bill is kept on this device
     under the cashier and till; the same cashier gets it back on signing in,
     another never sees it. A table's additions go back onto that table (#53),
     but only onto the same bill (A6-a): once it is settled and a new party sits
     down (another session), the old items must not land on their bill. */
  const draftAt = draftKey(me?.user?.id, isBar ? "ALCOHOL" : "FOOD");
  const [draft] = useState(() => readDraft<{ tableId: string | null; tableNo?: string; sessionId: string | null; lines: Line[]; discount: string; discountMode: "amount" | "percent"; acHall?: boolean; packing?: string }>(draftAt));
  const [restored, setRestored] = useState<string | null>(null);
  const [lost, setLost] = useState<string | null>(null);
  const forTable = useRef(draft?.tableId && draft.lines?.length ? draft : null); // waits for the table list
  useEffect(() => {
    if (!draft?.lines?.length || draft.tableId) return;
    setMode("direct");
    setLines(draft.lines);
    setDiscount(draft.discount);
    setDiscountMode(draft.discountMode);
    setAcHall(draft.acHall === true);
    setPacking(draft.packing ?? "0");
    setRestored("Your unsaved bill was restored. Check it before settling.");
  }, [draft]);
  useEffect(() => {
    const d = forTable.current;
    if (!d || !tables.data) return;
    forTable.current = null;
    const t = tables.data.find((x) => x.id === d.tableId);
    if (!t || (d.sessionId ? t.session_id !== d.sessionId : t.session_id)) {
      writeDraft(draftAt, null);
      return setLost(`Not restored: Table ${d.tableNo ?? ""}'s bill was closed.`);
    }
    orphan.current = { tableId: t.id, lines: d.lines };
    setRestored(`Your unsaved items for Table ${t.table_no} were restored. Check them and save to the table.`);
    void openTable(t);
  }, [tables.data]); // eslint-disable-line react-hooks/exhaustive-deps -- once the table list is in
  useEffect(() => {
    // Not while kept lines wait for their table, nor while a table loads.
    if (forTable.current || orphan.current || (sessionId && loadedSessionId.current !== sessionId)) return;
    const add = mode === "direct" ? lines : sessionId || picked ? unsaved(lines, baseline.current) : [];
    const tableId = mode === "table" ? picked?.id ?? session.data?.table_id ?? null : null;
    writeDraft(draftAt, add.length && { tableId, tableNo: picked?.table_no ?? session.data?.table_no, sessionId: mode === "table" ? sessionId : null, lines: add, discount, discountMode, acHall, packing });
  });

  /* The key identifies a CART, not an attempt, so it rotates when the contents
     change. Without this: attempt one succeeds but its response is lost, the
     cashier assumes failure and edits the order, settles again — and the
     server, seeing a key it has already banked, hands back the FIRST bill and
     never charges the edited one. Retrying an unchanged cart still reuses the
     key, which is what makes the retry safe. */
  const cartSignature = JSON.stringify(lines.map((l) => [l.item_id, l.item_name, l.price, l.qty])) + `|${discount}|${discountMode}|${isBar ? "" : `${gst}|${acHall ? "ac" : ""}|${packing}`}`;

  /** Put an unconfirmed sale from before a reload back on the till. */
  function restoreSale(p: PendingSale) {
    setMode("direct");
    setSessionId(null);
    setPicked(null);
    setLines(p.lines as Line[]);
    setDiscount(p.discount);
    setDiscountMode(p.discountMode === "percent" ? "percent" : "amount");
    setAcHall(p.acHall === true);
    setPacking(p.packing ?? "0");
  }

  const visibleItems = useMemo(() => {
    const all = items.data ?? [];
    const q = search.trim().toLowerCase();
    return all.filter((it) => {
      if (!inChip(it, categoryId, categories.data ?? [])) return false;
      if (!q) return true;
      return `${it.name} ${it.brand ?? ""} ${it.bottle_size ?? ""}`.toLowerCase().includes(q);
    });
  }, [items.data, search, categoryId, categories.data]);

  const subtotal = lines.reduce((a, l) => a + lineTotal(l), 0);
  /* The bill is taxed on the value AFTER the discount (T-06, CGST Act
     s.15(3)(a)) — see `split` and lib/billMath, which mirror the server. */
  const merged = useMemo(() => mergeLines(lines), [lines]);
  const previewLines = useMemo(
    () => merged.map((l) => ({ kind: l.item_kind === "alcohol" ? ("alcohol" as const) : ("food" as const), lineTotal: lineTotal(l), taxRate: l.tax_rate })),
    [merged],
  );
  /* The food GST rate: only a GST slab counts. Anything else shows an error
     and blocks Settle, rather than silently billing at a different rate. */
  /* #76: settled to the owner's account: items at full value, nothing charged,
     so no discount and no GST. A manager or admin only; the server enforces it. */
  const mayOwner = role === "manager" || role === "admin";
  const owner = mayOwner && method === "OWNER";
  const showGst = !owner && (!isBar || lines.some((l) => l.item_kind !== "alcohol"));
  const gstValid = !showGst || (gst.trim() !== "" && GST_SLABS.includes(Number(gst)));
  const gstNum = showGst && gstValid ? Number(gst) : 0;
  const discountInput = Math.max(0, Number(discount) || 0);
  // A percentage comes off the bill before tax (#35); see percentOff.
  const discountNum = owner ? 0 : discountMode === "percent" ? percentOff(discountInput, subtotal) : discountInput;
  /* AC Hall and Packing go on the food bill: never on the bar till or the
     owner's account, and not on a cart of drinks only (the server refuses it). */
  const hasFood = lines.some((l) => l.item_kind !== "alcohol");
  const showCharges = !isBar && !owner;
  const chargesBlocked = lines.length > 0 && !hasFood;
  const packingProblem = showCharges && hasFood ? packingError(packing) : undefined;
  const acCharge = showCharges && hasFood && acHall ? AC_HALL_CHARGE : 0;
  const packingNum = showCharges && hasFood && !packingProblem ? toPaise(packing) / 100 : 0;
  // The split preview: what the bills will actually look like, exactly as the
  // server computes them (pro-rata discount, tax on the discounted value).
  const split = useMemo(() => {
    const bills = previewBills(previewLines, discountNum, gstNum, { ac: acCharge, packing: packingNum });
    return owner ? bills.map((g) => ({ ...g, tax: 0, roundOff: 0, total: 0 })) : bills;
  }, [previewLines, discountNum, gstNum, owner, acCharge, packingNum]);
  const foodGstTax = split.find((g) => g.type === "FOOD")?.tax ?? 0;
  const barTax = split.find((g) => g.type === "ALCOHOL")?.tax ?? 0;
  const gstHalves = splitGst(foodGstTax);
  const roundOff = split.reduce((a, g) => a + toPaise(g.roundOff), 0) / 100;
  const grandTotal = split.reduce((a, g) => a + toPaise(g.total), 0) / 100;
  /* #36/#37: negative, over the bill before tax (the server refuses it), or a
     cashier's full discount - said here, before Settle, not on Save. */
  const discountProblem = lines.length > 0 ? discountError(discount, discountNum, subtotal, role) : undefined;
  const canSettle = lines.length > 0 && !discountProblem && !packingProblem && gstValid && !needsTable;
  const itemCount = lines.reduce((a, l) => a + l.qty, 0);
  const tenderedNum = Math.max(0, Number(tendered) || 0);
  /* T-05: cash handed over that does not cover the bill must be resolved
     before saving. Blank means "exact" (the field's own hint); Card and UPI
     are always exact, so only Cash is checked. */
  const cashShort = method === "Cash" && tenderedNum > 0 && toPaise(tenderedNum) < toPaise(grandTotal);

  /* Round the total up to the notes an Indian till actually sees, skipping any
     that are below the bill. Saves typing the common cases. */
  const quickCash = useMemo(() => {
    const notes = [100, 200, 500, 2000];
    const upTo = Math.ceil(grandTotal / 100) * 100;
    const set = new Set<number>(notes.filter((n) => n >= grandTotal));
    if (upTo > 0 && upTo >= grandTotal) set.add(upTo);
    return [...set].sort((a, b) => a - b).slice(0, 4);
  }, [grandTotal]);

  function flash(message: string) {
    setToast(message);
    setTimeout(() => setToast(null), 2800);
  }

  /* The customer belongs to the sale that just ended, not to the next one.
     These survived a settle, so the following walk-in's bill — and, now that
     the receipt is printed again, their paper receipt — carried the previous
     customer's name and phone number. */
  function clearCustomer() {
    setCustomerName("");
    setCustomerPhone("");
  }

  /* Stock-tracked items (bar bottles) cannot be rung up past what is left.
     The server floors stock at zero rather than refusing, so a third
     Budweiser against two in stock was billed and the count silently lost a
     bottle. The till is where the cashier can still do something about it. */
  const stockLeft = (itemId: string | null): number | null => {
    const it = itemId ? (items.data ?? []).find((i) => i.id === itemId) : undefined;
    return it && it.stock_qty !== null ? it.stock_qty : null;
  };

  function addItem(item: CatalogItem) {
    if (needsTable) return flash("Choose a table first");
    const left = stockLeft(item.id);
    const inBill = lines.find((l) => l.item_id === item.id)?.qty ?? 0;
    if (left !== null && inBill >= left) {
      flash(`Only ${left} ${item.name} left in stock`);
      return;
    }
    setLines((prev) => addLine(prev, {
      item_id: item.id,
      item_name: item.name,
      item_kind: item.kind,
      brand: item.brand ?? "",
      bottle_size: item.bottle_size ?? "",
      price: item.price,
      qty: 1,
      tax_rate: item.tax_rate,
    }));
  }

  function setQty(index: number, qty: number) {
    setLines((prev) => (qty <= 0 ? prev.filter((_, i) => i !== index) : prev.map((l, i) => (i === index ? { ...l, qty } : l))));
  }

  async function openTable(table: TableRow, sure = false) {
    const carry = orphan.current?.tableId === table.id ? orphan.current.lines : null; // #53
    if (table.id === picked?.id) return;
    if (!sure && !carry && dirty && (!!picked || table.session_id !== sessionId)) return leave(() => openTable(table, true));
    orphan.current = null;
    setPicked(null);
    // Always the bill as it is NOW (R1-17): the same table again is
    // re-fetched, keeping what the cashier added; another table starts clean.
    if (table.session_id && table.session_id === sessionId) return reloadTable();
    baseline.current = [];
    if (table.session_id) {
      loadedVersion.current = -1; // a save before the bill arrives is refused, never lands on it
      setLines(carry ?? []);
      setSessionId(table.session_id);
      return;
    }
    setSessionId(null);
    setPicked(table);
    setLines(carry ?? []);
  }

  /** #65: open the picked table now that something is saved to it. */
  async function openPicked(table: TableRow): Promise<string | null> {
    const out = await action.run(() =>
      callable<{ session: { id: string; version: number }; created: boolean }>("billing", "openTable", { table_id: table.id, customer_name: customerName || "Walk-in" }),
    );
    if (!out) return null;
    setPicked(null);
    setSessionId(out.session.id);
    tables.reload();
    // #69: opened elsewhere first - load its bill with the typed lines on top, to check and save.
    if (!out.created) {
      loadedVersion.current = -1;
      flash(`Table ${table.table_no} was just opened on another device: its bill is loaded with your items added. Check it and save again.`);
      return null;
    }
    // A brand-new session has no saved lines to copy in, so mark it loaded.
    loadedSessionId.current = out.session.id;
    loadedVersion.current = out.session.version;
    return out.session.id;
  }

  /** Free an empty table that was opened by mistake (billing.releaseTable). */
  async function releaseTable() {
    if (!sessionId) return;
    const no = activeTable?.table_no;
    const out = await action.run(() => callable("billing", "releaseTable", { session_id: sessionId }));
    if (out) {
      loadedSessionId.current = null;
      setSessionId(null);
      setLines([]);
      tables.reload();
      flash(`Table ${no ?? ""} is free again`);
    }
  }

  /* F2: move the whole bill, or some of its items, to another table. */
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveTo, setMoveTo] = useState("");
  const [moveQty, setMoveQty] = useState<number[]>([]);
  const moveTarget = tables.data?.find((t) => t.id === moveTo);
  function openMove() {
    setMoveTo("");
    setMoveQty(lines.map(() => 0));
    setMoveOpen(true);
  }
  async function move(whole: boolean) {
    // The server moves what it has saved, so save what is on screen first.
    if (!sessionId || !(await pushSession())) return;
    const picks = moveQty.flatMap((qty, index) => (qty > 0 ? [{ index, item_id: lines[index].item_id, qty }] : []));
    const out = await action.run(() =>
      callable<{ table_no: string }>("billing", whole ? "moveTable" : "moveItems", { session_id: sessionId, to_table_id: moveTo, version: loadedVersion.current, lines: picks }),
    );
    if (!out) return;
    setMoveOpen(false);
    if (!whole) reloadTable(); // the bill's new lines and version
    tables.reload();
    flash(`${whole ? "Bill" : "Items"} moved to table ${out.table_no}`);
  }

  /** Push the working lines onto the session. Returns false if the write
   *  failed, so a caller that is about to bill can stop rather than charge
   *  for a stale basket. */
  async function pushSession(reason?: string): Promise<string | false> {
    // #71: saved items taken off (sent to the kitchen, or bar stock) are a void: ask why first.
    const byId = (ls: Line[]) => {
      const m = new Map<string, { name: string; qty: number }>();
      for (const l of ls) if (!l.order_ref) m.set(String(l.item_id), { name: l.item_name, qty: (m.get(String(l.item_id))?.qty ?? 0) + l.qty });
      return m;
    };
    const now = byId(lines);
    const off = [...byId(baseline.current)].flatMap(([k, b]) => (b.qty > (now.get(k)?.qty ?? 0) ? [`${b.qty - (now.get(k)?.qty ?? 0)} × ${b.name}`] : []));
    if (off.length && !reason) {
      setVoidAsk(off);
      return false;
    }
    const id = sessionId ?? (picked && (await openPicked(picked)));
    if (!id) return false;
    let stale = false;
    let released = false;
    const out = await action.run(() =>
      callable<TableSession>("queries", "saveTableSession", {
        id,
        version: loadedVersion.current,
        items: lines.map((l) => ({
          item_kind: l.item_kind,
          item_id: l.item_id,
          item_name: l.item_name,
          brand: l.brand,
          bottle_size: l.bottle_size,
          price: l.price,
          qty: l.qty,
          tax_rate: l.tax_rate,
          order_ref: l.order_ref ?? null,
        })),
        customer_name: customerName || "Walk-in",
        customer_phone: customerPhone || "-",
        void_reason: reason,
      }).catch((e) => {
        stale = /changed on another device/i.test(String(e?.message));
        released = e?.status === 404;
        if (released) throw new Error(`Table ${session.data?.table_no ?? ""} was released after 10 idle minutes. Tap it to reopen it; your items are kept.`);
        throw e;
      }),
    );
    // useAction.run resolves to null on failure and to the handler's value
    // otherwise; saveTableSession returns the session, so null means it failed.
    if (out === null) {
      // Changed on another device (R1-17): the server's message says so; show
      // the current bill with the cashier's additions kept, to check and save again.
      if (stale) reloadTable();
      if (released && session.data) {
        orphan.current = { tableId: session.data.table_id, lines };
        tables.reload();
      }
      return false;
    }
    loadedVersion.current = out.version!; // every save returns the bill's new version
    baseline.current = lines;
    return id;
  }

  /* #71: what the kitchen has served stays on the bill (the server refuses it too). */
  const servedOf = (l: Line) => (l.order_ref ? 0 : session.data?.served?.[String(l.item_id)] ?? 0);
  const [voidAsk, setVoidAsk] = useState<string[] | null>(null);
  const [voidReason, setVoidReason] = useState("");
  async function confirmVoid() {
    if (!(await pushSession(voidReason.trim()))) return;
    setVoidAsk(null);
    setVoidReason("");
    flash("Saved to the table");
    tables.reload();
  }

  // New food goes to the kitchen when the table is saved, so the button says so.
  const toKitchen = mode === "table" && unsaved(lines, baseline.current).some((l) => l.item_kind !== "alcohol");
  const saveLabel = toKitchen ? "Send to kitchen" : "Save to table";
  async function saveSession() {
    if (await pushSession()) {
      flash(toKitchen ? "Sent to the kitchen. Settle when the guests finish." : "Saved to the table");
      tables.reload();
    }
  }

  /**
   * Turn what was just settled into printable receipts.
   *
   * Built from the lines and the split preview that were on screen, not from a
   * re-fetch: bills are immutable, so what was settled is exactly what was
   * shown, and a customer waiting at the counter should not wait on a round
   * trip. `billNos` arrives in the same order as `split`.
   */
  function buildReceipts(billNos: string[]): ReceiptData[] {
    const when = invoiceDate(new Date());
    return split.map((g, i) => ({
      bill_no: billNos[i] ?? billNos[0] ?? "—",
      created_at: when,
      type: g.type,
      customer_name: customerName,
      customer_phone: customerPhone,
      payment_method: method,
      items: merged
        .filter((l) => (g.type === "ALCOHOL" ? l.item_kind === "alcohol" : l.item_kind !== "alcohol"))
        .map((l) => ({ item_name: l.item_name, qty: l.qty, price: l.price, line_total: lineTotal(l) })),
      subtotal: g.subtotal,
      tax: g.tax,
      discount: g.discount,
      round_off: g.roundOff,
      grand_total: g.total,
      ac_charge: g.acCharge,
      packing_charge: g.packingCharge,
      gst_rate: g.type === "FOOD" && gstNum > 0 ? gstNum : undefined,
    }));
  }

  /** Back out of Settle to the bill, to change a line before committing.
   *  Docked, the bill is already on screen, so only the sheet closes. */
  function backToBill() {
    setSettleOpen(false);
    if (!docked) setBillOpen(true);
  }

  /** Mount the receipts, then print once the browser has laid them out. */
  function printReceipts(receipts: ReceiptData[]) {
    setToPrint(receipts);
    void printWhenReady();
  }

  /* Print what the server STORED (lib/receipts): it prices every line from
     the menu, so a till holding a price changed since it loaded would
     otherwise print a slip that disagrees with the bill. The on-screen
     receipt is the fallback only if the saved bills cannot be read. The
     fallback is built now, before the caller clears the lines. */
  async function printSaved(ids: string[], billNos: string[]) {
    const fallback = buildReceipts(billNos);
    const saved = await fetchBills(ids);
    printReceipts(saved ? saved.map((b) => billToReceipt(b)) : fallback);
  }

  /* "Try again" must repeat the cashier's choice. It always retried as a plain
     Save, so a Save & print that failed once billed on the retry and printed
     nothing — the customer waiting for a receipt never got one. Same fix as
     the cafe till. */
  const lastPrintChoice = useRef(false);
  async function settle(doPrint: boolean) {
    if (lines.length === 0) return;
    lastPrintChoice.current = doPrint;
    let settled = false;

    if (mode === "table") {
      /* Bill what is on the screen.
         settleTable charges whatever the SERVER has saved against the session,
         while the receipt is printed from the lines in front of the cashier.
         Anything added since the last "Save to table" existed only locally, so
         without this flush the customer was charged for less than they ate and
         the paper disagreed with the bill. Pushing the lines first makes the
         two the same thing. */
      const id = await pushSession();
      if (!id) return;

      const out = await action.run(() =>
        callable<{ bills: Array<{ id: string; bill_no: string }> }>("billing", "settleTable", {
          session_id: id,
          version: loadedVersion.current,
          payment_method: method,
          discount: discountNum,
          gst_percent: gstNum,
          ...(isBar ? {} : { ac_hall: acCharge > 0, packing_charge: packingNum }),
          ...(owner ? { note: ownerNote.trim() } : {}),
        }),
      );
      if (out) {
        const nos = out.bills.map((b) => b.bill_no);
        if (doPrint) void printSaved(out.bills.map((b) => b.id), nos);
        flash(owner ? `Owner's account — ${nos.join(" and ")}, not charged` : `Settled — ${nos.join(" and ")}`);
        setLines([]);
        setSessionId(null);
        setOwnerNote("");
        if (owner) setMethod("Cash");
        setDiscount("0");
        setDiscountMode("amount");
        setAcHall(false);
        setPacking("0");
        setTendered("");
        clearCustomer();
        tables.reload();
        settled = true;
      }
    } else {
      const ref = await pending.begin({ signature: cartSignature, total: grandTotal, lines, discount, discountMode, acHall, packing });
      if (!ref) return;
      const out = await action.run(() =>
        callable<{ id: string; bill_no: string; deduplicated?: boolean }>("billing", "createBill", {
          type: isBar ? "ALCOHOL" : "FOOD",
          items: lines.map((l) => ({
            item_id: l.item_id,
            // `name` is the field the pricing code reads (lib/money.ts
            // computeFoodBill/computeAlcoholBill); item_name is the shape the
            // READ side returns. Sending the wrong one is rejected as
            // "Each item must have a name", so send both and stay compatible
            // with either direction.
            name: l.item_name,
            item_name: l.item_name,
            brand: l.brand,
            bottle_size: l.bottle_size,
            price: l.price,
            qty: l.qty,
          })),
          discount: discountNum,
          ...(isBar ? {} : { gst_percent: gstNum, ac_hall: acCharge > 0, packing_charge: packingNum }),
          payment_method: method,
          ...(owner ? { note: ownerNote.trim() } : {}),
          customer_name: customerName || "-",
          customer_phone: customerPhone || "-",
          // Stable across retries and reloads — see `pending` above.
          client_ref: ref,
        }),
      );
      if (out) {
        // Banked. The next sale is a new sale and needs its own key.
        pending.confirm(ref);
        if (doPrint) void printSaved([out.id], [out.bill_no]);
        // `deduplicated` means this exact cart had already been billed and the
        // server returned the original rather than charging twice. Say so, so
        // nobody takes the money a second time.
        flash(out.deduplicated ? `Already billed as ${out.bill_no} — not charged again` : owner ? `Owner's account — ${out.bill_no}, not charged` : `Bill ${out.bill_no} created`);
        setLines([]);
        setOwnerNote("");
        if (owner) setMethod("Cash");
        setDiscount("0");
        setDiscountMode("amount");
        setAcHall(false);
        setPacking("0");
        setTendered("");
        clearCustomer();
        settled = true;
      }
    }

    /* Only leave the settle screen when a bill actually exists.
       This used to close unconditionally. When the save failed — server
       restarting, database down, wifi dropped — the sheet shut, the basket
       was still sitting there, and the only sign of trouble was one line of
       server text rendered further up the menu column, usually scrolled out
       of sight. To the cashier the button did nothing at all, so they pressed
       it again, or took the money for a bill that was never written. The
       sheet now stays put and says what went wrong, right where they are
       looking. */
    if (settled) {
      setSettleOpen(false);
      setBillOpen(false);
    }
  }


  // Both null on a free table, so only look one up for an open session.
  const activeTable = sessionId ? tables.data?.find((t) => t.session_id === sessionId) : picked ?? undefined;

  /* The bill itself. Defined once and placed either in the docked panel or
     in the sheet — rendering it twice would mean two sets of the customer,
     phone and discount fields fighting over the same state. */
  /* #81: the lines (and customer) scroll; the adjusters and totals stay put
     above Settle in the docked panel. The sheet shows the three in order. */
  const billLines = (
    <>
          <ul className="till-lines">
            {lines.map((l, i) => (
              <li key={`${l.item_id}-${i}`}>
                <div className="till-line-text">
                  <strong title={l.item_name}>{l.item_name}</strong>
                  <span className="num">
                    {money(l.price)}
                    {l.tax_rate > 0 ? ` + ${l.tax_rate}% tax` : ""}
                  </span>
                  {l.order_ref && session.data?.order_nos?.[l.order_ref] && <small className="till-line-round">{session.data.order_nos[l.order_ref]}</small>}
                  {l.qty <= servedOf(l) && <small className="till-line-served">Served — can't be removed</small>}
                </div>
                <NumberStepper
                  value={l.qty}
                  min={servedOf(l)}
                  onChange={(q) => setQty(i, q)}
                  max={stockLeft(l.item_id) ?? undefined}
                  ariaLabel={`Quantity of ${l.item_name}`}
                />
                <strong className="num till-line-total">{money(lineTotal(l))}</strong>
              </li>
            ))}
          </ul>
    
          {/* #81: rarely used, so folded away; the bill and Settle get the room.
              M4: before a table is picked there is no bill to adjust. */}
          {needsTable ? (
            <p className="till-pick-first">Pick a table or start a Direct sale</p>
          ) : showCustomer || customerName || customerPhone ? (
            <>
              <Field label="Customer name (optional)">
                <Input value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
              </Field>
              <Field label="Phone (optional)">
                <Input value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} inputMode="tel" />
              </Field>
            </>
          ) : (
            <button type="button" className="till-link till-add-customer" onClick={() => setShowCustomer(true)}>+ Add customer</button>
          )}
    </>
  );
  const billAdjust = (
    <fieldset className="till-adjust" disabled={needsTable}>
          {!owner && (
          <Field
            label="Discount"
            error={discountProblem}
            hint={
              discountMode === "percent" && discountNum > 0
                ? `${Math.min(100, discountInput)}% of ${money(subtotal)} = ${money(discountNum)}`
                : undefined
            }
          >
            {(aria) => <div className="till-discount">
              <Input
                {...aria}
                value={discount}
                onChange={(e) => setDiscount(e.target.value)}
                inputMode="decimal"
                aria-label={discountMode === "percent" ? "Discount percentage" : "Discount in rupees"}
              />
              {/* Two buttons rather than a dropdown: it is a one-tap change on
                  a screen where the cashier already has a finger on the keypad. */}
              <div className="till-discount-mode" role="group" aria-label="Discount type">
                <button
                  type="button"
                  className={discountMode === "amount" ? "is-on" : ""}
                  onClick={() => setDiscountMode("amount")}
                  aria-pressed={discountMode === "amount"}
                >
                  ₹
                </button>
                <button
                  type="button"
                  className={discountMode === "percent" ? "is-on" : ""}
                  onClick={() => setDiscountMode("percent")}
                  aria-pressed={discountMode === "percent"}
                >
                  %
                </button>
              </div>
            </div>}
          </Field>
          )}
          {showCharges && (
            <div className="till-charges">
              <Field
                label="Packing charges"
                error={packingProblem}
                hint={chargesBlocked ? "Charges go on the food bill" : undefined}
              >
                <Input
                  value={packing}
                  onChange={(e) => setPacking(e.target.value)}
                  inputMode="decimal"
                  aria-label="Packing charges in rupees"
                  disabled={chargesBlocked}
                />
              </Field>
              {/* A real switch (role="switch"), the whole row is the tap target. */}
              <button
                type="button"
                role="switch"
                aria-checked={acHall && !chargesBlocked}
                className={`till-switch${acHall && !chargesBlocked ? " is-on" : ""}`}
                onClick={() => setAcHall((on) => !on)}
                disabled={chargesBlocked}
              >
                <span className="till-switch-label">AC Hall <span className="till-switch-amt">(+₹{AC_HALL_CHARGE})</span></span>
                <span className="till-switch-track" aria-hidden="true"><span className="till-switch-knob" /></span>
              </button>
            </div>
          )}
          {showGst && (
            <Field
              label="GST %"
              error={gstValid ? undefined : GST_ERROR}
              hint={gstValid && gstNum === 0 ? "No GST on this bill" : undefined} /* the totals show the CGST/SGST split */
            >
              <Input value={gst} onChange={(e) => setGst(e.target.value)} inputMode="numeric" aria-label="GST percentage" />
            </Field>
          )}
          <Field label="Payment mode">
            <Select value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="Cash">Cash</option>
              <option value="UPI">UPI</option>
              <option value="Card">Card</option>
              {mayOwner && <option value="OWNER">Owner&apos;s account (free)</option>}
            </Select>
          </Field>
          {owner && (
            <div className="till-note"><Field label="Note (optional)" hint="Who it was for. The owner sees this bill in their Owner's account list.">
              <Input value={ownerNote} onChange={(e) => setOwnerNote(e.target.value)} maxLength={200} />
            </Field></div>
          )}
    </fieldset>
  );
  const billTotals = (
          <dl className="till-totals">
            <dt>Subtotal</dt>
            <dd className="num">{money(subtotal)}</dd>
            {discountNum > 0 && (
              <>
                <dt>Discount</dt>
                <dd className="num">−{money(discountNum)}</dd>
              </>
            )}
            {acCharge > 0 && (
              <>
                <dt>AC Hall Charges</dt>
                <dd className="num">{money(acCharge)}</dd>
              </>
            )}
            {packingNum > 0 && (
              <>
                <dt>Packing Charges</dt>
                <dd className="num">{money(packingNum)}</dd>
              </>
            )}
            {foodGstTax > 0 && (
              <>
                <dt>CGST {gstNum / 2}%</dt>
                <dd className="num">{money(gstHalves.cgst)}</dd>
                <dt>SGST {gstNum / 2}%</dt>
                <dd className="num">{money(gstHalves.sgst)}</dd>
              </>
            )}
            {barTax > 0 && (
              <>
                <dt>{foodGstTax > 0 ? "Bar tax" : "Tax"}</dt>
                <dd className="num">{money(barTax)}</dd>
              </>
            )}
            {roundOff !== 0 && (
              <>
                <dt>Round off</dt>
                <dd className="num">{roundOff > 0 ? "+" : "−"}{money(Math.abs(roundOff))}</dd>
              </>
            )}
            {owner && <dt className="till-owner">Owner&apos;s account — not charged</dt>}
            <dt className="is-total">{owner ? "Payable" : "Total"}</dt>
            <dd className="is-total num">{money(grandTotal)}</dd>
          </dl>
  );
  const billBody = <>{billLines}{billAdjust}{billTotals}</>;
  const saveButton = mode === "table" && (
    <Button large={docked} onClick={saveSession} disabled={action.busy || needsTable || !dirty}>{saveLabel}</Button>
  );

  return (
    <div className={`till${isBar ? " is-bar" : ""}`}>
      {/* The menu side. Wrapped so the docked layout is a clean two-cell
          grid: with these as loose children the full-height bill panel
          spanned every row and stretched them, leaving a gap above the
          mode tabs. */}
      <div className="till-main">
        <header className="till-head">
          <h1>{isBar ? "Bar billing" : "Food billing"}</h1>
          <Segmented
          value={mode}
          onChange={(m) => leave(() => {
            setMode(m);
            setLines([]);
            setSessionId(null);
            setPicked(null);
          })}
          options={[
            { value: "table" as const, label: "Table" },
            { value: "direct" as const, label: "Direct sale" },
          ]}
          />
          {mode === "table" && picked && (
            <p className="till-session-note">
              Table {picked.table_no} selected. It opens when you save items to it.{" "}
              {!docked && !billOpen && lines.length > 0 && (
                <button type="button" className="till-link" onClick={saveSession} disabled={action.busy}>
                  {saveLabel}
                </button>
              )}
            </p>
          )}
          {mode === "table" && sessionId && (
            <p className="till-session-note">
              Table {activeTable?.table_no ?? session.data?.table_no} is open.{" "}
              {!docked && !billOpen && (
                <>
                  <button type="button" className="till-link" onClick={saveSession} disabled={action.busy}>
                    {saveLabel}
                  </button>
                  {" · "}
                </>
              )}
              {lines.length > 0 && (
                <>
                  <button type="button" className="till-link" onClick={openMove} disabled={action.busy}>
                    Move
                  </button>
                </>
              )}
              {/* Opened by mistake, or just to look: free it again. Only while
                  nothing is on it — anything with a line is a sale and settles. */}
              {lines.length === 0 && (sessionLines?.length ?? 0) === 0 && (
                <>
                  <button type="button" className="till-link" onClick={releaseTable} disabled={action.busy}>
                    Release table
                  </button>
                </>
              )}
            </p>
          )}
          {isBar && <p className="till-taxnote">Every drink is taxed at its own rate. Food on a table bill takes the GST % set on the bill.</p>}
        </header>

        {mode === "table" && (
          <section className="till-tables" aria-label="Tables">
            {tables.initial ? (
              <Spinner label="Loading tables" />
            ) : (
              <div className="till-table-strip">
                {[...(tables.data ?? [])].sort(byTableNo).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`till-table${t.status === "open" ? " is-open" : ""}${t.pending ? " is-pending" : ""}${t.id === activeTable?.id ? " is-active" : ""}`}
                    onClick={() => openTable(t)}
                  >
                    <strong>{t.table_no}</strong>
                    {t.status === "open" ? (
                      <>
                        <span className="num">{money(t.payable ?? t.grand_total)}</span>
                        <em className="num">{plural(t.item_count, "item")}</em>
                      </>
                    ) : (
                      <span>{plural(t.seats, "seat")}</span>
                    )}
                    {!!t.pending && <b className="till-table-pending">{t.pending} pending</b>}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        <MenuFilter
          search={search}
          onSearch={setSearch}
          label="Search the menu"
          value={categoryId}
          onChange={setCategoryId}
          categories={menuChips(categories.data ?? [], items.data ?? [])}
        />

        {items.error && <ErrorNote message={items.error} onRetry={items.reload} />}
        {action.error && <ErrorNote message={action.error} />}
        <PendingSaleBanner pending={pending} onRestore={restoreSale} />
        {restored && (
          <p className="till-session-note" role="status">
            {restored}{" "}
            <button type="button" className="till-link" onClick={() => setRestored(null)}>OK</button>
          </p>
        )}
        {lost && (
          <p className="till-session-note" role="status">
            {lost}{" "}
            <button type="button" className="till-link" onClick={() => setLost(null)}>Discard</button>
          </p>
        )}

        {items.initial ? (
          <Spinner label="Loading the menu" />
        ) : visibleItems.length === 0 ? (
          <EmptyState title="Nothing matches" hint="Try a different search or category." />
        ) : (
          <div className="till-grid">
            {visibleItems.map((item) => {
              const soldOut = item.stock_qty !== null && item.stock_qty <= 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`till-item${soldOut ? " is-out" : ""}`}
                  onClick={() => !soldOut && addItem(item)}
                  disabled={soldOut}
                >
                  {/* The catalog carries a photo for every dish. A cook or a new
                      server recognises "Hyderabadi Tandoori (Half)" by sight far
                      faster than by reading it off a wall of near-identical
                      names. Decorative, so alt is empty; lazy so opening the bar
                      does not fetch 200 images at once. */}
                  {item.image_url && (
                    <span className="till-item-photo">
                      <DishPhoto src={item.image_url} width={480} height={300} />
                    </span>
                  )}
                  <span className="till-item-name">{item.name}</span>
                  {(item.brand || item.bottle_size) && (
                    <span className="till-item-sub">{[item.brand, item.bottle_size].filter(Boolean).join(" · ")}</span>
                  )}
                  <span className="till-item-price num">{money(item.price)}</span>
                  {item.stock_qty !== null && (
                    <span className={`till-item-stock${soldOut ? " is-out" : ""}`}>
                      {soldOut ? "Sold out" : `${item.stock_qty} left`}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Always-visible running total, thumb-reachable. Only when the bill is
            in a sheet: docked, this fixed bar sits on top of the bill panel's
            own Settle button, and its only job — opening a sheet that is not
            rendered — is already done by the panel being permanently visible. */}
        {!docked && lines.length > 0 && (
          <button type="button" className="till-bar" onClick={() => setBillOpen(true)}>
            <span className="till-bar-count num">{itemCount}</span>
            <span>View bill</span>
            <strong className="num">{money(grandTotal)}</strong>
          </button>
        )}

      </div>

      {docked ? (
        /* The bill lives beside the menu, always visible — what a cashier at a
           counter terminal expects. It is the same markup as the sheet below,
           rendered once, in whichever container this screen width calls for. */
        <aside className="till-cart" aria-label="Current bill">
          <header className="till-cart-head">
            <strong>{mode === "direct" ? "Counter sale" : activeTable ? `Table ${activeTable.table_no}` : "No table selected"}</strong>
            <span>{plural(itemCount, "item")}</span>
          </header>
          <div className="till-cart-body">{billLines}</div>
          <footer className="till-cart-foot">
            {billAdjust}
            {billTotals}
            <div className="till-cart-actions">
              {saveButton}
              <Button variant="primary" large onClick={() => setSettleOpen(true)} disabled={!canSettle}>
                Settle {money(grandTotal)}
              </Button>
            </div>
          </footer>
        </aside>
      ) : (
        <Sheet
          open={billOpen}
          onClose={() => setBillOpen(false)}
          title={mode === "direct" ? "Counter sale" : activeTable ? `Table ${activeTable.table_no} bill` : "No table selected"}
          subtitle={plural(itemCount, "item")}
          footer={
            <>
              <Button onClick={() => setBillOpen(false)}>Keep adding</Button>
              {saveButton}
              <Button variant="primary" onClick={() => setSettleOpen(true)} disabled={!canSettle}>
                Settle {money(grandTotal)}
              </Button>
            </>
          }
        >
          {billBody}
        </Sheet>
      )}


      <Sheet
        open={!!leaving}
        onClose={() => setLeaving(null)}
        title={`Unsaved items on table ${activeTable?.table_no ?? ""}`}
        footer={
          <>
            <Button onClick={() => setLeaving(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => { leaving?.(); setLeaving(null); }}>Discard</Button>
            <Button variant="primary" disabled={action.busy} onClick={async () => { if (await pushSession()) { leaving?.(); setLeaving(null); } }}>
              {saveLabel}
            </Button>
          </>
        }
      >
        <p>Items added to this table have not been saved to its bill.</p>
      </Sheet>

      <Sheet
        open={!!voidAsk}
        onClose={() => setVoidAsk(null)}
        title="Remove sent items?"
        subtitle="These have gone to the kitchen. The owner sees each removal and its reason in the audit log."
        footer={
          <>
            <Button onClick={() => setVoidAsk(null)}>Cancel</Button>
            <Button variant="primary" disabled={action.busy || !voidReason.trim()} onClick={confirmVoid}>
              Remove and save
            </Button>
          </>
        }
      >
        <ul className="till-void-list">{voidAsk?.map((t) => <li key={t}>{t}</li>)}</ul>
        <div className="till-void-reasons">
          {VOID_REASONS.map((r) => (
            <Button key={r} variant={voidReason === r ? "primary" : "secondary"} aria-pressed={voidReason === r} onClick={() => setVoidReason(r)}>
              {r}
            </Button>
          ))}
        </div>
        <Field label="Reason">
          <Input value={voidReason} onChange={(e) => setVoidReason(e.target.value)} maxLength={300} />
        </Field>
      </Sheet>

      <Sheet
        open={moveOpen}
        onClose={() => setMoveOpen(false)}
        title={`Move from table ${activeTable?.table_no ?? ""}`}
        subtitle="The whole bill to a free table, or some items to any table"
        footer={
          <>
            <Button onClick={() => move(true)} disabled={action.busy || !moveTarget || moveTarget.status === "open"}>
              Move whole table
            </Button>
            <Button variant="primary" onClick={() => move(false)} disabled={action.busy || !moveTarget || !moveQty.some((q) => q > 0)}>
              Move items
            </Button>
          </>
        }
      >
        <Field label="To table">
          <Select value={moveTo} onChange={(e) => setMoveTo(e.target.value)}>
            <option value="">Choose a table</option>
            {[...(tables.data ?? [])].sort(byTableNo).filter((t) => t.session_id !== sessionId).map((t) => (
              <option key={t.id} value={t.id}>
                {t.table_no} {t.status === "open" ? "(open)" : "(free)"}
              </option>
            ))}
          </Select>
        </Field>
        {lines.map((l, i) => (
          <div key={i} className="till-move-line">
            <span>{l.item_name}</span>
            <NumberStepper value={moveQty[i] ?? 0} max={l.qty} onChange={(q) => setMoveQty((prev) => prev.map((x, k) => (k === i ? q : x)))} ariaLabel={`Move how many ${l.item_name}`} />
          </div>
        ))}
      </Sheet>

      <Sheet
        open={settleOpen}
        onClose={() => setSettleOpen(false)}
        title="Settle"
        subtitle={split.length > 1 ? "This creates two separate bills: food (GST) and bar." : "Bills can never be edited afterwards."}
        footer={
          /* Three ways out, as the Flask till had. Edit first, because this is
             the last screen before a bill becomes immutable and the commonest
             reason to be here having second thoughts is a wrong line. Then
             Save on its own — a staff meal or a re-settle does not need paper
             and the roll is not free — and Save & print, which is what most
             customers get. */
          <>
            <Button onClick={backToBill} disabled={action.busy}>
              Edit
            </Button>
            <Button onClick={() => settle(false)} disabled={action.busy || cashShort}>
              {action.busy ? "Saving…" : "Save"}
            </Button>
            <Button variant="primary" onClick={() => settle(true)} disabled={action.busy || cashShort}>
              {action.busy ? "Settling…" : `Save & print ${money(grandTotal)}`}
            </Button>
          </>
        }
      >
        {/* Failures belong on the screen the cashier is actually looking at.
            `settleFailed` is deliberately plain: the raw server text can be
            anything from "boom" to a Postgres error code, which tells a
            cashier nothing about whether the customer has been charged. */}
        {action.error && (
          <ErrorNote
            message={`This bill was not confirmed. ${action.error} Press Try again: the same sale is never billed twice.`}
            onRetry={() => settle(lastPrintChoice.current)}
          />
        )}
        {split.map((g) => (
          <Card key={g.type} className="till-split">
            <strong>{g.type === "ALCOHOL" ? "Alcohol bill" : "Food bill"}</strong>
            <dl className="till-totals">
              <dt>Subtotal</dt>
              <dd className="num">{money(g.subtotal)}</dd>
              {g.acCharge > 0 && (
                <>
                  <dt>AC Hall Charges</dt>
                  <dd className="num">{money(g.acCharge)}</dd>
                </>
              )}
              {g.packingCharge > 0 && (
                <>
                  <dt>Packing Charges</dt>
                  <dd className="num">{money(g.packingCharge)}</dd>
                </>
              )}
              <dt>Tax</dt>
              <dd className="num">{g.tax > 0 ? money(g.tax) : "None"}</dd>
              {discountNum > 0 && (
                <>
                  <dt>Discount share</dt>
                  <dd className="num">−{money(g.discount)}</dd>
                </>
              )}
              {owner && <dt className="till-owner">Owner&apos;s account — not charged</dt>}
              <dt className="is-total">{owner ? "Payable" : "Bill total"}</dt>
              <dd className="is-total num">{money(g.total)}</dd>
            </dl>
          </Card>
        ))}

        {/* Cash only: what the customer handed over, and what to give back.
            Doing this arithmetic in your head at a busy counter is where short
            change comes from. Card and UPI are always exact, so the fields
            would only be noise. */}
        {method === "Cash" && (
          <div className="till-cash">
            <Field label="Cash received (₹)" hint="Leave blank if it is exact">
              <Input
                value={tendered}
                onChange={(e) => setTendered(e.target.value)}
                inputMode="decimal"
                placeholder={grandTotal.toFixed(2)}
              />
            </Field>

            <div className="till-quickcash">
              {quickCash.map((amount) => (
                <button key={amount} type="button" onClick={() => setTendered(String(amount))}>
                  ₹{amount}
                </button>
              ))}
              <button type="button" onClick={() => setTendered(grandTotal.toFixed(2))}>
                Exact
              </button>
            </div>

            {tenderedNum > 0 && (
              <p className={`till-change${tenderedNum < grandTotal ? " is-short" : ""}`} role="status">
                {tenderedNum < grandTotal ? (
                  <>
                    Short by <strong className="num">{money(grandTotal - tenderedNum)}</strong>
                  </>
                ) : (
                  <>
                    Change due <strong className="num">{money(tenderedNum - grandTotal)}</strong>
                  </>
                )}
              </p>
            )}
          </div>
        )}
      </Sheet>

      {toast && <Toast message={toast} />}

      {/* Off-screen; exists only so the printer has something to render. */}
      <PrintArea receipts={toPrint} />
    </div>
  );
}
