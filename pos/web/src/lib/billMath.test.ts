import { describe, test, expect } from "vitest";
import { allocatePaise, lineTaxPaise, previewBills, taxBeforeDiscount } from "./billMath";

/* The same cases the server's test/qa-money.test.ts pins, so the till's
   preview and the stored bill cannot drift apart. */
describe("billMath (mirrors server lib/money)", () => {
  test("T-06 the tester's table: ₹100 off food 280 + drinks 500 taxes the drinks on 435.90 = 78.46", () => {
    const [food, bar] = previewBills(
      [{ kind: "food", lineTotal: 280, taxRate: 0 }, { kind: "alcohol", lineTotal: 500, taxRate: 18 }],
      100,
    );
    expect(food).toEqual({ type: "FOOD", subtotal: 280, tax: 0, discount: 35.9, total: 244.1 });
    expect(bar).toEqual({ type: "ALCOHOL", subtotal: 500, tax: 78.46, discount: 64.1, total: 514.36 });
  });

  test("100% discount: nothing taxable, nothing to pay", () => {
    const bills = previewBills([{ kind: "food", lineTotal: 250, taxRate: 0 }, { kind: "alcohol", lineTotal: 500, taxRate: 18 }], 750);
    expect(bills.map((b) => [b.tax, b.total])).toEqual([[0, 0], [0, 0]]);
  });

  test("half a paisa rounds up, exactly: 275.25 × 18% = 49.545 → 49.55", () => {
    expect(lineTaxPaise(27525, 18)).toBe(4955);
    const [bar] = previewBills([{ kind: "alcohol", lineTotal: 300, taxRate: 18 }], 24.75);
    expect(bar.tax).toBe(49.55);
    expect(bar.total).toBe(324.8);
  });

  test("mixed rates on one bar bill: the discount is spread by value, each line taxed on its rest", () => {
    // wine 999.99 @18%, whisky 892.15 @22.5%, 10.10 off → shares 5.34 / 4.76
    expect(allocatePaise(1010, [99999, 89215])).toEqual([534, 476]);
    const [bar] = previewBills([{ kind: "alcohol", lineTotal: 999.99, taxRate: 18 }, { kind: "alcohol", lineTotal: 892.15, taxRate: 22.5 }], 10.1);
    expect(bar.tax).toBe(378.7);
  });

  test("shares never exceed their line and always add up to the total", () => {
    for (const [total, weights] of [[1, [1, 1, 1]], [7, [3, 3, 1]], [500, [100, 200, 200]], [299, [1, 1, 298]]] as const) {
      const s = allocatePaise(total, [...weights]);
      expect(s.reduce((a, b) => a + b, 0)).toBe(total);
      s.forEach((x, i) => expect(x).toBeLessThanOrEqual(weights[i]));
    }
  });

  test("T-12 a QR cart with no discount: 730 + 45 tax = 775", () => {
    const lines = [
      { kind: "food" as const, lineTotal: 400, taxRate: 0 },
      { kind: "food" as const, lineTotal: 80, taxRate: 0 },
      { kind: "alcohol" as const, lineTotal: 250, taxRate: 18 },
    ];
    expect(taxBeforeDiscount(lines)).toBe(45);
    const bills = previewBills(lines, 0);
    expect(bills.reduce((a, b) => a + b.total, 0)).toBe(775);
  });
});
