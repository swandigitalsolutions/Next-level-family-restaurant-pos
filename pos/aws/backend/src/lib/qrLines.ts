/**
 * The table-order menu and line pricing, shared by the guest QR API
 * (handlers/http/qrApi.ts) and the waiter tablet (handlers/callable/waiter.ts).
 * A waiter order is a qr_orders row, so it must be offered and priced exactly
 * as a guest's: one copy of these rules, not two.
 *
 * Prices are ALWAYS re-read from `catalog` (invariant I7). Anything the client
 * sends for price, name, kind, tax or total is ignored.
 */
import type { Pool, PoolClient } from "pg";
import { MAX_QR_LINE_QTY } from "./config";
import { round2, lineTaxPaise, toPaise } from "./money";
import { posImageUrl } from "./assetUrl";
import { INVISIBLE_CHARS } from "./cleanText";

type Db = Pool | PoolClient;

/** A line the caller cannot have: the message is safe to show as it is. */
export class QrLineError extends Error {}

export interface QrMenuItem {
  id: string; kind: "food" | "alcohol"; name: string; price: number; tax_rate: number;
  brand: string | null; bottle_size: string | null; image_url: string | null; available: boolean;
}
export interface QrMenuCategory { category: string; items: QrMenuItem[] }

const inStock = (r: any) => r.stock_qty === null || r.stock_qty === undefined || Number(r.stock_qty) > 0;

/** Every active restaurant food and bar item, grouped by category: food first,
 * then bar, each in category order, items by name. Cafe-till items are never
 * on a table menu. */
/** #78: `guest` (the table QR menu) never lists bar items; the waiter's does. */
export async function buildQrMenu(db: Db, opts: { guest?: boolean } = {}): Promise<QrMenuCategory[]> {
  const menu = (kind: string) => db.query(
    `SELECT i.*, c.name AS live_category FROM catalog i LEFT JOIN categories c ON c.id = i.category_id AND c.status = 'active'
      WHERE i.kind = $1 AND i.status = 'active' ORDER BY i.category_sort, i.name_lower LIMIT 3000`, [kind]);
  const [foodItems, alcItems] = await Promise.all([menu("food"), opts.guest ? { rows: [] } : menu("alcohol")]);
  const groups = new Map<string, { category: string; sort: [number, number]; items: QrMenuItem[] }>();
  // B12: a deleted category's items go under one "Uncategorised" group, last.
  const bucket = (r: any, kind: number) => {
    const [name, sort]: [string, [number, number]] = r.live_category === null ? ["Uncategorised", [2, 0]] : [r.live_category, [kind, r.category_sort ?? 0]];
    if (!groups.has(name)) groups.set(name, { category: name, sort, items: [] });
    return groups.get(name)!;
  };
  for (const r of foodItems.rows) {
    bucket(r, 0).items.push({ id: r.id, kind: "food", name: r.name, price: round2(Number(r.price)), tax_rate: 0, brand: null, bottle_size: null, image_url: posImageUrl(r.image_path), available: r.status === "active" && inStock(r) });
  }
  for (const r of alcItems.rows) {
    bucket(r, 1).items.push({ id: r.id, kind: "alcohol", name: r.name, price: round2(Number(r.price)), tax_rate: Number(r.tax_rate) || 0, brand: r.brand ?? null, bottle_size: r.bottle_size ?? null, image_url: posImageUrl(r.image_path), available: r.status === "active" && inStock(r) });
  }
  return [...groups.values()].sort((a, b) => a.sort[0] - b.sort[0] || a.sort[1] - b.sort[1])
    .map((g) => ({ category: g.category, items: g.items.sort((a, b) => String(a.name).localeCompare(b.name)) }));
}

export interface QrLine {
  kind: "food" | "alcohol"; itemId: string; itemName: string; brand: string; bottleSize: string;
  price: number; qty: number; taxRate: number; lineTotal: number; note?: string;
}
export interface PricedQrLines { lines: QrLine[]; subtotal: number; tax: number; grandTotal: number }

export const MAX_LINE_NOTE = 140;

/** A line note as stored: trimmed, control characters removed, at most
 * MAX_LINE_NOTE characters. Empty becomes undefined (no key on the line). */
export function cleanLineNote(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(INVISIBLE_CHARS, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  if (s.length > MAX_LINE_NOTE) throw new QrLineError(`An item note can be at most ${MAX_LINE_NOTE} characters.`);
  return s;
}

/**
 * Price the requested lines from the catalog. Throws QrLineError, with a
 * message for the person ordering, on the first line that cannot be ordered.
 * `notes: true` keeps a per-line note (the waiter tablet); the guest QR path
 * leaves it off and its lines carry no note key, as before.
 */
export async function priceQrLines(db: Db, rawItems: unknown[], opts: { notes?: boolean; guest?: boolean } = {}): Promise<PricedQrLines> {
  const lines: QrLine[] = []; let subtotal = 0; let taxTotal = 0;
  for (const raw of rawItems as any[]) {
    if (!raw || typeof raw !== "object") throw new QrLineError("That order contains an invalid item.");
    const itemId = String(raw.id || "");
    const qty = Number(raw.qty);
    // Integer, not merely finite: a qty of 2.5 priced a real line at half a
    // portion and put a fractional quantity on the kitchen ticket. Track A
    // parses this with int(); matching it keeps the two in step.
    if (!itemId || !Number.isInteger(qty)) throw new QrLineError("That order contains an invalid item.");
    if (qty <= 0 || qty > MAX_QR_LINE_QTY) throw new QrLineError(`Quantity must be between 1 and ${MAX_QR_LINE_QTY}.`);
    const r = (await db.query("SELECT * FROM catalog WHERE id=$1", [itemId])).rows[0];
    // The table menu offers only restaurant food and bar items; a cafe-till
    // product is not on it, so an id for one is not a real order.
    if (!r || r.status !== "active" || r.kind === "cafe") throw new QrLineError("One of the items is no longer available. Please refresh the menu.");
    // The catalog decides what a line is, never the browser. Trusting the
    // client's `kind` let a guest send a beer as "food": no tax on it, and
    // it settled onto the FOOD bill series (README rule 2).
    const kind = r.kind === "alcohol" ? "alcohol" : "food";
    if (opts.guest && kind === "alcohol") throw new QrLineError("Drinks from the bar are ordered through our staff, not the table menu.");
    if (r.stock_qty !== null && r.stock_qty !== undefined && Number(r.stock_qty) <= 0) throw new QrLineError(`${r.name} just sold out. Please remove it and try again.`);
    const price = round2(Number(r.price));
    const taxRate = kind === "alcohol" ? Number(r.tax_rate) || 0 : 0;
    const lineTotal = round2(price * qty);
    // Per line, half-up in whole paise: the one rule shared with the tills,
    // the bills and the guest's cart (lib/money lineTaxPaise, web lib/billMath).
    subtotal += lineTotal; taxTotal += lineTaxPaise(toPaise(lineTotal), taxRate) / 100;
    const line: QrLine = { kind, itemId, itemName: r.name, brand: kind === "alcohol" ? r.brand ?? "" : "", bottleSize: kind === "alcohol" ? r.bottle_size ?? "" : "", price, qty, taxRate, lineTotal };
    if (opts.notes) {
      const note = cleanLineNote(raw.note);
      if (note) line.note = note;
    }
    lines.push(line);
  }
  subtotal = round2(subtotal); taxTotal = round2(taxTotal);
  return { lines, subtotal, tax: taxTotal, grandTotal: round2(subtotal + taxTotal) };
}
