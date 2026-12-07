import { describe, test, expect } from "vitest";
import { billToReceipt } from "./receipts";
import type { Bill } from "./types";

const bill: Bill = {
  id: "bill_1", bill_no: "FOOD-000123", type: "FOOD", source: "table", customer_name: "-", customer_phone: "-",
  subtotal: 247, discount: 0, tax: 12.35, round_off: -0.35, grand_total: 259, payment_method: "Cash", status: "confirmed",
  created_at: "2026-12-05T05:40:00.000Z", website_order_no: null, table_no: "T7", cashier: "Ravi Kumar",
  items: [{ item_name: "Thali", brand: "", bottle_size: "", price: 247, qty: 1, tax_rate: 5, line_total: 247 }],
};

describe("billToReceipt", () => {
  test("carries what the tax invoice prints: IST date with the year, table, cashier, rate and round-off", () => {
    const r = billToReceipt(bill);
    expect(r.created_at).toBe("05 Dec 2026, 11:10 am");
    expect([r.table_no, r.cashier, r.round_off, r.gst_rate]).toEqual(["T7", "Ravi Kumar", -0.35, 5]);
    expect(r.items[0]).toEqual({ item_name: "Thali", qty: 1, price: 247, line_total: 247 });
  });
});
