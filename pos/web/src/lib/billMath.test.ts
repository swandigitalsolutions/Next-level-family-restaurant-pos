import { describe, test, expect } from "vitest";
import { AC_HALL_CHARGE, allocatePaise, discountError, GST_ERROR, lineTaxPaise, MAX_PACKING_CHARGE, packingError, percentOff, previewBills, roundOffPaise, splitGst, taxBeforeDiscount } from "./billMath";

/* The same cases the server's test/qa-money.test.ts pins, so the till's
   preview and the stored bill cannot drift apart. */
describe("billMath (mirrors server lib/money)", () => {
  test("T-06 the tester's table: ₹100 off food 280 + drinks 500 taxes the drinks on 435.90 = 78.46", () => {
    const [food, bar] = previewBills(
      [{ kind: "food", lineTotal: 280, taxRate: 0 }, { kind: "alcohol", lineTotal: 500, taxRate: 18 }],
      100,
    );
    expect(food).toEqual({ type: "FOOD", subtotal: 280, tax: 0, discount: 35.9, roundOff: -0.1, total: 244, acCharge: 0, packingCharge: 0 });
    expect(bar).toEqual({ type: "ALCOHOL", subtotal: 500, tax: 78.46, discount: 64.1, roundOff: -0.36, total: 514, acCharge: 0, packingCharge: 0 });
  });

  test("100% discount: nothing taxable, nothing to pay", () => {
    const bills = previewBills([{ kind: "food", lineTotal: 250, taxRate: 0 }, { kind: "alcohol", lineTotal: 500, taxRate: 18 }], 750);
    expect(bills.map((b) => [b.tax, b.total])).toEqual([[0, 0], [0, 0]]);
  });

  test("half a paisa rounds up, exactly: 275.25 × 18% = 49.545 → 49.55", () => {
    expect(lineTaxPaise(27525, 18)).toBe(4955);
    const [bar] = previewBills([{ kind: "alcohol", lineTotal: 300, taxRate: 18 }], 24.75);
    expect(bar.tax).toBe(49.55);
    expect(bar.total).toBe(325);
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

/* GST on food and cafe (3 Dec): the same cases as the server's test/gst-food-cafe.test.ts. */
describe("food and cafe GST", () => {
  test("5% on the food bill after its share of the discount; the bar bill keeps its own rate", () => {
    const [food, bar] = previewBills(
      [{ kind: "food", lineTotal: 280, taxRate: 0 }, { kind: "alcohol", lineTotal: 500, taxRate: 18 }],
      100,
      5,
    );
    expect(food).toEqual({ type: "FOOD", subtotal: 280, tax: 12.2, discount: 35.9, roundOff: -0.3, total: 256, acCharge: 0, packingCharge: 0 }); // #44: 6.10 + 6.10
    expect(bar.tax).toBe(78.46);
  });

  test("a counter food bill: 5% of (200 − 20) = 9", () => {
    const [food] = previewBills([{ kind: "food", lineTotal: 200, taxRate: 0 }], 20, 5);
    expect(food).toEqual({ type: "FOOD", subtotal: 200, tax: 9, discount: 20, roundOff: 0, total: 189, acCharge: 0, packingCharge: 0 });
  });

  test("no GST chosen: no tax on food", () => {
    expect(previewBills([{ kind: "food", lineTotal: 200, taxRate: 0 }], 0)[0].tax).toBe(0);
  });

  test("each bill's payable is rounded to the nearest rupee, half-up, as the server does", () => {
    expect([roundOffPaise(20850), roundOffPaise(20849), roundOffPaise(20800)]).toEqual([50, -49, 0]);
    const [food] = previewBills([{ kind: "food", lineTotal: 198.5, taxRate: 0 }], 0);
    expect([food.roundOff, food.total]).toEqual([0.5, 199]);
  });

  test("CGST and SGST are halves that add back to the GST, the odd paisa on CGST", () => {
    expect(splitGst(9)).toEqual({ cgst: 4.5, sgst: 4.5 });
    expect(splitGst(12.21)).toEqual({ cgst: 6.11, sgst: 6.1 });
  });
});

/* #35: a % discount comes off the bill BEFORE tax, then GST is charged on what is left. */
describe("percentage discount", () => {
  const food = (gst: number, pct: number) => previewBills([{ kind: "food", lineTotal: 1000, taxRate: 0 }], percentOff(pct, 1000), gst)[0];
  test.each([[0, 900, 0], [5, 900, 45], [18, 900, 162]])("10%% at %i%% GST: taxable %i, tax %i", (gst, taxable, tax) => {
    expect(percentOff(10, 1000)).toBe(100);
    const b = food(gst, 10);
    expect([b.subtotal - b.discount, b.tax]).toEqual([taxable, tax]);
  });
  test("50% at 5%: 500 + 25", () => expect(food(5, 50).total).toBe(525));
  test("100% is free, and over 100 or below 0 is capped", () => {
    expect(food(5, 100).total).toBe(0);
    expect([percentOff(150, 1000), percentOff(-5, 1000)]).toEqual([1000, 0]);
  });
  test("rounded to paise", () => expect(percentOff(10, 333.35)).toBe(33.34));
});

/* #36 / #37: the till says what is wrong with a discount, inline. */
describe("discountError", () => {
  test("negative", () => expect(discountError("-5", 0, 300, "billing")).toBe("Discount can't be negative."));
  test("over the bill before tax", () => expect(discountError("301", 301, 300, "billing")).toBe("Discount can't exceed ₹300.00."));
  /* #50: a till may give at most 20% of the bill before tax (₹60 of ₹300), to the paisa. */
  test("over 20% needs a manager; a manager or admin may go to 100%", () => {
    const over = "Discounts over 20% need a manager.";
    expect(discountError("60", 60, 300, "billing")).toBeUndefined();
    expect(discountError("60.01", 60.01, 300, "billing")).toBe(over);
    expect(discountError("299.99", 299.99, 300, "cafe_billing")).toBe(over);
    expect(discountError("300", 300, 300, "manager")).toBeUndefined();
    expect(discountError("300", 300, 300, "admin")).toBeUndefined();
  });
  test("nothing to discount is fine", () => expect(discountError("0", 0, 0, "billing")).toBeUndefined());
  test("the GST message", () => expect(GST_ERROR).toBe("GST must be 0, 5, 12, 18 or 28%."));
});

/* #44 (R1-40): on a GST invoice CGST and SGST are equal - each half rounded to the paisa. */
describe("equal CGST and SGST", () => {
  test("₹101 at 5%: 2.53 + 2.53, not 2.53 + 2.52", () => {
    const b = previewBills([{ kind: "food", lineTotal: 101, taxRate: 0 }], 0, 5)[0];
    expect(b.tax).toBe(5.06);
    expect(splitGst(b.tax)).toEqual({ cgst: 2.53, sgst: 2.53 });
  });
  test("the bar's single tax is unchanged", () => {
    expect(previewBills([{ kind: "alcohol", lineTotal: 101, taxRate: 5 }], 0, 0)[0].tax).toBe(5.05);
  });
});

/* AC Hall and Packing charges (25 Dec 2026): the same cases as the server's
   test/bill-charges.test.ts. Both sit on the FOOD bill, taxed at the food GST
   rate; the discount comes off the items only. */
describe("AC Hall and Packing charges", () => {
  test("the amounts match the server: AC Hall ₹15, packing at most ₹2,000", () => {
    expect([AC_HALL_CHARGE, MAX_PACKING_CHARGE]).toEqual([15, 2000]);
  });

  test("AC Hall on, no GST: a ₹200 thali bills ₹215", () => {
    const [b] = previewBills([{ kind: "food", lineTotal: 200, taxRate: 0 }], 0, 0, { ac: 15, packing: 0 });
    expect(b).toEqual({ type: "FOOD", subtotal: 200, tax: 0, discount: 0, roundOff: 0, total: 215, acCharge: 15, packingCharge: 0 });
  });

  test("AC + packing 30 at 5% with ₹20 off: tax 26.26, round off −0.26, total 551", () => {
    const [b] = previewBills([{ kind: "food", lineTotal: 500, taxRate: 0 }], 20, 5, { ac: 15, packing: 30 });
    expect(b).toEqual({ type: "FOOD", subtotal: 500, tax: 26.26, discount: 20, roundOff: -0.26, total: 551, acCharge: 15, packingCharge: 30 });
  });

  test("a food + bar table: the charges ride the food bill only", () => {
    const [food, bar] = previewBills(
      [{ kind: "food", lineTotal: 300, taxRate: 0 }, { kind: "alcohol", lineTotal: 200, taxRate: 18 }], 0, 5, { ac: 15, packing: 20 });
    expect(food).toEqual({ type: "FOOD", subtotal: 300, tax: 16.76, discount: 0, roundOff: 0.24, total: 352, acCharge: 15, packingCharge: 20 });
    expect(bar).toEqual({ type: "ALCOHOL", subtotal: 200, tax: 36, discount: 0, roundOff: 0, total: 236, acCharge: 0, packingCharge: 0 });
  });

  test("no charges: identical to the three-argument call", () => {
    const lines = [{ kind: "food" as const, lineTotal: 280, taxRate: 0 }, { kind: "alcohol" as const, lineTotal: 500, taxRate: 18 }];
    expect(previewBills(lines, 100, 5, { ac: 0, packing: 0 })).toEqual(previewBills(lines, 100, 5));
  });

  test("packingError says what is wrong, inline", () => {
    expect(packingError("-1")).toBe("Packing charges can't be negative.");
    expect(packingError("2000.01")).toBe("Packing charges can't exceed ₹2,000.");
    expect(packingError("abc")).toBe("Packing charges must be a number.");
    for (const ok of ["", "0", "25.50", "2000"]) expect(packingError(ok)).toBeUndefined();
  });
});
