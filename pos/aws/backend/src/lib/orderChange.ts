/**
 * Waiter order edits (25 Dec 2026, migration 024): what changed between two
 * versions of an order, and the prices an edited order keeps.
 *
 * Pure functions: no database. The handlers (waiter.ts, qrOrdersAdmin.ts) do
 * the locking and the writes.
 */
import { lineTaxPaise, round2, toPaise } from "./money";

/** One line of a qr_orders.items list, as lib/qrLines stores it. */
export interface OrderLine {
  itemId: string;
  itemName: string;
  kind: string;
  qty: number;
  price: number;
  taxRate: number;
  lineTotal: number;
  note?: string | null;
  brand?: string;
  bottleSize?: string;
}

/** What an edit adds and removes, per dish (quantities summed per item). */
export interface OrderDiff {
  added: Array<{ itemId: string; name: string; qty: number; note: string }>;
  removed: Array<{ itemId: string; name: string; qty: number }>;
}

/**
 * The change from `before` to `after`, per dish. Lines of one dish are summed,
 * so splitting a line in two is no change; a note on its own is no change
 * either (the kitchen cooks quantities). Added dishes carry the new list's
 * notes for that dish, so the kitchen sees "no onion" next to "+ 1".
 */
export function diffOrderLines(before: OrderLine[], after: OrderLine[]): OrderDiff {
  const sum = (lines: OrderLine[]) => {
    const m = new Map<string, { name: string; qty: number; notes: string[] }>();
    for (const l of lines) {
      const e = m.get(l.itemId) ?? { name: l.itemName, qty: 0, notes: [] };
      e.qty += Number(l.qty) || 0;
      if (l.note) e.notes.push(String(l.note));
      m.set(l.itemId, e);
    }
    return m;
  };
  const was = sum(before);
  const now = sum(after);
  const diff: OrderDiff = { added: [], removed: [] };
  const ids = [...now.keys(), ...[...was.keys()].filter((id) => !now.has(id))];
  for (const id of ids) {
    const a = now.get(id);
    const b = was.get(id);
    const d = (a?.qty ?? 0) - (b?.qty ?? 0);
    if (d > 0) diff.added.push({ itemId: id, name: (a ?? b)!.name, qty: d, note: a?.notes.join("; ") ?? "" });
    else if (d < 0) diff.removed.push({ itemId: id, name: (b ?? a)!.name, qty: -d });
  }
  return diff;
}

export const isNoChange = (d: OrderDiff): boolean => d.added.length === 0 && d.removed.length === 0;

/**
 * A dish already on the order keeps the price and tax rate it was ordered at
 * (a menu change mid-meal never re-prices what the table already has); a new
 * dish keeps the menu price it was priced at. Line totals are recomputed.
 */
export function keepOriginalPrices<T extends OrderLine>(current: OrderLine[], priced: T[]): T[] {
  const old = new Map<string, OrderLine>();
  for (const l of current) if (!old.has(l.itemId)) old.set(l.itemId, l);
  return priced.map((l) => {
    const o = old.get(l.itemId);
    if (!o) return l;
    const price = round2(Number(o.price));
    return { ...l, price, taxRate: Number(o.taxRate) || 0, lineTotal: round2(price * l.qty) };
  });
}

/** An order's totals by the one per-line rule (lib/qrLines priceQrLines). */
export function orderTotals(lines: OrderLine[]): { subtotal: number; tax: number; grandTotal: number } {
  let subP = 0;
  let taxP = 0;
  for (const l of lines) {
    const p = toPaise(l.lineTotal);
    subP += p;
    taxP += lineTaxPaise(p, Number(l.taxRate) || 0);
  }
  return { subtotal: subP / 100, tax: taxP / 100, grandTotal: (subP + taxP) / 100 };
}
