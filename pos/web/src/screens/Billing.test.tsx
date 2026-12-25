/**
 * The till. The subtlety worth testing: a session holding both food and
 * alcohol settles into TWO bills, only the alcohol one is taxed, and a
 * discount splits pro-rata with the remainder landing on the last group so
 * the parts add back to exactly what was entered.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable } from "../test/render";
import type { CatalogItem, Category, TableRow } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../lib/api", () => ({
  callable: (...args: unknown[]) => callable.fn(...args),
  getToken: () => "t",
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  ApiError: class extends Error {},
}));
const who = vi.hoisted(() => ({ id: null as string | null, role: undefined as string | undefined }));
const realtime = vi.hoisted(() => ({ handlers: [] as Array<{ fn: () => void; types?: string[] }> }));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return {
    ...actual,
    useRealtime: (fn: () => void, types?: string[]) => { realtime.handlers.push({ fn, types }); },
    // A6: a signed-in cashier only where a test names one; otherwise no session, as before.
    useSession: () => (who.id || who.role ? { user: { id: who.id ?? "u_r" }, role: who.role } : null),
  };
});

// The docked (≥1100px) bill only where a test asks for it.
const wide = vi.hoisted(() => ({ on: false }));
vi.mock("../lib/useMediaQuery", () => ({ useMediaQuery: () => wide.on }));

import { BillingScreen } from "./Billing";

const cat = (over: Partial<Category> = {}): Category => ({
  id: "c1", name: "Mains", status: "active", sort_order: 0, kind: "food", sales_channel: "RESTAURANT", ...over,
});
const item = (over: Partial<CatalogItem> = {}): CatalogItem => ({
  id: "i1", name: "Masala Dosa", category_id: "c1", category_name: "Mains", price: 120,
  stock_qty: null, description: null, brand: null, bottle_size: null, tax_rate: 0,
  status: "active", kind: "food", image_url: null, ...over,
});
const table = (over: Partial<TableRow> = {}): TableRow => ({
  id: "t1", table_no: "6", seats: 4, status: "available", session_id: null, customer_name: null,
  customer_phone: null, opened_at: null, subtotal: 0, tax: 0, grand_total: 0, item_count: 0, ...over,
});

const baseMap = {
  "queries.listCategories": [cat()],
  "queries.listCatalogItems": [item(), item({ id: "i2", name: "Paneer Tikka", price: 180 })],
  "queries.listTables": [table()],
};

beforeEach(() => {
  callable.fn = makeCallable(baseMap);
  wide.on = false;
});

/** Table mode needs an open table; these tests bill at the counter. */
const directSale = () => userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));

describe("food till", () => {
  test("lists the catalog and the tables", async () => {
    renderScreen(<BillingScreen kind="food" />);
    expect(await screen.findByText("Masala Dosa")).toBeInTheDocument();
    expect(screen.getByText("Paneer Tikka")).toBeInTheDocument();
  });

  test("D1 in Table mode with no table chosen, a dish is not added and the till asks for a table", async () => {
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByText("Masala Dosa"));
    expect(await screen.findByText("Choose a table first")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view bill/i })).not.toBeInTheDocument();
  });

  test("M4 with no table picked the docked bill says what to do, and its fields are off", async () => {
    wide.on = true;
    renderScreen(<BillingScreen kind="food" />);
    const bill = await screen.findByRole("complementary", { name: "Current bill" });
    expect(within(bill).getByText("Pick a table or start a Direct sale")).toBeInTheDocument();
    expect(within(bill).getByText("No table selected")).toBeInTheDocument();
    expect(within(bill).getByLabelText("Discount in rupees")).toBeDisabled();
    expect(within(bill).getByLabelText("Payment mode")).toBeDisabled();
    expect(within(bill).queryByRole("button", { name: /add customer/i })).not.toBeInTheDocument();
    await directSale();
    expect(within(bill).getByLabelText("Discount in rupees")).toBeEnabled();
  });

  test("tapping an item adds it and the running total appears, with the default 5% GST", async () => {
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    const bar = await screen.findByRole("button", { name: /view bill/i });
    expect(within(bar).getByText("₹126.00")).toBeInTheDocument(); // 120 + 5%
  });

  test("V3 the View bill bar shows what Settle charges, rounded off like the bill", async () => {
    callable.fn = makeCallable({ ...baseMap, "queries.listCatalogItems": [item({ price: 119 })] });
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    expect(within(await screen.findByRole("button", { name: /view bill/i })).getByText("₹125.00")).toBeInTheDocument(); // 124.95 -> 125
  });

  test("V3 an open table's tile shows its payable total", async () => {
    callable.fn = makeCallable({ ...baseMap, "queries.listTables": [table({ status: "open", session_id: "s1", item_count: 1, subtotal: 200, grand_total: 200, payable: 210 })] });
    renderScreen(<BillingScreen kind="food" />);
    expect(within(await screen.findByRole("button", { name: /^6/ })).getByText("₹210.00")).toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: /^6/ })).getByText("1 item")).toBeInTheDocument(); // V9
  });

  test("tapping the same item twice makes it quantity two, not two lines", async () => {
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    const tile = await screen.findByText("Masala Dosa");
    await userEvent.click(tile);
    await userEvent.click(tile);
    const bar = await screen.findByRole("button", { name: /view bill/i });
    expect(within(bar).getByText("₹252.00")).toBeInTheDocument(); // 240 + 5%
  });

  test("a sold-out item cannot be added", async () => {
    callable.fn = makeCallable({ ...baseMap, "queries.listCatalogItems": [item({ stock_qty: 0 })] });
    renderScreen(<BillingScreen kind="food" />);
    await screen.findByText("Sold out");
    const tile = screen.getByText("Masala Dosa").closest("button")!;
    expect(tile).toBeDisabled();
  });

  test("a direct sale creates one bill with an idempotency key", async () => {
    const spy = makeCallable({ ...baseMap, "billing.createBill": { id: "b1", bill_no: "FOOD-000001", type: "FOOD" } });
    callable.fn = spy;

    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    // "Save only" rather than "Save & print": this test is about the bill the
    // server is sent, and jsdom has no window.print().
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      const call = spy.mock.calls.find((c) => c[1] === "createBill");
      expect(call).toBeTruthy();
      const body = call![2] as any;
      expect(body.type).toBe("FOOD");
      expect(body.items).toHaveLength(1);
      // The pricing code (lib/money.ts computeFoodBill) reads `name`, not
      // `item_name`. Sending only item_name is rejected with "Each item must
      // have a name" — a bug that only shows up at the moment of settling.
      expect(body.items[0].name).toBe("Masala Dosa");
      expect(body.items[0].price).toBe(120);
      expect(body.items[0].qty).toBe(1);
      // A stable key so a double-tap on a slow tablet cannot mint two bills.
      expect(typeof body.client_ref).toBe("string");
      expect(body.client_ref.length).toBeGreaterThan(8);
    });
  });

  /* Settling is the last screen before a bill becomes immutable, so it offers
     the three ways out the Flask till had. "Edit" went missing when printing
     was added, which left no way back from the confirmation. */
  test("settle offers Edit, Save and Save & print, and Edit goes back to the bill", async () => {
    callable.fn = makeCallable(baseMap);
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));

    expect(await screen.findByRole("button", { name: /^edit$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save & print/i })).toBeInTheDocument();

    // Edit must return to the bill, not strand the cashier on a closed sheet.
    await userEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    expect(await screen.findByLabelText(/discount in rupees/i)).toBeInTheDocument();
    // Nothing was billed.
    expect((callable.fn as any).mock.calls.filter((c: any[]) => c[1] === "createBill")).toHaveLength(0);
  });

  /* The idempotency key is the only thing between a lost response and charging
     a customer twice, so pin both halves: a retry must reuse it, an edit must
     not. Modelled on a settle that FAILS — after a success the cart is cleared,
     so a "retry" of the same cart only exists when the first attempt failed. */
  test("a retry reuses the idempotency key; editing the cart mints a new one", async () => {
    let attempt = 0;
    const spy = makeCallable({
      ...baseMap,
      "billing.createBill": () => {
        attempt += 1;
        if (attempt <= 2) throw new Error("the network dropped");
        return { id: "b1", bill_no: "FOOD-000001", type: "FOOD" };
      },
    });
    callable.fn = spy;

    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));

    const settleOnce = async () => {
      await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
      await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
      await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    };
    const refs = () => spy.mock.calls.filter((c) => c[1] === "createBill").map((c) => (c[2] as any).client_ref);

    await settleOnce();
    await waitFor(() => expect(refs()).toHaveLength(1));
    const first = refs()[0];
    expect(typeof first).toBe("string");

    // Same cart, second attempt: the server must be shown the SAME key so it
    // can recognise a replay instead of billing the customer twice.
    await settleOnce();
    await waitFor(() => expect(refs()).toHaveLength(2));
    expect(refs()[1]).toBe(first);

    // Now the cashier changes the order. That is a different sale, so it needs
    // its own key — reusing it would have the server hand back the first bill
    // and never charge the edited one.
    await userEvent.click(await screen.findByText("Paneer Tikka"));
    await settleOnce();
    await waitFor(() => expect(refs()).toHaveLength(3));
    expect(refs()[2]).not.toBe(first);
  });

  /* The React rewrite shipped without a receipt: settling printed nothing, and
     the one "Print receipt" button called a bare window.print() with no print
     stylesheet, so it printed a screenshot of the till. This pins the ported
     behaviour down. */
  test("Save & print settles the bill AND renders a real receipt", async () => {
    const spy = makeCallable({ ...baseMap, "billing.createBill": { id: "b1", bill_no: "FOOD-000042", type: "FOOD" } });
    callable.fn = spy;
    const print = vi.spyOn(window, "print").mockImplementation(() => {});

    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /save & print/i }));

    await waitFor(() => {
      expect(spy.mock.calls.find((c) => c[1] === "createBill")).toBeTruthy();
    });

    // The receipt is portalled to <body>, so query the document, not the
    // render container.
    await waitFor(() => {
      const area = document.querySelector(".print-area");
      expect(area).toBeTruthy();
      expect(area!.textContent).toContain("FOOD-000042");
      expect(area!.textContent).toContain("Masala Dosa");
      expect(area!.textContent).toContain("GRAND TOTAL");
    });

    await waitFor(() => expect(print).toHaveBeenCalled());
    print.mockRestore();
  });

  /* The server prices from the menu. A till that loaded the menu before a
     price change shows the old price; the slip must carry what was BILLED. */
  test("the receipt prints the saved bill's amounts, not a stale on-screen price", async () => {
    const saved = {
      id: "b1", bill_no: "FOOD-000043", type: "FOOD", source: "counter", customer_name: "-", customer_phone: "-",
      subtotal: 130, discount: 0, tax: 0, grand_total: 130, payment_method: "Cash", status: "PAID",
      created_at: "2026-10-14T15:00:00.000Z", website_order_no: null,
      items: [{ item_name: "Masala Dosa", qty: 1, price: 130, line_total: 130 }],
    };
    const spy = makeCallable({ ...baseMap, "billing.createBill": { id: "b1", bill_no: "FOOD-000043", type: "FOOD" }, "queries.getBill": saved });
    callable.fn = spy;
    const print = vi.spyOn(window, "print").mockImplementation(() => {});

    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /save & print/i }));

    await waitFor(() => expect(spy.mock.calls.find((c) => c[1] === "getBill")?.[2]).toEqual({ id: "b1" }));
    await waitFor(() => {
      const area = document.querySelector(".print-area");
      expect(area?.textContent).toContain("FOOD-000043");
      expect(area?.textContent).toContain("130.00");
    });
    await waitFor(() => expect(print).toHaveBeenCalled());
    print.mockRestore();
  });
});

describe("the food + alcohol split", () => {
  const mixed = {
    ...baseMap,
    "queries.listCatalogItems": [
      item(),
      item({ id: "a1", name: "Kingfisher", kind: "alcohol", price: 180, tax_rate: 18, bottle_size: "650ml" }),
    ],
  };

  test("a mixed sale previews TWO bills: food at the GST rate set, the drinks at their own rate", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();

    await userEvent.click(await screen.findByText("Masala Dosa")); // 120, no tax
    await userEvent.click(screen.getByText("Kingfisher")); // 180 + 18%
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));

    expect(await screen.findByText("Food bill")).toBeInTheDocument();
    expect(screen.getByText("Alcohol bill")).toBeInTheDocument();
    expect(screen.getByText(/creates two separate bills/i)).toBeInTheDocument();

    // Food: 120 × 5% (the default GST) = 6.00
    const foodCard = screen.getByText("Food bill").closest("div")!;
    expect(within(foodCard).getByText("₹6.00")).toBeInTheDocument();
    // Alcohol: 180 × 18% = 32.40
    const barCard = screen.getByText("Alcohol bill").closest("div")!;
    expect(within(barCard).getByText("₹32.40")).toBeInTheDocument();
  });

  test("a discount splits pro-rata and the parts add back to exactly the discount", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();

    await userEvent.click(await screen.findByText("Masala Dosa")); // 120
    await userEvent.click(screen.getByText("Kingfisher")); // 180  -> 300 subtotal
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));

    const discountField = screen.getByLabelText(/discount in rupees/i);
    await userEvent.clear(discountField);
    await userEvent.type(discountField, "50");

    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));

    // 50 × 120/300 = 20.00 on food; the remainder, 30.00, on the last group.
    const foodCard = await screen.findByText("Food bill");
    expect(within(foodCard.closest("div")!).getByText("−₹20.00")).toBeInTheDocument();
    const barCard = screen.getByText("Alcohol bill").closest("div")!;
    expect(within(barCard).getByText("−₹30.00")).toBeInTheDocument();
  });

  /* T-06: GST is on the value after the discount (CGST Act s.15(3)(a)), and
     the preview must show what the server will bill. 50 off a 120 + 180 cart:
     30.00 of it is the bar bill's, so the bar is taxed on 150.00 = 27.00, not
     32.40; the food's 20.00 share leaves 100.00 at 5% GST = 5.00; the whole
     sale is 300 − 50 + 27 + 5 = 282.00. */
  test("T-06 the bar bill is previewed taxed on its discounted value, and the total follows", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(screen.getByText("Kingfisher"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    const discountField = screen.getByLabelText(/discount in rupees/i);
    await userEvent.clear(discountField);
    await userEvent.type(discountField, "50");
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));

    const barCard = (await screen.findByText("Alcohol bill")).closest("div")!;
    expect(within(barCard).getByText("₹27.00")).toBeInTheDocument();
    expect(within(barCard).queryByText("₹32.40")).toBeNull();
    expect(screen.getByRole("button", { name: /save & print ₹282\.00/i })).toBeInTheDocument();
  });

  /* T-05: with Cash, a received amount below the total is a shortfall the
     cashier must resolve before saving; blank still means "exact". */
  test("T-05 Cash received below the total keeps Save and Save & print disabled until it covers the bill", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa")); // 120
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));

    const save = () => screen.getByRole("button", { name: /^save$/i });
    const print = () => screen.getByRole("button", { name: /save & print/i });
    expect(print()).toBeEnabled(); // blank = exact
    const received = screen.getByLabelText(/cash received/i);
    await userEvent.type(received, "88");
    expect(await screen.findByText(/short by/i)).toBeInTheDocument();
    expect(print()).toBeDisabled();
    expect(save()).toBeDisabled();

    await userEvent.clear(received);
    await userEvent.type(received, "126"); // 120 + 5% GST
    expect(print()).toBeEnabled();
    expect(save()).toBeEnabled();

    await userEvent.clear(received);
    await userEvent.type(received, "50");
    expect(print()).toBeDisabled();
    // Card and UPI are always exact: the cash check does not apply.
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /payment mode/i }), "UPI");
    expect(print()).toBeEnabled();
  });

  test("the payment mode is picked on the bill, before Settle, and the settle sheet has no second picker", async () => {
    const spy = makeCallable({ ...mixed, "billing.createBill": { id: "b1", bill_no: "FOOD-000001", type: "FOOD" } });
    callable.fn = spy;
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /payment mode/i }), "UPI");
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    expect(screen.getAllByRole("combobox", { name: /payment/i })).toHaveLength(1);
    expect(screen.queryByLabelText(/cash received/i)).toBeNull(); // cash only
    await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect((spy.mock.calls.find((c) => c[1] === "createBill")![2] as any).payment_method).toBe("UPI"));
  });

  /* A percentage is resolved on the client — the server only ever accepts
     rupees — so the conversion is the thing that can silently charge the wrong
     amount. #35: it is a % of the bill BEFORE tax (GST is then charged on what
     is left): Masala Dosa 120 + Kingfisher 180 = 300, and 10% of it is 30.00. */
  test("a percentage discount converts to rupees against the pre-tax subtotal", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();

    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(screen.getByText("Kingfisher"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));

    await userEvent.click(screen.getByRole("button", { name: "%" }));
    const pct = screen.getByLabelText(/discount percentage/i);
    await userEvent.clear(pct);
    await userEvent.type(pct, "10");

    // The field shows what it will actually take off, so the cashier can say
    // the number out loud before committing.
    expect(await screen.findByText(/10% of ₹300\.00 = ₹30\.00/)).toBeInTheDocument();

    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    // 30.00 split pro-rata: 120/300 of it on food = 12.00, remainder 18.00.
    const foodCard = await screen.findByText("Food bill");
    expect(within(foodCard.closest("div")!).getByText("−₹12.00")).toBeInTheDocument();
    const barCard = screen.getByText("Alcohol bill").closest("div")!;
    expect(within(barCard).getByText("−₹18.00")).toBeInTheDocument();
  });

  test("GST set to 0 takes the tax off the food bill", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    const gst = screen.getByLabelText(/gst percentage/i);
    await userEvent.clear(gst);
    await userEvent.type(gst, "0");
    expect(await screen.findByText(/no gst on this bill/i)).toBeInTheDocument();
    expect(screen.queryByText(/^CGST/)).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    expect(await screen.findByRole("button", { name: /save & print ₹120\.00/i })).toBeInTheDocument();
  });

  test("a GST rate that is not a slab is refused on screen and Settle is blocked", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    const gst = screen.getByLabelText(/gst percentage/i);
    await userEvent.clear(gst);
    await userEvent.type(gst, "7");
    expect(await screen.findByText(/gst must be 0, 5, 12, 18 or 28%/i)).toBeInTheDocument();
    for (const b of screen.getAllByRole("button", { name: /^settle/i })) expect(b).toBeDisabled();
  });

  /* #37/#50: a negative discount, and a cashier's discount over 20% (₹24 of ₹120), are said inline and block Settle. */
  test.each([["-10", /discount can't be negative/i], ["24.01", /discounts over 20% need a manager/i]])("discount %s is refused inline", async (d, msg) => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    const field = screen.getByLabelText(/discount in rupees/i);
    await userEvent.clear(field);
    await userEvent.type(field, d);
    expect(await screen.findByText(msg)).toBeInTheDocument();
    // #68: the input itself is marked invalid and described by the error.
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(msg);
    for (const b of screen.getAllByRole("button", { name: /^settle/i })) expect(b).toBeDisabled();
  });

  test("the bill shows the GST as CGST and SGST halves", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    expect(await screen.findByText("CGST 2.5%")).toBeInTheDocument();
    expect(screen.getByText("SGST 2.5%")).toBeInTheDocument();
    expect(screen.getAllByText("₹3.00").length).toBeGreaterThanOrEqual(2); // 6.00 split
  });

  test("a food-only sale previews one bill, not two", async () => {
    callable.fn = makeCallable(mixed);
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));

    expect(await screen.findByText("Food bill")).toBeInTheDocument();
    expect(screen.queryByText("Alcohol bill")).toBeNull();
  });
});

describe("bar till", () => {
  test("says plainly that every drink is taxed at its own rate", async () => {
    callable.fn = makeCallable({
      ...baseMap,
      "queries.listCatalogItems": [item({ id: "a1", name: "Kingfisher", kind: "alcohol", price: 180, tax_rate: 18 })],
    });
    renderScreen(<BillingScreen kind="alcohol" />);
    expect(await screen.findByText(/every drink is taxed at its own rate/i)).toBeInTheDocument();
  });

  test("shows the bottle size, because the same drink exists at several sizes", async () => {
    callable.fn = makeCallable({
      ...baseMap,
      "queries.listCatalogItems": [item({ id: "a1", name: "Kingfisher", kind: "alcohol", price: 180, tax_rate: 18, bottle_size: "650ml" })],
    });
    renderScreen(<BillingScreen kind="alcohol" />);
    expect(await screen.findByText("650ml")).toBeInTheDocument();
  });

  test("remaining stock is shown so a cashier does not oversell", async () => {
    callable.fn = makeCallable({
      ...baseMap,
      "queries.listCatalogItems": [item({ id: "a1", name: "Kingfisher", kind: "alcohol", price: 180, tax_rate: 18, stock_qty: 3 })],
    });
    renderScreen(<BillingScreen kind="alcohol" />);
    expect(await screen.findByText("3 left")).toBeInTheDocument();
  });
});

describe("when the bill cannot be saved", () => {
  /* The defect this pins: settle() used to close the settle sheet whether or
     not a bill had been written. On a failure the cashier was dropped back to
     a still-full basket with the reason rendered far up the menu column,
     usually scrolled out of view — so the button appeared to do nothing, and
     the temptation was to take the money anyway or press it again. */
  const failing = () => {
    const fn = makeCallable(baseMap);
    return vi.fn((...args: unknown[]) => {
      if (args[1] === "createBill") return Promise.reject(new Error("Cannot reach the POS server."));
      return (fn as any)(...args);
    });
  };

  async function settleAndFail() {
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
  }

  test("says so plainly, and that a retry never bills twice", async () => {
    callable.fn = failing();
    await settleAndFail();
    const note = await screen.findByText(/was not confirmed/i);
    expect(note).toHaveTextContent(/never billed twice/i);
    expect(note).toHaveTextContent(/Cannot reach the POS server/);
  });

  test("keeps the settle screen open so the cashier can retry", async () => {
    callable.fn = failing();
    await settleAndFail();
    await screen.findByText(/was not confirmed/i);
    // Still on the settle step, not dumped back to the basket.
    expect(screen.getByRole("button", { name: /^save$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /edit/i })).toBeInTheDocument();
  });

  test("does not clear the basket, so nothing has to be re-keyed", async () => {
    callable.fn = failing();
    await settleAndFail();
    await screen.findByText(/was not confirmed/i);
    expect(screen.getAllByText("Masala Dosa").length).toBeGreaterThan(0);
  });
});

/* FEAT-W: a waiter order's lines are on the table bill, tagged with the order.
   The till must send the tag back when it saves, and a dish the cashier adds
   must not merge into the waiter's line - or a later cancel of that order
   could no longer find its lines. */
describe("a table bill holding a waiter order", () => {
  const waiterLine = { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 1, tax_rate: 0, line_total: 120, order_ref: "wref1" };
  const openWithWaiterLine = () => {
    const spy = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 120, grand_total: 120, item_count: 1 })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [waiterLine], subtotal: 120, tax: 0, grand_total: 120 },
      "queries.saveTableSession": (b: any) => ({ id: "s1", items: b.items }),
    });
    callable.fn = spy;
    return spy;
  };

  test("saving sends each line's order_ref back unchanged, and a dish added at the till is its own untagged line", async () => {
    const spy = openWithWaiterLine();
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByRole("button", { name: /Masala Dosa/ }));
    await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("queries", "saveTableSession", expect.anything()));
    const body = spy.mock.calls.find((c: unknown[]) => c[1] === "saveTableSession")![2] as { items: Array<Record<string, unknown>> };
    expect(body.items).toEqual([
      expect.objectContaining({ item_id: "i1", qty: 1, order_ref: "wref1" }),
      expect.objectContaining({ item_id: "i1", qty: 1, order_ref: null }),
    ]);
  });

  // The server bills one line per dish; taxed as two lines of 80, this screen would ask for 262.
  test("two rounds of one dish with a discount: the total on screen is the total the server bills", async () => {
    const rounds = [["a", "Veg Roll", 80], ["b", "Veg Roll", 80], ["c", "Naan", 130]].map(([ref, name, price]) => ({ ...waiterLine, item_id: String(name), item_name: name, price, line_total: price, order_ref: ref }));
    callable.fn = makeCallable({ ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 290, grand_total: 290, item_count: 3 })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: rounds, subtotal: 290, tax: 0, grand_total: 290 } });
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    const off = screen.getByLabelText(/discount in rupees/i);
    await userEvent.clear(off); await userEvent.type(off, "40");
    await userEvent.click(screen.getByRole("button", { name: /^Settle/ }));
    expect(await screen.findByRole("button", { name: /Save & print ₹263/ })).toBeInTheDocument();
  });
});

describe("#76 Owner's account (no charge)", () => {
  const line = { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 2, tax_rate: 0, line_total: 240, order_ref: null };
  const openTable = () => {
    const spy = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 240, grand_total: 240, item_count: 2 })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [line], subtotal: 240, tax: 0, grand_total: 240 },
      "queries.saveTableSession": (b: any) => ({ id: "s1", items: b.items }),
      "billing.settleTable": { bills: [{ id: "b1", bill_no: "FOOD-000009" }] },
    });
    callable.fn = spy;
    return spy;
  };
  const toBill = async () => {
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
  };
  afterEach(() => { who.role = undefined; });

  test.each([["manager", true], ["admin", true], ["billing", false]])("%s: Owner's account offered = %s", async (role, offered) => {
    who.role = role;
    openTable();
    await toBill();
    expect(!!screen.queryByRole("option", { name: "Owner's account (free)" })).toBe(offered);
  });

  test("a direct sale too: OWNER and the note go with the bill, and the next sale is Cash again", async () => {
    who.role = "manager";
    const spy = makeCallable({ ...baseMap, "billing.createBill": { id: "b1", bill_no: "FOOD-000010" } });
    callable.fn = spy;
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /payment mode/i }), "Owner's account (free)");
    await userEvent.type(screen.getByLabelText(/note/i), "Parcel");
    await userEvent.click(screen.getByRole("button", { name: "Settle ₹0.00" }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("billing", "createBill", expect.objectContaining({ payment_method: "OWNER", note: "Parcel", discount: 0 })));
    expect(await screen.findByText("Owner's account — FOOD-000010, not charged")).toBeInTheDocument();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    expect(screen.getByRole("combobox", { name: /payment mode/i })).toHaveValue("Cash");
  });

  test("settling to it: ₹0 payable, no discount or GST asked, OWNER and the note sent", async () => {
    who.role = "manager";
    const spy = openTable();
    await toBill();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /payment mode/i }), "Owner's account (free)");
    expect(screen.queryByLabelText(/discount in rupees/i)).toBeNull();
    expect(screen.queryByLabelText(/GST percentage/i)).toBeNull();
    expect(screen.getByText(/not charged/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/note/i), "Owner's guests");
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    const dialog = await screen.findByRole("dialog", { name: /^settle/i });
    expect(within(dialog).queryByText("Bill total")).toBeNull(); // nothing is charged: no ₹240 "bill total"
    expect(within(dialog).getByText(/not charged/i)).toBeInTheDocument();
    expect(within(dialog).getByText("₹0.00")).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("billing", "settleTable", expect.objectContaining({ payment_method: "OWNER", note: "Owner's guests" })));
  });
});

describe("F2 moving a table's bill", () => {
  const dosa = { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 3, tax_rate: 0, line_total: 360 };
  const openTable6 = () => {
    const spy = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", item_count: 3 }), table({ id: "t2", table_no: "7" })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [dosa], subtotal: 360, tax: 0, grand_total: 360 },
      "queries.saveTableSession": (b: any) => ({ id: "s1", items: b.items, version: 4 }),
      "billing.moveTable": { session_id: "s1", table_no: "7" },
      "billing.moveItems": { session_id: "s1", table_no: "7" },
    });
    callable.fn = spy;
    return spy;
  };
  const startMove = async () => {
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /to table/i }), "t2");
  };

  test("Move whole table saves the bill, then moves it to the free table chosen", async () => {
    const spy = openTable6();
    await startMove();
    await userEvent.click(screen.getByRole("button", { name: "Move whole table" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("billing", "moveTable", expect.objectContaining({ session_id: "s1", to_table_id: "t2" })));
    const order = spy.mock.calls.map((c: unknown[]) => c[1]);
    expect(order.indexOf("saveTableSession")).toBeLessThan(order.indexOf("moveTable"));
  });

  test("Move items sends the lines picked with the saved version, then reloads the bill", async () => {
    const spy = openTable6();
    await startMove();
    expect(screen.getByRole("button", { name: "Move items" })).toBeDisabled();
    await userEvent.click(within(screen.getByRole("group", { name: /move how many masala dosa/i })).getByRole("button", { name: "One more" }));
    await userEvent.click(screen.getByRole("button", { name: "Move items" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("billing", "moveItems", expect.objectContaining({ session_id: "s1", to_table_id: "t2", version: 4, lines: [{ index: 0, item_id: "i1", qty: 1 }] })));
    expect(await screen.findByText(/moved to table 7/i)).toBeInTheDocument();
    // The bill is reloaded from the server (its new lines and version), not guessed.
    const calls = spy.mock.calls.map((c: unknown[]) => c[1]);
    expect(calls.lastIndexOf("getTableSession")).toBeGreaterThan(calls.indexOf("moveItems"));
  });
});

/* N4b: the tables strip reads in floor order, T1 T2 ... T10, not T1 T10 T2. */
test("the till lists tables in natural order", async () => {
  callable.fn = makeCallable({ ...baseMap, "queries.listTables": ["T10", "G2", "T2", "T1", "G1"].map((no, i) => table({ id: `t${i}`, table_no: no })) });
  renderScreen(<BillingScreen kind="food" />);
  const strip = await screen.findByRole("region", { name: "Tables" });
  await within(strip).findByText("T10");
  expect(within(strip).getAllByRole("button").map((b) => b.querySelector("strong")?.textContent)).toEqual(["G1", "G2", "T1", "T2", "T10"]);
});

/* All tables reachable: with 25 tables the strip wraps into rows (a grid of
   chips), and when there are very many it scrolls with a scrollbar that shows.
   It was one row with its scrollbar hidden, so T10, T11 ... were out of sight. */
test("every table is on the strip, which wraps into rows and never hides its scrollbar", async () => {
  const nos = Array.from({ length: 25 }, (_, i) => `T${25 - i}`);
  callable.fn = makeCallable({ ...baseMap, "queries.listTables": nos.map((no, i) => table({ id: `t${i}`, table_no: no })) });
  renderScreen(<BillingScreen kind="food" />);
  const strip = await screen.findByRole("region", { name: "Tables" });
  await within(strip).findByText("T25");
  expect(within(strip).getAllByRole("button").map((b) => b.querySelector("strong")?.textContent)).toEqual(Array.from({ length: 25 }, (_, i) => `T${i + 1}`));

  const css = readFileSync("src/screens/Billing.css", "utf8");
  const rule = css.match(/\.till-table-strip\s*\{([^}]*)\}/)?.[1] ?? "";
  expect(rule).toMatch(/display:\s*grid|flex-wrap:\s*wrap/);
  expect(rule).toMatch(/max-height:/);
  expect(rule).toMatch(/overflow-y:\s*auto/);
  expect(css).not.toMatch(/\.till-table-strip[^{]*\{[^}]*scrollbar-width:\s*none/);
  expect(css).not.toMatch(/\.till-table-strip::-webkit-scrollbar\s*\{\s*display:\s*none/);
});

/* A waiter order accepted on Live Orders opens its table's bill; the strip
   follows at once instead of showing the table free until the next reload. */
test("the strip refreshes when an order moves on the board", async () => {
  realtime.handlers.length = 0;
  let open = false;
  callable.fn = makeCallable({ ...baseMap, "queries.listTables": () => [table(open ? { status: "open", session_id: "s1", grand_total: 200, item_count: 1 } : {})] });
  renderScreen(<BillingScreen kind="food" />);
  const strip = await screen.findByRole("region", { name: "Tables" });
  await within(strip).findByText("4 seats");
  open = true;
  const h = realtime.handlers.filter((x) => x.types?.includes("qr_order.status"));
  expect(h.length).toBeGreaterThan(0);
  act(() => h[h.length - 1].fn());
  expect(await within(strip).findByText("1 item")).toBeInTheDocument();
});

/* R1-17 (#0): a till that had loaded a table before a waiter order was accepted
   onto it saved over the bill and the waiter's food vanished. The server now
   refuses a stale save (409); the till reloads the bill, keeps what the cashier
   added, and saves again with the fresh version. */
test("a stale save reloads the bill, keeps the cashier's new item, and the next save sends the fresh version", async () => {
  const waiterLine = { item_kind: "food", item_id: "i9", item_name: "Chicken Tikka", brand: "", bottle_size: "", price: 180, qty: 2, tax_rate: 0, line_total: 360, order_ref: "w1" };
  let fresh = false;
  const saves: any[] = [];
  const sessionAt = () => ({ id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null,
    items: fresh ? [waiterLine] : [], subtotal: fresh ? 360 : 0, tax: 0, grand_total: fresh ? 360 : 0, version: fresh ? 3 : 0 });
  callable.fn = makeCallable({
    ...baseMap,
    "queries.listTables": [table({ status: "open", session_id: "s1" })],
    "queries.getTableSession": () => sessionAt(),
    "queries.saveTableSession": (b: any) => {
      saves.push(b);
      if (saves.length === 1) { fresh = true; throw Object.assign(new Error("This table changed on another device; the bill has been reloaded."), { status: 409 }); }
      return { ...sessionAt(), version: 4, items: b.items };
    },
  });
  renderScreen(<BillingScreen kind="food" />);
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await screen.findByText(/Table 6 is open/);
  await userEvent.click(await screen.findByRole("button", { name: /Masala Dosa/ }));
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  expect(await screen.findByText(/changed on another device/i)).toBeInTheDocument();
  // The bill was re-fetched; the next save carries the waiter's line (with its tag) and the cashier's dish.
  expect(saves[0].version).toBe(0);
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1].version).toBe(3);
  expect(saves[1].items.map((l: any) => [l.item_id, l.order_ref ?? null])).toEqual([["i9", "w1"], ["i1", null]]);
});

/* R1-18: an order waiting to be accepted shows on the till's table strip, on a free or an open table. */
test("the table strip says when a table has an order waiting to be accepted", async () => {
  callable.fn = makeCallable({ ...baseMap, "queries.listTables": [table({ pending: 1 }), table({ id: "t2", table_no: "7", status: "open", session_id: "s2", item_count: 2, pending: 2 }), table({ id: "t3", table_no: "8" })] });
  renderScreen(<BillingScreen kind="food" />);
  const strip = await screen.findByRole("region", { name: "Tables" });
  expect(await within(strip).findByText("1 pending")).toBeInTheDocument();
  expect(within(strip).getByText("2 pending")).toBeInTheDocument();
  expect(within(strip).getAllByText(/pending/)).toHaveLength(2);
});

/* #53: an empty table left idle is released by the server. A save to it then
   gets a 404: the till says so, keeps what was typed, and reopening the table
   puts those lines on the new bill. */
test("a save to a released table says reopen it, keeps the lines, and reopening carries them", async () => {
  let released = false;
  const saves: any[] = [];
  const s1 = { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [], subtotal: 0, tax: 0, grand_total: 0, version: 0 };
  callable.fn = makeCallable({
    ...baseMap,
    "queries.listTables": () => [table(released ? {} : { status: "open", session_id: "s1" })],
    "queries.getTableSession": (b: any) => ({ ...s1, id: b.id }),
    "billing.openTable": () => ({ session: { ...s1, id: "s2" }, created: true }),
    "queries.saveTableSession": (b: any) => {
      saves.push(b);
      if (b.id === "s1") { released = true; throw Object.assign(new Error("Table session not found"), { status: 404 }); }
      return { ...s1, id: b.id, version: 1, items: b.items };
    },
  });
  renderScreen(<BillingScreen kind="food" />);
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await screen.findByText(/Table 6 is open/);
  await userEvent.click(await screen.findByRole("button", { name: /Masala Dosa/ }));
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  expect(await screen.findByText(/table 6 was released.*reopen it/i)).toBeInTheDocument();
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await screen.findByText(/Table 6 selected/); // #65: reopened by the save, not the tap
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  await waitFor(() => expect(saves).toHaveLength(2));
  expect([saves[1].id, saves[1].items.map((l: any) => l.item_id)]).toEqual(["s2", ["i1"]]);
});

/* #38 (R1-33): leaving a table with items not yet saved to it asks first -
   Save to table / Discard / Cancel - instead of silently dropping them. */
describe("unsaved items on a table", () => {
  const start = async () => {
    const spy = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", item_count: 0 }), table({ id: "t2", table_no: "7" })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [], subtotal: 0, tax: 0, grand_total: 0, version: 0 },
      "queries.saveTableSession": (b: any) => ({ id: "s1", items: b.items, version: 1 }),
    });
    callable.fn = spy;
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
    return { spy, dialog: await screen.findByRole("dialog", { name: /unsaved/i }) };
  };
  const saves = (spy: any) => spy.mock.calls.filter((c: unknown[]) => c[1] === "saveTableSession").length;

  // U1: tapping the tab you are already on is not leaving.
  test("tapping the active Table tab does nothing", async () => {
    callable.fn = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", item_count: 0 })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [], subtotal: 0, tax: 0, grand_total: 0, version: 0 },
    });
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(screen.getByRole("tab", { name: "Table" }));
    expect(screen.queryByRole("dialog", { name: /unsaved/i })).toBeNull();
    expect(screen.getByText(/Table 6 is open/)).toBeInTheDocument();
  });

  test("Cancel stays on the table with the item", async () => {
    const { spy, dialog } = await start();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText(/Table 6 is open/)).toBeInTheDocument();
    expect(saves(spy)).toBe(0);
  });

  test("Discard leaves without saving", async () => {
    const { spy, dialog } = await start();
    await userEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByText(/Table 6 is open/)).toBeNull());
    expect(saves(spy)).toBe(0);
  });

  test("Send to kitchen saves, then leaves", async () => {
    const { spy, dialog } = await start();
    await userEvent.click(within(dialog).getByRole("button", { name: "Send to kitchen" }));
    await waitFor(() => expect(saves(spy)).toBe(1));
    await waitFor(() => expect(screen.queryByText(/Table 6 is open/)).toBeNull());
  });
});

/* #65: tapping a free table only selects it; the table is opened (occupied) by the first save to it, never by the tap. */
test("a free table is opened by its first save, not by the tap", async () => {
  const s9 = { id: "s9", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [], subtotal: 0, tax: 0, grand_total: 0, version: 0 };
  const spy = makeCallable({ ...baseMap, "billing.openTable": { session: s9, created: true }, "queries.getTableSession": s9, "queries.saveTableSession": (b: any) => ({ ...s9, items: b.items, version: 1 }) });
  callable.fn = spy;
  renderScreen(<BillingScreen kind="food" />);
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await screen.findByText(/Table 6 selected/);
  await userEvent.click(await screen.findByRole("button", { name: /Masala Dosa/ }));
  expect(spy.mock.calls.some((c: unknown[]) => c[1] === "openTable")).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  await screen.findByText(/Table 6 is open/);
  const calls = spy.mock.calls.map((c: unknown[]) => c[1]);
  expect(calls.indexOf("openTable")).toBeLessThan(calls.indexOf("saveTableSession"));
  expect(spy.mock.calls.find((c: unknown[]) => c[1] === "saveTableSession")![2]).toMatchObject({ id: "s9", version: 0, items: [expect.objectContaining({ item_id: "i1" })] });
});

/* #69: the picked table was opened elsewhere first (a waiter's order): the till loads that bill with the cashier's lines on top and saves at its version - no 409. */
test("a picked table already opened elsewhere loads its bill, keeps the typed lines, and saves at its version", async () => {
  const w = { item_kind: "food", item_id: "i9", item_name: "Chicken Tikka", brand: "", bottle_size: "", price: 180, qty: 2, tax_rate: 0, line_total: 360, order_ref: "w1" };
  const s5 = { id: "s5", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [w], subtotal: 360, tax: 0, grand_total: 360, version: 3 };
  const saves: any[] = [];
  callable.fn = makeCallable({ ...baseMap, "billing.openTable": { session: s5, created: false }, "queries.getTableSession": s5,
    "queries.saveTableSession": (b: any) => { saves.push(b); if (b.version !== 3) throw Object.assign(new Error("This table changed on another device"), { status: 409 }); return { ...s5, items: b.items, version: 4 }; } });
  renderScreen(<BillingScreen kind="food" />);
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await userEvent.click(await screen.findByRole("button", { name: /Masala Dosa/ }));
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  expect(await screen.findByText(/opened on another device/i)).toBeInTheDocument();
  expect(saves).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect([saves[0].version, saves[0].items.map((l: any) => [l.item_id, l.qty, l.order_ref ?? null])]).toEqual([3, [["i9", 2, "w1"], ["i1", 1, null]]]);
});

/* #71: a saved line has gone to the kitchen. What the kitchen has served is
   locked on the bill; taking an unserved saved item off asks why (a void). */
describe("taking sent items off a table bill", () => {
  const dosa = { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 2, tax_rate: 0, line_total: 240, order_ref: null };
  const start = (served: Record<string, number>) => {
    const saves: any[] = [];
    const s1 = { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [dosa], subtotal: 240, tax: 0, grand_total: 240, version: 1, served };
    callable.fn = makeCallable({ ...baseMap, "queries.listTables": [table({ status: "open", session_id: "s1" })], "queries.getTableSession": s1,
      "queries.saveTableSession": (b: any) => { saves.push(b); return { ...s1, items: b.items, version: 2 }; } });
    renderScreen(<BillingScreen kind="food" />);
    return saves;
  };
  const stepper = async () => {
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    return screen.findByRole("group", { name: "Quantity of Masala Dosa" });
  };

  test("a served dish cannot be reduced", async () => {
    start({ i1: 2 });
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    expect(within(await stepper()).getByRole("button", { name: "One less" })).toBeDisabled();
    expect(screen.getByText("Served — can't be removed")).toBeInTheDocument();
  });

  test("an unserved sent dish is voided only with a reason", async () => {
    const saves = start({});
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await userEvent.click(within(await stepper()).getByRole("button", { name: "One less" }));
    await userEvent.click(screen.getByRole("button", { name: "Save to table" }));
    const dialog = await screen.findByRole("dialog", { name: /remove sent items/i });
    expect(within(dialog).getByText(/1 × Masala Dosa/)).toBeInTheDocument();
    expect(saves).toHaveLength(0);
    const go = within(dialog).getByRole("button", { name: "Remove and save" });
    expect(go).toBeDisabled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Guest changed mind" }));
    await userEvent.click(go);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect([saves[0].void_reason, saves[0].items[0].qty]).toEqual(["Guest changed mind", 1]);
  });
});

describe("A6 the session ends mid-sale: the unsaved bill is kept for the same cashier", () => {
  afterEach(() => { who.id = null; localStorage.clear(); });
  const dosa = { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 1, tax_rate: 0, line_total: 120 };

  test("a direct sale comes back after the same cashier signs in again, with a banner", async () => {
    who.id = "u1";
    const first = renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    first.unmount();
    renderScreen(<BillingScreen kind="food" />);
    expect(await screen.findByText(/your unsaved bill was restored/i)).toBeInTheDocument();
    expect(within(await screen.findByRole("button", { name: /view bill/i })).getByText("₹126.00")).toBeInTheDocument();
  });

  test("another cashier on the same tablet does not get it, and it stays kept for its owner", async () => {
    who.id = "u1";
    const first = renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    first.unmount();
    who.id = "u2";
    const second = renderScreen(<BillingScreen kind="food" />);
    await screen.findByText("Masala Dosa");
    expect(screen.queryByText(/your unsaved bill was restored/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /view bill/i })).toBeNull();
    second.unmount();
    who.id = "u1";
    renderScreen(<BillingScreen kind="food" />);
    expect(await screen.findByText(/your unsaved bill was restored/i)).toBeInTheDocument();
  });

  test("items added to an open table come back on top of its saved bill", async () => {
    who.id = "u1";
    callable.fn = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", item_count: 1 })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [dosa], subtotal: 120, tax: 0, grand_total: 120, version: 1 },
    });
    const first = renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByText("Paneer Tikka"));
    first.unmount();
    renderScreen(<BillingScreen kind="food" />);
    expect(await screen.findByText(/your unsaved items for table 6 were restored/i)).toBeInTheDocument();
    // 120 saved + 180 added, + 5% GST
    expect(await within(await screen.findByRole("button", { name: /view bill/i })).findByText("₹315.00")).toBeInTheDocument();
  });

  // A6-a: the table's bill was settled and a new party sat down (a new session):
  // the old items must not land on their bill.
  test.each([
    ["its open bill", table({ status: "open", session_id: "s1", item_count: 1 }), table({ status: "open", session_id: "s2", item_count: 1 })],
    ["a free table picked", table(), table({ status: "open", session_id: "s9", item_count: 1 })],
  ])("items kept for %s are not restored once the table has a different bill", async (_, before, after) => {
    who.id = "u1";
    const sessionOf = (id: string) => ({ id, table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [dosa], subtotal: 120, tax: 0, grand_total: 120, version: 1 });
    callable.fn = makeCallable({ ...baseMap, "queries.listTables": [before], "queries.getTableSession": sessionOf("s1") });
    const first = renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await userEvent.click(await screen.findByText("Paneer Tikka"));
    first.unmount();
    callable.fn = makeCallable({ ...baseMap, "queries.listTables": [after], "queries.getTableSession": sessionOf(after.session_id!) });
    renderScreen(<BillingScreen kind="food" />);
    expect(await screen.findByText("Not restored: Table 6's bill was closed.")).toBeInTheDocument();
    expect(screen.queryByText(/were restored/i)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText(/not restored/i)).toBeNull();
    expect(Object.keys(localStorage).filter((k) => k.startsWith("nlpos.draft."))).toEqual([]);
  });
});

// Two waiter orders of the same dish stay two lines on the till (each order can be
// cancelled on its own), so each is labelled with its order number.
test("a table's rounds are labelled with their order number", async () => {
  const dish = (ref: string) => ({ item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 1, tax_rate: 0, line_total: 120, order_ref: ref });
  callable.fn = makeCallable({
    ...baseMap,
    "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 240, grand_total: 240, item_count: 2 })],
    "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [dish("r1"), dish("r2")], subtotal: 240, tax: 0, grand_total: 240, order_nos: { r1: "WTR-000001", r2: "WTR-000002" } },
  });
  renderScreen(<BillingScreen kind="food" />);
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
  expect(await screen.findAllByText("WTR-000001")).not.toHaveLength(0);
  expect(screen.getAllByText("WTR-000002")).not.toHaveLength(0);
});

// B18: an item tapped while the table's bill is still loading is kept, not overwritten by the load.
test("B18 taps made while the table loads are kept and merged into the loaded bill", async () => {
  const line = (id: string, name: string, qty: number) => ({ item_kind: "food", item_id: id, item_name: name, brand: "", bottle_size: "", price: 120, qty, tax_rate: 0, line_total: 120 * qty, order_ref: null });
  let resolve!: (v: unknown) => void;
  callable.fn = makeCallable({
    ...baseMap,
    "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 240, grand_total: 240, item_count: 2 })],
    "queries.getTableSession": () => new Promise((r) => { resolve = r; }),
  });
  renderScreen(<BillingScreen kind="food" />);
  await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
  await userEvent.click(await screen.findByText("Masala Dosa")); // tapped before the bill arrives
  await userEvent.click(await screen.findByText("Paneer Tikka"));
  await act(async () => resolve({ id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [line("i1", "Masala Dosa", 2)], subtotal: 240, tax: 0, grand_total: 240, version: 1 }));
  await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
  expect((await screen.findByRole("group", { name: "Quantity of Masala Dosa" })).textContent).toContain("3");
  expect(screen.getByRole("group", { name: "Quantity of Paneer Tikka" }).textContent).toContain("1");
});

/* The live refresh (every 15 s, and after every save or order) must replace the
   saved part of the bill, never add it again: that doubled every quantity. */
describe("a live refresh of the open table", () => {
  const line = (id: string, name: string, qty: number) => ({ item_kind: "food", item_id: id, item_name: name, brand: "", bottle_size: "", price: 120, qty, tax_rate: 0, line_total: 120 * qty, order_ref: null });
  const bill = (items: unknown[]) => ({ id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items, subtotal: 240, tax: 0, grand_total: 240, version: 1 });
  const refresh = async () => {
    act(() => realtime.handlers.filter((x) => x.types?.includes("tables.changed")).at(-1)!.fn());
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); }); // past the debounce
  };
  const qty = (name: string) => screen.getByRole("group", { name: `Quantity of ${name}` }).textContent;

  test("keeps every quantity: saved ones as they are, unsaved ones once, and a tap made during the refresh", async () => {
    realtime.handlers.length = 0;
    let hold: Promise<unknown> | null = null;
    callable.fn = makeCallable({ ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 240, grand_total: 240, item_count: 2 })],
      "queries.getTableSession": async () => { await hold; return bill([line("i1", "Masala Dosa", 2)]); } });
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByText("Paneer Tikka")); // not saved yet
    await refresh();
    await refresh();
    let release!: () => void;
    hold = new Promise<void>((r) => { release = r; });
    await refresh();
    await userEvent.click(screen.getAllByText("Paneer Tikka")[0]); // while the refresh is on its way
    await act(async () => release());
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    expect(qty("Masala Dosa")).toContain("2");
    expect(qty("Paneer Tikka")).toContain("2");
  });

  test("after saving to a newly opened table, the bill stays as rung up", async () => {
    realtime.handlers.length = 0;
    let saved: unknown[] = [];
    callable.fn = makeCallable({ ...baseMap, "billing.openTable": { session: { id: "s1", version: 0 }, created: true },
      "queries.getTableSession": () => bill(saved), "queries.saveTableSession": (b: any) => { saved = b.items; return bill(saved); } });
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(screen.getByRole("button", { name: "Send to kitchen" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    await refresh();
    await refresh();
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    expect(qty("Masala Dosa")).toContain("1");
  });
});

/* 25 Dec 2026: AC Hall (a flat ₹15) and Packing charges on the food bill.
   Both are taxed at the food GST rate; the discount comes off the items only.
   Masala Dosa 120 at the default 5%: tax 6.00. AC 15 → +0.76 tax. Packing 20 → +1.00 tax. */
describe("AC Hall and Packing charges", () => {
  const toBill = async () => {
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
  };
  const acSwitch = () => screen.getByRole("switch", { name: /ac hall/i });
  const packingInput = () => screen.getByLabelText("Packing charges in rupees");

  test("AC Hall is off by default; turning it on shows AC Hall Charges ₹15.00 and raises the total", async () => {
    await toBill();
    expect(acSwitch()).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText("AC Hall Charges")).toBeNull();
    expect(screen.getByRole("button", { name: "Settle ₹126.00" })).toBeInTheDocument();
    await userEvent.click(acSwitch());
    expect(acSwitch()).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("AC Hall Charges")).toBeInTheDocument();
    expect(screen.getByText("₹15.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settle ₹142.00" })).toBeInTheDocument(); // 141.76 rounds to 142
  });

  test("Packing charges field sits under Discount and adds its line when > 0", async () => {
    await toBill();
    const discount = screen.getByLabelText("Discount in rupees");
    expect(packingInput()).toHaveValue("0");
    expect(discount.compareDocumentPosition(packingInput()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("Packing Charges")).toBeNull();
    await userEvent.clear(packingInput());
    await userEvent.type(packingInput(), "20");
    expect(screen.getByText("Packing Charges")).toBeInTheDocument();
    expect(screen.getByText("₹20.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settle ₹147.00" })).toBeInTheDocument();
  });

  test("a negative packing shows the inline error and Settle is disabled", async () => {
    await toBill();
    await userEvent.clear(packingInput());
    await userEvent.type(packingInput(), "-5");
    expect(screen.getByText("Packing charges can't be negative.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^settle/i })).toBeDisabled();
  });

  test("createBill is called with ac_hall true and packing_charge 20; afterwards AC is off and packing is 0 again", async () => {
    const spy = makeCallable({ ...baseMap, "billing.createBill": { id: "b1", bill_no: "FOOD-000001", type: "FOOD" } });
    callable.fn = spy;
    await toBill();
    await userEvent.click(acSwitch());
    await userEvent.clear(packingInput());
    await userEvent.type(packingInput(), "20");
    await userEvent.click(screen.getByRole("button", { name: "Settle ₹163.00" }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("billing", "createBill", expect.objectContaining({ ac_hall: true, packing_charge: 20 })));
    expect(await screen.findByText("Bill FOOD-000001 created")).toBeInTheDocument();
    await userEvent.click(await screen.findByText("Masala Dosa"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    expect(acSwitch()).toHaveAttribute("aria-checked", "false");
    expect(packingInput()).toHaveValue("0");
  });

  test("a table settle sends ac_hall and packing_charge", async () => {
    const line = { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 1, tax_rate: 0, line_total: 120, order_ref: null };
    const spy = makeCallable({
      ...baseMap,
      "queries.listTables": [table({ status: "open", session_id: "s1", subtotal: 120, grand_total: 120, item_count: 1 })],
      "queries.getTableSession": { id: "s1", table_id: "t1", table_no: "6", customer_name: "Walk-in", customer_phone: "-", status: "open", opened_at: null, settled_at: null, items: [line], subtotal: 120, tax: 0, grand_total: 120 },
      "queries.saveTableSession": (b: any) => ({ id: "s1", items: b.items }),
      "billing.settleTable": { bills: [{ id: "b1", bill_no: "FOOD-000009" }] },
    });
    callable.fn = spy;
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /^6/ }));
    await screen.findByText(/Table 6 is open/);
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(acSwitch());
    await userEvent.click(screen.getByRole("button", { name: "Settle ₹142.00" }));
    const dialog = await screen.findByRole("dialog", { name: /^settle/i });
    expect(within(dialog).getByText("AC Hall Charges")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("billing", "settleTable", expect.objectContaining({ ac_hall: true, packing_charge: 0 })));
  });

  test("a cart of drinks only on the food till: the charges are off, with a hint", async () => {
    callable.fn = makeCallable({ ...baseMap, "queries.listCatalogItems": [item({ id: "a1", name: "Kingfisher", kind: "alcohol", price: 180, tax_rate: 18 })] });
    renderScreen(<BillingScreen kind="food" />);
    await directSale();
    await userEvent.click(await screen.findByText("Kingfisher"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    expect(acSwitch()).toBeDisabled();
    expect(packingInput()).toBeDisabled();
    expect(screen.getByText("Charges go on the food bill")).toBeInTheDocument();
  });

  test("Bar billing shows neither control; the food till's docked bill shows both", async () => {
    wide.on = true;
    const { unmount } = renderScreen(<BillingScreen kind="alcohol" />);
    await screen.findByRole("complementary", { name: "Current bill" });
    expect(screen.queryByRole("switch", { name: /ac hall/i })).toBeNull();
    expect(screen.queryByLabelText("Packing charges in rupees")).toBeNull();
    unmount();
    renderScreen(<BillingScreen kind="food" />);
    await screen.findByRole("complementary", { name: "Current bill" });
    expect(acSwitch()).toBeInTheDocument();
    expect(packingInput()).toBeInTheDocument();
  });

  test("turning AC Hall on after a failed save is a different sale: a new idempotency key", async () => {
    let attempt = 0;
    const spy = makeCallable({
      ...baseMap,
      "billing.createBill": () => {
        attempt += 1;
        if (attempt === 1) throw new Error("the network dropped");
        return { id: "b1", bill_no: "FOOD-000001", type: "FOOD" };
      },
    });
    callable.fn = spy;
    await toBill();
    const refs = () => spy.mock.calls.filter((c) => c[1] === "createBill").map((c) => (c[2] as any).client_ref);
    await userEvent.click(screen.getByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(refs()).toHaveLength(1));
    await userEvent.click(await screen.findByRole("button", { name: /^edit/i }));
    await userEvent.click(acSwitch());
    await userEvent.click(screen.getByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(refs()).toHaveLength(2));
    expect(refs()[1]).not.toBe(refs()[0]);
  });
});
