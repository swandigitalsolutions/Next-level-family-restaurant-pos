/**
 * The printed bill. What matters on paper: a reprint says it is a copy, a
 * cancelled bill can never pass as a valid one, and each receipt gets its own
 * 80mm page rather than the driver's default paper.
 */
import { describe, test, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { PrintArea, Receipt, type ReceiptData } from "./Receipt";
import { printWhenReady } from "../lib/receipts";

const bill: ReceiptData = {
  bill_no: "FOOD-000042",
  created_at: "27 Sept 2026, 09:04 pm",
  type: "FOOD",
  payment_method: "Cash",
  items: [{ item_name: "Masala Dosa", qty: 2, price: 120, line_total: 240 }],
  subtotal: 240,
  tax: 0,
  discount: 0,
  grand_total: 240,
};

describe("receipt", () => {
  test("prints the restaurant's GSTIN, and a GST bill shows CGST and SGST halves", () => {
    render(<Receipt data={{ ...bill, subtotal: 200, discount: 0, tax: 10, grand_total: 210, gst_rate: 5 }} />);
    expect(screen.getByText("GSTIN: 29DAJPM7356F1Z8")).toBeInTheDocument();
    expect(screen.getByText("CGST @2.5%")).toBeInTheDocument();
    expect(screen.getByText("SGST @2.5%")).toBeInTheDocument();
    expect(screen.getAllByText("5.00")).toHaveLength(2);
  });

  test("is a full tax invoice: logo, name, GSTIN, FSSAI, bill details, qty × rate, round-off, SAC", () => {
    render(<Receipt data={{ ...bill, subtotal: 247, tax: 12.35, round_off: -0.35, grand_total: 259, gst_rate: 5, table_no: "T7", cashier: "Ravi Kumar" }} />);
    const logo = document.querySelector<HTMLImageElement>(".receipt-logo")!;
    expect(logo.getAttribute("src")).toBe("/brand/logo-badge.png");
    expect(screen.getByText("NEXT LEVEL FAMILY RESTAURANT")).toBeInTheDocument();
    expect(screen.getByText("FSSAI Lic. No: 21226012000778")).toBeInTheDocument();
    expect(screen.getByText("TAX INVOICE")).toBeInTheDocument();
    expect(screen.getByText("Bill No: FOOD-000042")).toBeInTheDocument();
    expect(screen.getByText("Date: 27 Sept 2026, 09:04 pm")).toBeInTheDocument();
    expect(screen.getByText("Table: T7")).toBeInTheDocument();
    expect(screen.getByText("Cashier: Ravi Kumar")).toBeInTheDocument();
    expect(screen.getByText("2 × 120.00")).toBeInTheDocument();
    expect(screen.getByText("Round off")).toBeInTheDocument();
    expect(screen.getByText("-0.35")).toBeInTheDocument();
    expect(screen.getByText("Paid by")).toBeInTheDocument();
    expect(screen.getByText("SAC 996331")).toBeInTheDocument();
    expect(screen.getByText("Thank you, visit again!")).toBeInTheDocument();
  });

  test("#76 an Owner's account bill prints its value but says it is not charged", () => {
    render(<Receipt data={{ ...bill, subtotal: 240, discount: 0, tax: 0, grand_total: 0, payment_method: "OWNER" }} />);
    expect(screen.getAllByText("OWNER'S ACCOUNT — NOT CHARGED")).toHaveLength(2); // the heading and the box
    expect(screen.queryByText("TAX INVOICE")).toBeNull(); // a ₹0 bill is not a tax invoice
    expect(screen.getAllByText("240.00").length).toBeGreaterThan(0); // the value is on the bill
    expect(screen.queryByText("Paid by")).toBeNull();
  });

  test("a counter bill has no table line, and a whole-rupee bill no round-off line", () => {
    render(<Receipt data={bill} />);
    expect(screen.queryByText(/^Table:/)).toBeNull();
    expect(screen.queryByText("Round off")).toBeNull();
  });

  test("a round-up prints with a plus sign", () => {
    render(<Receipt data={{ ...bill, subtotal: 198.5, round_off: 0.5, grand_total: 199 }} />);
    expect(screen.getByText("+0.50")).toBeInTheDocument();
  });

  test("printing waits for the logo to be decoded, so the first print is not missing it", async () => {
    render(<PrintArea receipts={[bill]} />);
    let decoded!: () => void;
    const decoding = new Promise<void>((asked) => {
      document.querySelector<HTMLImageElement>(".print-area .receipt-logo")!.decode = () => {
        asked();
        return new Promise<void>((r) => { decoded = r; });
      };
    });
    const print = vi.spyOn(window, "print").mockImplementation(() => {});
    const done = printWhenReady();
    await decoding;
    expect(print).not.toHaveBeenCalled();
    decoded();
    await done;
    expect(print).toHaveBeenCalledTimes(1);
    print.mockRestore();
  });

  test("a fresh sale carries no marking", () => {
    render(<Receipt data={bill} />);
    expect(screen.queryByText("DUPLICATE")).toBeNull();
    expect(screen.queryByText(/CANCELLED/)).toBeNull();
  });

  test("a reprint from bill history is marked DUPLICATE", () => {
    render(<Receipt data={{ ...bill, reprint: true }} />);
    expect(screen.getByText("DUPLICATE")).toBeTruthy();
  });

  test("a cancelled bill prints as NOT a valid bill, with the reason", () => {
    render(<Receipt data={{ ...bill, reprint: true, cancelled: { reason: "rung up on the wrong table" } }} />);
    expect(screen.getByText("CANCELLED — NOT A VALID BILL")).toBeTruthy();
    expect(screen.getByText("Reason: rung up on the wrong table")).toBeTruthy();
  });

  test("each receipt is given its own 80mm named page", () => {
    render(<PrintArea receipts={[bill, { ...bill, bill_no: "ALC-000007", type: "ALCOHOL" }]} />);
    const receipts = document.querySelectorAll<HTMLElement>(".print-area .receipt");
    expect(receipts).toHaveLength(2);
    expect(receipts[0].style.getPropertyValue("page")).toBe("receipt-0");
    expect(receipts[1].style.getPropertyValue("page")).toBe("receipt-1");
    const css = document.querySelector(".print-area style")!.textContent!;
    expect(css).toMatch(/@page receipt-0 \{ size: 80mm \d+mm/);
    expect(css).toMatch(/@page receipt-1 \{ size: 80mm \d+mm/);
    // `80mm auto` is invalid CSS and was silently dropped by Chrome.
    expect(css).not.toContain("auto");
  });
});

describe("AC Hall and Packing charges (25 Dec 2026)", () => {
  test("prints AC Hall Charges and Packing Charges only when non-zero, after the discount and before the tax", () => {
    const { unmount } = render(<Receipt data={{ ...bill, subtotal: 500, discount: 20, tax: 26.26, round_off: -0.26, grand_total: 551, gst_rate: 5, ac_charge: 15, packing_charge: 30 }} />);
    const rows = [...document.querySelectorAll(".receipt-totals .receipt-row")].map((r) => r.firstElementChild?.textContent);
    expect(rows.slice(0, 5)).toEqual(["Subtotal", "Discount", "AC Hall Charges", "Packing Charges", "CGST @2.5%"]);
    expect(screen.getByText("15.00")).toBeInTheDocument();
    expect(screen.getByText("30.00")).toBeInTheDocument();
    unmount();
    render(<Receipt data={{ ...bill, ac_charge: 0, packing_charge: 0 }} />);
    expect(screen.queryByText("AC Hall Charges")).toBeNull();
    expect(screen.queryByText("Packing Charges")).toBeNull();
  });
});
