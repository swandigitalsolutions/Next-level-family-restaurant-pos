/**
 * The till's preview of what the server will bill. Mirrors the server's
 * lib/money.ts exactly, in whole paise, so the figure on screen is the figure
 * on the bill:
 *
 * - only alcohol is taxed;
 * - a mixed table settles into a FOOD and an ALCOHOL bill, the discount split
 *   between them pro-rata by subtotal with the remainder on the last bill;
 * - GST is charged on the value AFTER the discount (CGST Act s.15(3)(a)): a
 *   bill's discount is spread over its lines (largest remainder) and each line
 *   is taxed on what is left, rounded half-up per line.
 */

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
export function lineTaxPaise(taxablePaise: number, ratePct: number): number {
  return Math.round((taxablePaise * Math.round((Number(ratePct) || 0) * 1000)) / 100000);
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
  total: number;
}

/** Tax before any discount, per line — what a percentage discount is worked out against. */
export function taxBeforeDiscount(lines: PreviewLine[]): number {
  return lines.reduce((s, l) => s + (l.kind === "alcohol" ? lineTaxPaise(toPaise(l.lineTotal), l.taxRate) : 0), 0) / 100;
}

/** The bills this cart settles into, with the discount split and the tax on the discounted value. */
export function previewBills(lines: PreviewLine[], discount: number): PreviewBill[] {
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
    const taxP = g.type === "ALCOHOL" ? g.lines.reduce((s, l, k) => s + lineTaxPaise(totals[k] - shares[k], l.taxRate), 0) : 0;
    return { type: g.type, subtotal: subP / 100, tax: taxP / 100, discount: discP / 100, total: Math.max(0, subP + taxP - discP) / 100 };
  });
}
