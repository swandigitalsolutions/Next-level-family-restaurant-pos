/**
 * Money math + validation, ported 1:1 from backend/app.py so the Firebase
 * version bills identical amounts to the Flask version.
 *
 * Rounding note: backend/app.py uses Python round(x, 2) (half-to-even);
 * frontend/js/billing.js uses Math.round(x*100)/100 (half-up). Every amount in
 * this domain is non-negative and prices are INR (mostly integers), so the two
 * agree on every realistic input. We match the frontend convention here — no
 * Number.EPSILON nudge — because that is what the cashier saw in the cart.
 */
import { AC_HALL_CHARGE, MAX_PACKING_CHARGE } from "./config";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** Sanity caps for counter/session billing lines (see config.ts). Kept here to
 * avoid a circular import; must match config.MAX_BILL_LINE_QTY / MAX_BILL_LINES. */
const MAX_LINE_QTY = 999;
const MAX_LINES = 200;

/** Largest amount a bill column holds (numeric(10,2) in 001_init.sql). A total
 * past it is a typo, not a sale, and must be refused here with a sentence —
 * reaching Postgres it is a "numeric field overflow" 500 at the till. */
export const MAX_BILL_AMOUNT = 99_999_999.99;

function assertFits(amount: number, what: string): void {
  if (!Number.isFinite(amount) || amount > MAX_BILL_AMOUNT) {
    throw new ValidationError(`${what} is too large — please check the prices and quantities`);
  }
}

/** The payment methods the tills (Billing, Cafe) and the Website-orders screen
 * offer. The method is stored on an append-only bill, so anything else (a
 * made-up name, 5,000 characters) would sit in the books for good. Case and
 * surrounding spaces are forgiven (the website screen sends lowercase); the
 * stored spelling is the one the tills use. Missing means Cash, as before. */
export const PAYMENT_METHODS = ["Cash", "Card", "UPI"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export function paymentMethodOf(raw: unknown): PaymentMethod {
  if (raw === undefined || raw === null || raw === "") return "Cash";
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const found = PAYMENT_METHODS.find((m) => m.toLowerCase() === s);
  if (!found) throw new ValidationError("payment_method must be Cash, Card or UPI");
  return found;
}

/** #76: the no-charge "Owner's account" settle mode, kept apart from the tills' methods. */
export const OWNER_ACCOUNT = "OWNER";
export const isOwnerAccount = (raw: unknown) => typeof raw === "string" && raw.trim().toUpperCase() === OWNER_ACCOUNT;

export function round2(x: number): number {
  return Math.round((Number(x) || 0) * 100) / 100;
}

/** backend/app.py to_float */
export function toFloat(
  value: unknown,
  fieldName: string,
  allowNegative = false,
): number {
  const val = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(val)) {
    throw new ValidationError(`${fieldName} must be a valid number`);
  }
  if (!allowNegative && val < 0) {
    throw new ValidationError(`${fieldName} cannot be negative`);
  }
  return round2(val);
}

/** backend/app.py to_positive_int, minus one inherited behaviour: Python's
 * int() truncated a float, so a till line of qty 2.5 was billed (and taken off
 * stock) as 2, and 1.9 as 1, with nothing to say so. The guest QR route already
 * refused fractions; a staff bill now does the same instead of guessing. */
export function toPositiveInt(value: unknown, fieldName: string): number {
  let val: number;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new ValidationError(`${fieldName} must be a whole number`);
    val = value;
  } else if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    val = parseInt(value.trim(), 10);
  } else {
    throw new ValidationError(`${fieldName} must be a valid integer`);
  }
  if (!Number.isFinite(val) || val <= 0) {
    throw new ValidationError(`${fieldName} must be greater than zero`);
  }
  return val;
}

/** backend/app.py to_optional_stock — blank/null means "not tracked". */
export function toOptionalStock(value: unknown, fieldName: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  let val: number;
  if (typeof value === "number") {
    val = Math.trunc(value);
  } else if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    val = parseInt(value.trim(), 10);
  } else {
    throw new ValidationError(`${fieldName} must be a whole number`);
  }
  if (val < 0) throw new ValidationError(`${fieldName} cannot be negative`);
  return val;
}

// ---------------------------------------------------------------------------
// GST on the post-discount value (T-06).
//
// Under the CGST Act s.15(3)(a), a discount shown on the invoice at the time
// of supply reduces the taxable value. So a bar bill's discount is spread over
// its lines first, and each line is taxed on (line total − its share). All of
// it runs in integer paise: the shares add up to exactly the discount entered,
// and a tax of exactly half a paisa rounds up (half-up), with no binary-float
// drift. Tax is rounded per line, the same rule as the website's paise pricing
// and the integrity check in tools/verify/db-integrity.cjs.

export const toPaise = (x: unknown): number => Math.round((Number(x) || 0) * 100);

/** Split `totalPaise` over `weights` pro-rata, in whole paise (largest remainder).
 * Each share lies between the floor and the ceiling of its exact pro-rata
 * value, so with total ≤ Σ weights no share exceeds its own weight. Ties go
 * to the earlier line. */
export function allocatePaise(totalPaise: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!sum || !totalPaise) return weights.map(() => 0);
  const exact = weights.map((w) => (totalPaise * w) / sum);
  const shares = exact.map((x) => Math.floor(x));
  let left = totalPaise - shares.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) shares[order[k][1]] += 1;
  return shares;
}

/** Half-up tax on a whole-paise amount at a percentage rate (up to 3 decimals). */
export function lineTaxPaise(taxablePaise: number, ratePct: number, gst = false): number {
  const r = Math.round((Number(ratePct) || 0) * 1000);
  // #44 GST: CGST and SGST are each rounded to the paisa (half up) and are
  // equal on the invoice; the tax is the two together. The bar's tax is one figure.
  return gst ? 2 * Math.round((taxablePaise * r) / 200000) : Math.round((taxablePaise * r) / 100000);
}

export interface LineTax { discount: number; taxableValue: number; taxAmount: number }

/** Spread `discount` over the lines and tax each on what is left. Amounts in rupees. */
export function taxAfterDiscount(lines: Array<{ lineTotal: unknown; taxRate?: unknown }>, discount: unknown, gst = false): { tax: number; perLine: LineTax[] } {
  const totals = lines.map((l) => toPaise(l.lineTotal));
  const shares = allocatePaise(toPaise(discount), totals);
  let taxP = 0;
  const perLine = lines.map((l, i) => {
    const taxable = totals[i] - shares[i];
    const t = lineTaxPaise(taxable, Number(l.taxRate) || 0, gst);
    taxP += t;
    return { discount: shares[i] / 100, taxableValue: taxable / 100, taxAmount: t / 100 };
  });
  return { tax: taxP / 100, perLine };
}

/** The GST rate a cashier chose for a food or cafe bill: a GST slab, or nothing for none. */
export const GST_SLABS = [0, 5, 12, 18, 28];
export function gstPercentOf(raw: unknown): number {
  if (raw == null || raw === "") return 0;
  const s = typeof raw === "number" || typeof raw === "string" ? String(raw).trim() : "";
  if (!/^\d{1,2}$/.test(s) || !GST_SLABS.includes(Number(s))) {
    throw new ValidationError(`GST must be one of ${GST_SLABS.join(", ")}%`);
  }
  return Number(s);
}

/** The round-off that brings a payable amount (whole paise, ≥ 0) to the nearest
 * rupee, half-up: 20850 → +50, 20849 → −49. A till collects whole rupees. */
export function roundOffPaise(payablePaise: number): number {
  return Math.floor((payablePaise + 50) / 100) * 100 - payablePaise;
}

/** 25 Dec 2026: the two charges a FOOD bill may carry, in rupees (migration 023). */
export interface BillCharges { ac: number; packing: number }
export const NO_CHARGES: BillCharges = Object.freeze({ ac: 0, packing: 0 }) as BillCharges;

const PACKING_ERROR = `Packing charges must be between ₹0 and ₹${MAX_PACKING_CHARGE.toLocaleString("en-IN")}.`;

/** What the till asked for: AC Hall on (only a real `true` counts; the amount
 * is the server's AC_HALL_CHARGE) and a packing charge 0..MAX_PACKING_CHARGE,
 * to the paisa. Missing or empty packing is none. */
export function billChargesOf(acHall: unknown, packing: unknown): BillCharges {
  const ac = acHall === true ? AC_HALL_CHARGE : 0;
  if (packing == null || packing === "") return { ac, packing: 0 };
  const raw = typeof packing === "string" ? Number(packing.trim()) : typeof packing === "number" ? packing : NaN;
  if (!Number.isFinite(raw) || raw < 0 || raw > MAX_PACKING_CHARGE) throw new ValidationError(PACKING_ERROR);
  return { ac, packing: round2(raw) };
}

/** GST on the charges at the bill's food rate: each charge is taxed like a
 * food line (CGST and SGST halves each rounded half-up), in paise. */
function chargesTaxPaise(charges: BillCharges, gst: number): number {
  if (!(gst > 0)) return 0;
  return lineTaxPaise(toPaise(charges.ac), gst, true) + lineTaxPaise(toPaise(charges.packing), gst, true);
}

// ---------------------------------------------------------------------------

export interface RawLine {
  name?: string;
  price?: unknown;
  qty?: unknown;
  item_id?: unknown;
  itemId?: unknown;
  brand?: string;
  bottle_size?: string;
  bottleSize?: string;
  tax_rate?: unknown;
  taxRate?: unknown;
  item_kind?: string;
  itemKind?: string;
}

export interface CleanFoodLine {
  itemName: string;
  price: number;
  qty: number;
  lineTotal: number;
  itemId: number | string | null;
  /** Present only when the bill carries GST: the rate, this line's share of
   * the discount, what is taxed and its tax (the same fields a bar line has). */
  taxRate?: number;
  discount?: number;
  taxableValue?: number;
  taxAmount?: number;
}

export interface CleanAlcoholLine extends CleanFoodLine {
  brand: string;
  bottleSize: string;
  taxRate: number;
  /** This line's share of the bill discount, what is taxed, and its tax (T-06). */
  discount: number;
  taxableValue: number;
  taxAmount: number;
}

export interface FoodBillResult {
  subtotal: number;
  discount: number;
  /** All the bill's tax: the items' tax plus chargesTax. */
  tax: number;
  roundOff: number;
  grandTotal: number;
  items: CleanFoodLine[];
  /** AC Hall and Packing charges on this bill (0 when none), and their GST. */
  acCharge: number;
  packingCharge: number;
  chargesTax: number;
}

export interface AlcoholBillResult {
  subtotal: number;
  discount: number;
  tax: number;
  roundOff: number;
  grandTotal: number;
  items: CleanAlcoholLine[];
}

function lineItemId(raw: RawLine): number | string | null {
  const v = raw.itemId ?? raw.item_id;
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && v) return v;
  return null;
}

/**
 * A food or cafe bill. `gstPercentInput` is the GST rate the cashier chose
 * (0 = none); like a bar bill (T-06) it is charged on the value after the
 * discount, per line, in whole paise.
 */
export function computeFoodBill(
  items: RawLine[],
  discountInput: unknown = 0,
  gstPercentInput: unknown = 0,
  charges: BillCharges = NO_CHARGES,
): FoodBillResult {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ValidationError("Bill must contain at least one item");
  }
  if (items.length > MAX_LINES) {
    throw new ValidationError(`A bill cannot have more than ${MAX_LINES} lines`);
  }
  const discount = toFloat(discountInput, "discount");
  const gst = gstPercentOf(gstPercentInput);

  let subtotal = 0;
  const clean: CleanFoodLine[] = [];
  for (const it of items) {
    const qty = toPositiveInt(it.qty, "qty");
    if (qty > MAX_LINE_QTY) throw new ValidationError(`qty cannot exceed ${MAX_LINE_QTY}`);
    const price = toFloat(it.price, "price");
    const name = (it.name || "").trim();
    if (!name) throw new ValidationError("Each item must have a name");
    const lineTotal = round2(price * qty);
    subtotal += lineTotal;
    clean.push({ itemName: name, price, qty, lineTotal, itemId: lineItemId(it) });
  }
  subtotal = round2(subtotal);
  if (discount > subtotal) {
    throw new ValidationError("Discount cannot exceed subtotal");
  }
  let tax = 0;
  if (gst > 0) {
    const taxed = taxAfterDiscount(clean.map((l) => ({ lineTotal: l.lineTotal, taxRate: gst })), discount, true);
    clean.forEach((l, i) => Object.assign(l, { taxRate: gst }, taxed.perLine[i]));
    tax = taxed.tax;
  }
  // The charges are added after the discount (which is on items only) and
  // taxed at the same food rate; their tax is part of the bill's tax.
  const chargesP = toPaise(charges.ac) + toPaise(charges.packing);
  const chargesTaxP = chargesTaxPaise(charges, gst);
  tax = (toPaise(tax) + chargesTaxP) / 100;
  const payableP = toPaise(subtotal) - toPaise(discount) + chargesP + toPaise(tax);
  if (payableP < 0) {
    throw new ValidationError("Grand total cannot be negative");
  }
  const roundOffP = roundOffPaise(payableP);
  const grandTotal = (payableP + roundOffP) / 100;
  assertFits(Math.max(subtotal, grandTotal), "This bill");
  return {
    subtotal, discount, tax, roundOff: roundOffP / 100, grandTotal, items: clean,
    acCharge: toPaise(charges.ac) / 100, packingCharge: toPaise(charges.packing) / 100, chargesTax: chargesTaxP / 100,
  };
}

/** backend/app.py create_alcohol_bill body math (per-line tax_rate). */
export function computeAlcoholBill(
  items: RawLine[],
  discountInput: unknown = 0,
): AlcoholBillResult {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ValidationError("Bill must contain at least one item");
  }
  if (items.length > MAX_LINES) {
    throw new ValidationError(`A bill cannot have more than ${MAX_LINES} lines`);
  }
  const discount = toFloat(discountInput, "discount");

  let subtotal = 0;
  const clean: CleanAlcoholLine[] = [];
  for (const it of items) {
    const qty = toPositiveInt(it.qty, "qty");
    if (qty > MAX_LINE_QTY) throw new ValidationError(`qty cannot exceed ${MAX_LINE_QTY}`);
    const price = toFloat(it.price, "price");
    const taxRate = toFloat(it.taxRate ?? it.tax_rate ?? 0, "tax_rate");
    const name = (it.name || "").trim();
    if (!name) throw new ValidationError("Each item must have a name");
    const lineTotal = round2(price * qty);
    subtotal += lineTotal;
    clean.push({
      itemName: name,
      brand: (it.brand || "").trim(),
      bottleSize: (it.bottleSize ?? it.bottle_size ?? "").toString().trim(),
      price,
      qty,
      taxRate,
      lineTotal,
      itemId: lineItemId(it),
      discount: 0,
      taxableValue: lineTotal,
      taxAmount: 0,
    });
  }
  subtotal = round2(subtotal);
  if (discount > subtotal) {
    throw new ValidationError("Discount cannot exceed subtotal");
  }
  // Tax on the discounted value, per line (T-06).
  const taxed = taxAfterDiscount(clean, discount);
  clean.forEach((l, i) => Object.assign(l, taxed.perLine[i]));
  const taxTotal = taxed.tax;
  const payableP = toPaise(subtotal) + toPaise(taxTotal) - toPaise(discount);
  if (payableP < 0) {
    throw new ValidationError("Grand total cannot be negative");
  }
  const roundOffP = roundOffPaise(payableP);
  const grandTotal = (payableP + roundOffP) / 100;
  assertFits(Math.max(subtotal, grandTotal), "This bill");
  return { subtotal, discount, tax: taxTotal, roundOff: roundOffP / 100, grandTotal, items: clean };
}

// ---------------------------------------------------------------------------

export interface SessionLine {
  itemKind: "food" | "alcohol";
  itemId: number | string | null;
  itemName: string;
  brand: string;
  bottleSize: string;
  price: number;
  qty: number;
  taxRate: number;
  lineTotal: number;
  /** Set on a settled ALC group's lines: share of the discount, taxed value, tax (T-06). */
  discount?: number;
  taxableValue?: number;
  taxAmount?: number;
}

export interface SettlementGroup {
  kind: "food" | "alcohol";
  subtotal: number;
  /** All this bill's tax, including chargesTax on a food bill. */
  tax: number;
  discount: number;
  roundOff: number;
  total: number;
  items: SessionLine[];
  /** AC Hall and Packing charges and their GST: on the food bill only, else 0. */
  acCharge: number;
  packingCharge: number;
  chargesTax: number;
}

export interface SettlementResult {
  groups: SettlementGroup[];
  subtotal: number;
  tax: number;
  discount: number;
  grandTotal: number;
  /** The charges this settle put on its food bill (0 when none). */
  acCharge: number;
  packingCharge: number;
}

const sumLineTotal = (rows: SessionLine[]) =>
  round2(rows.reduce((s, r) => s + Number(r.lineTotal), 0));
/** Tax before any discount, per line: an upper bound, used only for the size check. */
const sumLineTax = (rows: SessionLine[]) =>
  rows.reduce((s, r) => s + lineTaxPaise(toPaise(r.lineTotal), Number(r.taxRate || 0)), 0) / 100;

/** One bill line per item and price: a table's separate rounds of a dish print as one (2 x 200.00). */
export function mergeLines(lines: SessionLine[]): SessionLine[] {
  const out = new Map<string, SessionLine>();
  for (const l of lines) {
    const k = JSON.stringify([l.itemKind, l.itemId, l.itemName, l.brand, l.bottleSize, l.price, l.taxRate]);
    const m = out.get(k);
    out.set(k, m ? { ...m, qty: m.qty + l.qty, lineTotal: round2(m.lineTotal + l.lineTotal) } : { ...l });
  }
  return [...out.values()];
}

/**
 * backend/app.py settle_table_session: split into food/alcohol bills, spread the
 * discount pro-rata by subtotal, last group absorbs the rounding remainder so the
 * two bills always sum back to `discount`.
 */
export function splitSettlement(
  items: SessionLine[],
  discountInput: unknown = 0,
  foodGstPercentInput: unknown = 0,
  charges: BillCharges = NO_CHARGES,
): SettlementResult {
  const foodGst = gstPercentOf(foodGstPercentInput);
  if (!Array.isArray(items) || items.length === 0) {
    throw new ValidationError("Add at least one item before settling the table");
  }
  if (items.length > MAX_LINES) {
    throw new ValidationError(`A table bill cannot have more than ${MAX_LINES} lines`);
  }
  for (const r of items) {
    if (!Number.isFinite(Number(r.qty)) || Number(r.qty) <= 0 || Number(r.qty) > MAX_LINE_QTY) {
      throw new ValidationError(`each line qty must be between 1 and ${MAX_LINE_QTY}`);
    }
    // A session saved before its lines were validated can still carry a
    // negative price; settling it would print a bill that pays the guest.
    if (!Number.isFinite(Number(r.lineTotal)) || Number(r.lineTotal) < 0 || Number(r.price) < 0) {
      throw new ValidationError("A line on this table has an invalid price. Please fix it before settling.");
    }
  }
  const discount = toFloat(discountInput, "discount");
  // Bar lines keep their own rates; food lines take the GST rate chosen for this settle.
  const rated = items.map((r) => (r.itemKind === "food" ? { ...r, taxRate: foodGst } : r));
  const subtotal = sumLineTotal(rated);
  assertFits(subtotal + sumLineTax(rated), "This table's bill");
  if (discount > subtotal) {
    throw new ValidationError("Discount cannot exceed subtotal");
  }

  const food = rated.filter((r) => r.itemKind === "food");
  const alcohol = rated.filter((r) => r.itemKind === "alcohol");
  const groupsIn: Array<["food" | "alcohol", SessionLine[]]> = [];
  if (food.length) groupsIn.push(["food", food]);
  if (alcohol.length) groupsIn.push(["alcohol", alcohol]);
  // AC Hall and Packing charges belong on the food bill, so a table with no
  // food cannot carry them (the till disables them; this is the backstop).
  const chargesP = toPaise(charges.ac) + toPaise(charges.packing);
  if (chargesP > 0 && !food.length) {
    throw new ValidationError("AC Hall and Packing charges go on the food bill. Add a food item first.");
  }

  /* The discount is split between the bills pro-rata by subtotal, the last
     bill taking the rounding remainder, so the parts sum to exactly what was
     entered. Each bill is then taxed on its own discounted value (T-06). All
     in whole paise. */
  const discountP = toPaise(discount);
  const subtotalP = toPaise(subtotal);
  let discountLeftP = discountP;
  let settledSubtotalP = 0;
  let settledTaxP = 0;
  let settledRoundOffP = 0;
  let settledChargesP = 0;
  const groups: SettlementGroup[] = groupsIn.map(([kind, group], index) => {
    const groupSubtotalP = group.reduce((s, r) => s + toPaise(r.lineTotal), 0);
    const isLast = index === groupsIn.length - 1;
    const groupDiscountP = isLast ? discountLeftP : subtotalP ? Math.round((discountP * groupSubtotalP) / subtotalP) : 0;
    discountLeftP -= groupDiscountP;
    const taxed = taxAfterDiscount(group, groupDiscountP / 100, kind === "food");
    const lines = kind === "alcohol" || foodGst > 0 ? group.map((r, i) => ({ ...r, ...taxed.perLine[i] })) : group;
    const onThis = kind === "food" ? charges : NO_CHARGES;
    const groupChargesP = toPaise(onThis.ac) + toPaise(onThis.packing);
    const groupChargesTaxP = kind === "food" ? chargesTaxPaise(onThis, foodGst) : 0;
    const groupTaxP = toPaise(taxed.tax) + groupChargesTaxP;
    const payableP = groupSubtotalP + groupChargesP + groupTaxP - groupDiscountP;
    const roundOffP = roundOffPaise(payableP);
    settledSubtotalP += groupSubtotalP;
    settledTaxP += groupTaxP;
    settledRoundOffP += roundOffP;
    settledChargesP += groupChargesP;
    return {
      kind,
      subtotal: groupSubtotalP / 100,
      tax: groupTaxP / 100,
      discount: groupDiscountP / 100,
      roundOff: roundOffP / 100,
      total: (payableP + roundOffP) / 100,
      items: lines,
      acCharge: toPaise(onThis.ac) / 100,
      packingCharge: toPaise(onThis.packing) / 100,
      chargesTax: groupChargesTaxP / 100,
    };
  });

  return {
    groups,
    subtotal: settledSubtotalP / 100,
    tax: settledTaxP / 100,
    discount,
    grandTotal: (settledSubtotalP + settledChargesP + settledTaxP - discountP + settledRoundOffP) / 100,
    acCharge: toPaise(charges.ac) / 100,
    packingCharge: toPaise(charges.packing) / 100,
  };
}

// ---------------------------------------------------------------------------

/** backend/database.py next_bill_number formatting (FOOD-000001). */
export function formatBillNo(prefix: string, value: number): string {
  return `${prefix}-${String(value).padStart(6, "0")}`;
}

/** YYYY-MM-DD in the restaurant timezone (replaces SQLite date('now','localtime')). */
export function dateKey(when: Date = new Date(), tz = "Asia/Kolkata"): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(when);
}

/** Local hour 0..23 in the restaurant timezone (replaces strftime('%H')). */
export function hourOf(when: Date = new Date(), tz = "Asia/Kolkata"): number {
  const h = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    hour12: false,
  }).format(when);
  const n = parseInt(h, 10);
  return n === 24 ? 0 : n;
}
