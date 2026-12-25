/**
 * The till's preview of what the server will bill. Mirrors the server's
 * lib/money.ts exactly, in whole paise, so the figure on screen is the figure
 * on the bill:
 *
 * - bar lines carry their own GST rates; food and cafe lines take the GST rate
 *   the cashier chose (none by default);
 * - a mixed table settles into a FOOD and an ALCOHOL bill, the discount split
 *   between them pro-rata by subtotal with the remainder on the last bill;
 * - GST is charged on the value AFTER the discount (CGST Act s.15(3)(a)): a
 *   bill's discount is spread over its lines (largest remainder) and each line
 *   is taxed on what is left, rounded half-up per line;
 * - each bill's payable is rounded to the nearest rupee, half-up, the
 *   difference shown as "Round off".
 */
import { money } from "./format";
import type { Role } from "./types";

export const toPaise = (x: unknown): number => Math.round((Number(x) || 0) * 100);

/** Split `totalPaise` over `weights` pro-rata in whole paise (largest remainder, ties to the earlier line). */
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

/** Half-up tax on whole paise at a percentage rate (up to 3 decimals). */
export function lineTaxPaise(taxablePaise: number, ratePct: number, gst = false): number {
  const r = Math.round((Number(ratePct) || 0) * 1000);
  // #44 GST: CGST and SGST each rounded to the paisa, equal; the bar's tax is one figure.
  return gst ? 2 * Math.round((taxablePaise * r) / 200000) : Math.round((taxablePaise * r) / 100000);
}

export interface PreviewLine {
  kind: "food" | "alcohol";
  lineTotal: number;
  taxRate: number;
}

export interface PreviewBill {
  type: "FOOD" | "ALCOHOL";
  subtotal: number;
  tax: number;
  discount: number;
  roundOff: number;
  total: number;
  /** AC Hall and Packing charges (FOOD bill only; 0 on the bar bill). */
  acCharge: number;
  packingCharge: number;
}

/** Mirrors the server's AC_HALL_CHARGE / MAX_PACKING_CHARGE (lib/config.ts). */
export const AC_HALL_CHARGE = 15;
export const MAX_PACKING_CHARGE = 2000;

/** Charges on the food bill, in rupees. */
export interface PreviewCharges { ac: number; packing: number }

/** What is wrong with a typed packing charge, said inline, or undefined. Blank means none. */
export function packingError(raw: string): string | undefined {
  const t = String(raw ?? "").trim();
  if (t === "") return undefined;
  const n = Number(t);
  if (!Number.isFinite(n)) return "Packing charges must be a number.";
  if (n < 0) return "Packing charges can't be negative.";
  if (toPaise(n) > MAX_PACKING_CHARGE * 100) return `Packing charges can't exceed ₹${MAX_PACKING_CHARGE.toLocaleString("en-IN")}.`;
}

/** Tax before any discount, per line — what a percentage discount is worked out against. */
export function taxBeforeDiscount(lines: PreviewLine[]): number {
  return lines.reduce((s, l) => s + (l.kind === "alcohol" ? lineTaxPaise(toPaise(l.lineTotal), l.taxRate) : 0), 0) / 100;
}

/** The round-off that brings a payable (whole paise, ≥ 0) to the nearest rupee, half-up. */
export function roundOffPaise(payablePaise: number): number {
  return Math.floor((payablePaise + 50) / 100) * 100 - payablePaise;
}

/** GST slabs a cashier may choose for a food or cafe bill; mirrors the server's GST_SLABS. */
/** A % discount in rupees: off the bill BEFORE tax (#35), 0-100%, to the paisa. */
export const percentOff = (pct: number, subtotal: number): number =>
  Math.round((toPaise(subtotal) * Math.min(100, Math.max(0, pct))) / 100) / 100;

export const GST_SLABS = [0, 5, 12, 18, 28];
export const GST_ERROR = "GST must be 0, 5, 12, 18 or 28%.";

/** #50: the most a till may discount, % of the bill before tax (server MAX_TILL_DISCOUNT_PCT). */
export const TILL_DISCOUNT_PCT = 20;

/** #37/#50: what is wrong with a discount (rupees), said inline, or undefined. */
export function discountError(raw: string, discount: number, subtotal: number, role?: Role | null): string | undefined {
  if (Number(raw) < 0) return "Discount can't be negative.";
  if (toPaise(discount) > toPaise(subtotal)) return `Discount can't exceed ${money(subtotal)}.`;
  if (role !== "manager" && role !== "admin" && toPaise(discount) * 100 > toPaise(subtotal) * TILL_DISCOUNT_PCT)
    return `Discounts over ${TILL_DISCOUNT_PCT}% need a manager.`;
}
export const DEFAULT_GST_PERCENT = 5;

/** A GST amount split evenly into CGST and SGST, the odd paisa (if any) on CGST. */
export function splitGst(tax: number): { cgst: number; sgst: number } {
  const p = toPaise(tax);
  const cgst = Math.ceil(p / 2);
  return { cgst: cgst / 100, sgst: (p - cgst) / 100 };
}

/**
 * The bills this cart settles into, with the discount split and the tax on the
 * discounted value. `foodGst` is the GST rate chosen for the food (or cafe)
 * bill; bar lines keep their own rates.
 */
export function previewBills(lines: PreviewLine[], discount: number, foodGst = 0, charges: PreviewCharges = { ac: 0, packing: 0 }): PreviewBill[] {
  const acP = toPaise(charges.ac);
  const packingP = toPaise(charges.packing);
  const groups = [
    { type: "FOOD" as const, lines: lines.filter((l) => l.kind !== "alcohol") },
    { type: "ALCOHOL" as const, lines: lines.filter((l) => l.kind === "alcohol") },
  ].filter((g) => g.lines.length > 0);
  const subtotalP = lines.reduce((s, l) => s + toPaise(l.lineTotal), 0);
  const discountP = toPaise(discount);
  let leftP = discountP;
  return groups.map((g, i) => {
    const totals = g.lines.map((l) => toPaise(l.lineTotal));
    const subP = totals.reduce((s, x) => s + x, 0);
    const isLast = i === groups.length - 1;
    const discP = isLast ? leftP : subtotalP ? Math.round((discountP * subP) / subtotalP) : 0;
    leftP -= discP;
    const shares = allocatePaise(discP, totals);
    const itemsTaxP = g.lines.reduce((s, l, k) => s + (g.type === "ALCOHOL" ? lineTaxPaise(totals[k] - shares[k], l.taxRate) : lineTaxPaise(totals[k] - shares[k], foodGst, true)), 0);
    // The charges sit on the FOOD bill, each taxed at the food rate like a line (server chargesTaxPaise).
    const [gAc, gPack] = g.type === "FOOD" ? [acP, packingP] : [0, 0];
    const chargesTaxP = foodGst > 0 ? lineTaxPaise(gAc, foodGst, true) + lineTaxPaise(gPack, foodGst, true) : 0;
    const taxP = itemsTaxP + chargesTaxP;
    const payableP = Math.max(0, subP - discP + gAc + gPack + taxP);
    const roundP = roundOffPaise(payableP);
    return { type: g.type, subtotal: subP / 100, tax: taxP / 100, discount: discP / 100, roundOff: roundP / 100, total: (payableP + roundP) / 100, acCharge: gAc / 100, packingCharge: gPack / 100 };
  });
}
