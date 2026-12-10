/**
 * Coverage for the remaining screens: login, the guest QR menu, the catalog,
 * bill history, the audit log, the cafe till, tables and the dashboard.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable, sessionUser } from "../test/render";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
const signIn = vi.hoisted(() => vi.fn());

vi.mock("../lib/api", () => ({
  callable: (...args: unknown[]) => callable.fn(...args),
  getToken: () => "t",
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  ApiError: class ApiError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));
const bar = vi.hoisted(() => ({ has: undefined as boolean | undefined }));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return {
    ...actual,
    useSession: () => ({
      user: { ...sessionUser("admin"), has_bar: bar.has },
      role: "admin",
      connection: "connected",
      loading: false,
      signIn,
      signOut: vi.fn(),
      refresh: vi.fn(),
    }),
    useRealtime: () => {},
  };
});

import { LoginScreen } from "./Login";
import { GuestMenuScreen } from "./GuestMenu";
import { CatalogScreen } from "./Catalog";
import { OrdersScreen } from "./Orders";
import { AuditScreen } from "./Audit";
import { CafeScreen } from "./Cafe";
import { money } from "../lib/format";
import { TablesScreen } from "./Tables";
import { ApiError } from "../lib/api";

beforeEach(() => {
  signIn.mockReset();
  callable.fn = vi.fn();
});

/* ── login ──────────────────────────────────────────────────────────────── */

describe("login", () => {
  test("signs in with what was typed", async () => {
    signIn.mockResolvedValue(undefined);
    renderScreen(<LoginScreen />);
    await userEvent.type(screen.getByLabelText(/username/i), "reception1");
    await userEvent.type(screen.getByLabelText(/password/i, { selector: "input" }), "Dinner#2026");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    await waitFor(() => expect(signIn).toHaveBeenCalledWith("reception1", "Dinner#2026"));
  });

  test("the password can be revealed — staff mistype constantly with wet hands", async () => {
    renderScreen(<LoginScreen />);
    const field = screen.getByLabelText(/password/i, { selector: "input" });
    expect(field).toHaveAttribute("type", "password");
    await userEvent.click(screen.getByRole("button", { name: /show password/i }));
    expect(field).toHaveAttribute("type", "text");
  });

  /* T-10: the toggle used to sit inside the field's <label>, so a screen
     reader announced the input as "Password Show password". */
  test("T-10 the password input is named just 'Password'; the toggle is its own pressed/unpressed button", async () => {
    renderScreen(<LoginScreen />);
    const input = screen.getByRole("textbox", { name: "Username" }); // sanity: plain names
    expect(input).toBeInTheDocument();
    const pw = screen.getByLabelText(/password/i, { selector: "input" });
    expect(pw).toHaveAccessibleName("Password");
    expect(pw.closest("label")?.querySelector("button")).toBeFalsy();
    const toggle = screen.getByRole("button", { name: "Show password" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAttribute("aria-controls", pw.id);
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(pw).toHaveAttribute("type", "text");
  });

  test("shows the server's message and clears the password on failure", async () => {
    signIn.mockRejectedValue(new ApiError(401, "unauthenticated", "Invalid username or password"));
    renderScreen(<LoginScreen />);
    await userEvent.type(screen.getByLabelText(/username/i), "x");
    await userEvent.type(screen.getByLabelText(/password/i, { selector: "input" }), "wrong");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/invalid username or password/i);
    expect(screen.getByLabelText(/password/i, { selector: "input" })).toHaveValue("");
  });

  test("a throttled login shows a real countdown and locks the form", async () => {
    signIn.mockRejectedValue(new ApiError(429, "resource-exhausted", "Too many failed attempts."));
    renderScreen(<LoginScreen />);
    await userEvent.type(screen.getByLabelText(/username/i), "x");
    await userEvent.type(screen.getByLabelText(/password/i, { selector: "input" }), "y");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByText(/try again in 3:00/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in/i })).toBeDisabled();
  });
});

/* ── guest QR menu ──────────────────────────────────────────────────────── */

describe("guest QR menu", () => {
  const menu = {
    restaurant: "Next Level Family Restaurant",
    table: { id: "t1", label: "6", token: "tok" },
    categories: [
      {
        category: "Mains",
        items: [
          { id: "i1", kind: "food", name: "Masala Dosa", price: 120, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: true },
          { id: "i2", kind: "food", name: "Paneer Tikka", price: 180, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: false },
        ],
      },
    ],
  };

  function mockFetch(handler: (url: string, init?: RequestInit) => { ok: boolean; body: unknown }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const { ok, body } = handler(String(url), init);
        return { ok, json: async () => body, text: async () => JSON.stringify(body) } as Response;
      }),
    );
  }

  test("shows the table it was scanned from, so a guest trusts the code", async () => {
    mockFetch(() => ({ ok: true, body: { data: menu } }));
    renderScreen(<GuestMenuScreen />, "/menu/tok");
    expect(await screen.findByText("Table 6")).toBeInTheDocument();
    expect(screen.getByText("Next Level Family Restaurant")).toBeInTheDocument();
  });

  test("a sold-out dish cannot be added", async () => {
    mockFetch(() => ({ ok: true, body: { data: menu } }));
    renderScreen(<GuestMenuScreen />, "/menu/tok");
    await screen.findByText("Masala Dosa");
    expect(screen.getByText("Sold out")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^add$/i })).toHaveLength(1);
  });

  /* T-12: the guest is shown exactly what the server stores. The tester's
     cart: 2 × Achari Chicken Tikka (200) + Veg Roll (80) + Kingfisher Premium
     (250, 18% tax) = 730.00 before tax, 45.00 tax on the beer, 775.00 total —
     the amount on QR-000003 and on reception's card. */
  test("T-12 the guest cart shows the subtotal, the alcohol tax and the total the server will store", async () => {
    const barMenu = {
      ...menu,
      categories: [
        {
          category: "Starters",
          items: [
            { id: "f1", kind: "food", name: "Achari Chicken Tikka", price: 200, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: true },
            { id: "f2", kind: "food", name: "Veg Roll", price: 80, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: true },
          ],
        },
        {
          category: "Beer",
          items: [{ id: "a1", kind: "alcohol", name: "Kingfisher Premium", price: 250, tax_rate: 18, brand: null, bottle_size: "650ml", image_url: null, available: true }],
        },
      ],
    };
    mockFetch(() => ({ ok: true, body: { data: barMenu } }));
    renderScreen(<GuestMenuScreen />, "/menu/tok");
    await screen.findByText("Achari Chicken Tikka");
    // Each Add turns into a stepper once used, so always take the first one left.
    for (let i = 0; i < 3; i++) await userEvent.click(screen.getAllByRole("button", { name: /^add$/i })[0]);
    const tikka = screen.getByRole("group", { name: /quantity of achari chicken tikka/i });
    await userEvent.click(within(tikka).getByRole("button", { name: /one more/i }));

    await userEvent.click(screen.getByRole("button", { name: /view order/i }));
    const totals = await screen.findByRole("list", { name: /order total/i });
    expect(within(totals).getByText("₹730.00")).toBeInTheDocument();
    expect(within(totals).getByText(/tax on alcohol/i)).toBeInTheDocument();
    expect(within(totals).getByText("₹45.00")).toBeInTheDocument();
    expect(within(totals).getByText("₹775.00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /place order · ₹775\.00/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /view order/i })).toHaveTextContent("₹775.00");
  });

  test("a food-only guest cart shows no tax line", async () => {
    mockFetch(() => ({ ok: true, body: { data: menu } }));
    renderScreen(<GuestMenuScreen />, "/menu/tok");
    await userEvent.click(await screen.findByRole("button", { name: /^add$/i }));
    await userEvent.click(screen.getByRole("button", { name: /view order/i }));
    expect(screen.queryByText(/tax on alcohol/i)).toBeNull();
    expect(screen.getByRole("button", { name: /place order · ₹120\.00/i })).toBeInTheDocument();
  });

  test("placing an order posts the cart and then tracks it", async () => {
    const calls: string[] = [];
    mockFetch((url) => {
      calls.push(url);
      if (url.includes("/api/qr/menu/")) return { ok: true, body: { data: menu } };
      return { ok: true, body: { data: { public_ref: "r1", order_no: "QR-000001", status: "NEW", grand_total: 120 } } };
    });

    renderScreen(<GuestMenuScreen />, "/menu/tok");
    await userEvent.click(await screen.findByRole("button", { name: /^add$/i }));
    await userEvent.click(screen.getByRole("button", { name: /view order/i }));
    await userEvent.click(screen.getByRole("button", { name: /place order/i }));

    expect(await screen.findByText("Order placed")).toBeInTheDocument();
    expect(screen.getByText("QR-000001")).toBeInTheDocument();
    expect(screen.getByText("Received")).toBeInTheDocument();
    expect(calls.some((c) => c.includes("/api/qr/orders"))).toBe(true);
  });

  /* #32 (R1-25): the line under the steps follows the stage. A rejected order
     used to read "Your food is on its way to the kitchen". */
  test.each([
    ["NEW", /restaurant has your order/i],
    ["ACCEPTED", /sent to the kitchen/i],
    ["PREPARING", /kitchen is cooking/i],
    ["READY", /ready/i],
    ["SERVED", /served, enjoy your meal/i],
    ["REJECTED", /sorry, the restaurant could not take this order/i],
    ["CANCELLED", /this order was cancelled/i],
  ])("a %s order tells the guest where it is", async (status, text) => {
    mockFetch((url) =>
      url.includes("/api/qr/menu/") ? { ok: true, body: { data: menu } } : { ok: true, body: { data: { public_ref: "r1", order_no: "QR-000001", status, grand_total: 120 } } },
    );
    const { container } = renderScreen(<GuestMenuScreen />, "/menu/tok");
    await userEvent.click(await screen.findByRole("button", { name: /^add$/i }));
    await userEvent.click(screen.getByRole("button", { name: /view order/i }));
    await userEvent.click(screen.getByRole("button", { name: /place order/i }));
    await screen.findByText("Order placed");
    const line = container.querySelector(".guest-hint, .guest-cancelled")!.textContent!;
    expect(line).toMatch(text);
    if (status !== "NEW") expect(line).not.toMatch(/on its way to the kitchen/i);
  });

  /* 21 Nov 2026 audit S-2: an order is readable only with the guest session the
     server issued to the phone that placed it. */
  describe("guest session", () => {
    const placedBody = { data: { public_ref: "r1", order_no: "QR-000001", status: "NEW", grand_total: 120, guest_session: "sess-from-server" } };
    beforeEach(() => localStorage.clear());
    // Mounted on the app's real route, so the table code comes from the URL.
    const renderAt = (path: string) =>
      render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/menu/:token" element={<GuestMenuScreen />} />
          </Routes>
        </MemoryRouter>,
      );

    async function placeOne() {
      await userEvent.click(await screen.findByRole("button", { name: /^add$/i }));
      await userEvent.click(screen.getByRole("button", { name: /view order/i }));
      await userEvent.click(screen.getByRole("button", { name: /place order/i }));
      await screen.findByText("Order placed");
    }
    const header = (init?: RequestInit) => new Headers(init?.headers).get("x-guest-session");

    test("the session the server issues is kept for this table", async () => {
      mockFetch((url) => (url.includes("/api/qr/menu/") ? { ok: true, body: { data: menu } } : { ok: true, body: placedBody }));
      renderAt("/menu/tok");
      await placeOne();
      expect(localStorage.getItem("nlfr.qr.session.tok")).toBe("sess-from-server");
    });

    test("a phone that already has a session sends it with its next order", async () => {
      localStorage.setItem("nlfr.qr.session.tok", "sess-earlier");
      const posted: Array<string | null> = [];
      mockFetch((url, init) => {
        if (url.includes("/api/qr/menu/")) return { ok: true, body: { data: menu } };
        if (init?.method === "POST") posted.push(header(init));
        return { ok: true, body: placedBody };
      });
      renderAt("/menu/tok");
      await placeOne();
      expect(posted).toEqual(["sess-earlier"]);
    });

    test("following the order sends the session; the ref alone is not enough", async () => {
      const polled: Array<string | null> = [];
      mockFetch((url, init) => {
        if (url.includes("/api/qr/menu/")) return { ok: true, body: { data: menu } };
        if (url.includes("/api/qr/orders/r1")) polled.push(header(init));
        return { ok: true, body: placedBody };
      });
      renderAt("/menu/tok");
      await placeOne();
      await waitFor(() => expect(polled.length).toBeGreaterThan(0), { timeout: 7000 });
      expect(polled[0]).toBe("sess-from-server");
    }, 10_000);
  });

  test("says clearly that nothing is charged now", async () => {
    mockFetch(() => ({ ok: true, body: { data: menu } }));
    renderScreen(<GuestMenuScreen />, "/menu/tok");
    await userEvent.click(await screen.findByRole("button", { name: /^add$/i }));
    await userEvent.click(screen.getByRole("button", { name: /view order/i }));
    expect(screen.getByText(/nothing is charged now/i)).toBeInTheDocument();
  });

  test("an invalid table code is explained, not left blank", async () => {
    mockFetch(() => ({ ok: false, body: { error: { message: "This table code is not valid, please ask our staff." } } }));
    renderScreen(<GuestMenuScreen />, "/menu/bad");
    expect(await screen.findByText("This table code is not valid, please ask our staff.")).toBeInTheDocument();
    // V19: one sentence, not the server's words plus a second hint.
    expect(screen.queryByText(/member of staff/i)).toBeNull();
  });
});

/* ── catalog ────────────────────────────────────────────────────────────── */

describe("catalog", () => {
  const cat = { id: "c1", name: "Mains", status: "active", sort_order: 0, kind: "food", sales_channel: "RESTAURANT" };
  const item = {
    id: "i1", name: "Masala Dosa", category_id: "c1", category_name: "Mains", price: 120, stock_qty: null,
    description: null, brand: null, bottle_size: null, tax_rate: 0, status: "active", kind: "food", image_url: null,
  };

  // B8: an empty Bar menu says what to do first; no lone "All" chip, no dead "+ Item".
  test("an empty Bar tab asks for a category first", async () => {
    callable.fn = makeCallable({
      "queries.listCategories": (b: { kind?: string }) => (b?.kind === "alcohol" ? [] : [cat]),
      "queries.listCatalogItems": (b: { kind?: string }) => (b?.kind === "alcohol" ? [] : [item]),
    });
    renderScreen(<CatalogScreen />);
    await screen.findByText("Masala Dosa");
    await userEvent.click(screen.getByRole("tab", { name: "Bar" }));
    expect(await screen.findByText("No bar items")).toBeInTheDocument();
    expect(screen.getByText("Add a bar category first, then add items.")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Search drinks…")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "All" })).toBeNull();
    expect(screen.getByRole("button", { name: "+ Item" })).toBeDisabled();
  });

  test("marking something unavailable is one tap from the list", async () => {
    const spy = makeCallable({
      "queries.listCategories": [cat],
      "queries.listCatalogItems": [item],
      "catalogAdmin.upsertCatalogItem": { ok: true },
    });
    callable.fn = spy;

    renderScreen(<CatalogScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /mark masala dosa unavailable/i }));
    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("catalogAdmin", "upsertCatalogItem", { id: "i1", kind: "food", status: "inactive" }),
    );
  });

  test("changing a price asks for confirmation and shows old versus new", async () => {
    callable.fn = makeCallable({
      "queries.listCategories": [cat],
      "queries.listCatalogItems": [item],
      "catalogAdmin.upsertCatalogItem": { ok: true },
    });

    renderScreen(<CatalogScreen />);
    await userEvent.click(await screen.findByText("Masala Dosa"));
    const price = screen.getByLabelText(/price/i);
    await userEvent.clear(price);
    await userEvent.type(price, "140");
    await userEvent.click(screen.getByRole("button", { name: /^save$/i }));

    expect(await screen.findByText(/confirm the price change/i)).toBeInTheDocument();
    expect(screen.getByText(/recorded in the audit log against your name/i)).toBeInTheDocument();
    // Scope to the confirm dialog: the old price also still shows in the list behind it.
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/₹120\.00/)).toBeInTheDocument();
    expect(within(dialog).getByText(/₹140\.00/)).toBeInTheDocument();
  });

  test("the bar catalog asks for tax and bottle size, the food one does not", async () => {
    callable.fn = makeCallable({
      "queries.listCategories": [{ ...cat, kind: "alcohol" }],
      "queries.listCatalogItems": [{ ...item, kind: "alcohol", tax_rate: 18 }],
    });
    renderScreen(<CatalogScreen />);
    await userEvent.click(screen.getByRole("tab", { name: /^bar$/i }));
    await userEvent.click(await screen.findByText("Masala Dosa"));
    expect(screen.getByLabelText(/tax rate/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^size/i)).toBeInTheDocument();
  });
});

/* ── bill history ───────────────────────────────────────────────────────── */

describe("bill history", () => {
  const summary = {
    id: "b1", bill_no: "FOOD-000001", type: "FOOD", customer_name: "Ravi",
    created_at: new Date().toISOString(), grand_total: 240, payment_method: "Cash", status: "settled",
  };

  test("lists bills and opens one", async () => {
    callable.fn = makeCallable({
      "queries.listOrders": { orders: [summary], total: 1 },
      "queries.getBill": {
        ...summary, source: null, customer_phone: "-", subtotal: 240, discount: 0, tax: 0,
        website_order_no: null,
        items: [{ item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 2, tax_rate: 0, line_total: 240 }],
      },
    });

    renderScreen(<OrdersScreen />);
    await userEvent.click(await screen.findByText("FOOD-000001"));
    expect(await screen.findByText("Masala Dosa")).toBeInTheDocument();
    expect(screen.getByText(/this bill is final and cannot be changed/i)).toBeInTheDocument();
    expect(screen.getByText(/^Food · /)).toBeInTheDocument(); // V11: not the database word FOOD
  });

  test("V11: a bar bill is labelled Bar, not the database word ALCOHOL", async () => {
    callable.fn = makeCallable({ "queries.listOrders": { orders: [{ ...summary, bill_no: "ALC-000001", type: "ALCOHOL" }], total: 1 } });
    renderScreen(<OrdersScreen />);
    expect(await screen.findByText("Bar", { selector: ".orders-mid *" })).toBeInTheDocument();
    expect(screen.queryByText("ALCOHOL")).not.toBeInTheDocument();
  });

  test("M6 with nothing on the bar there is no Bar filter", async () => {
    bar.has = false;
    callable.fn = makeCallable({ "queries.listOrders": { orders: [summary], total: 1 } });
    renderScreen(<OrdersScreen />);
    expect(await screen.findByText("FOOD-000001")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Food" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Bar" })).not.toBeInTheDocument();
    bar.has = undefined;
  });

  test("offers no way to edit or delete a bill — they are immutable", async () => {
    callable.fn = makeCallable({
      "queries.listOrders": { orders: [summary], total: 1 },
      "queries.getBill": {
        ...summary, source: null, customer_phone: "-", subtotal: 240, discount: 0, tax: 0,
        website_order_no: null, items: [],
      },
    });

    renderScreen(<OrdersScreen />);
    await userEvent.click(await screen.findByText("FOOD-000001"));
    await screen.findByText(/cannot be changed/i);
    expect(screen.queryByRole("button", { name: /edit/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /void/i })).toBeNull();
  });

  // #70: a bill from a month already reported offers no Cancel, just says why.
  test.each([[true, false], [false, true]])("month closed %s: Cancel bill shown %s", async (closed, canCancel) => {
    callable.fn = makeCallable({
      "queries.listOrders": { orders: [summary], total: 1 },
      "queries.getBill": { ...summary, source: null, customer_phone: "-", subtotal: 240, discount: 0, tax: 0, website_order_no: null, items: [], month_closed: closed },
    });
    renderScreen(<OrdersScreen />);
    await userEvent.click(await screen.findByText("FOOD-000001"));
    await screen.findByText(/cannot be changed/i);
    expect(!!screen.queryByRole("button", { name: "Cancel bill" })).toBe(canCancel);
    expect(!!screen.queryByText("Month closed — this bill can't be cancelled.")).toBe(closed);
  });

  // B5: an unfiltered empty day is not a "no match": no filter to clear.
  test("no bills yet today says so, without a Clear date button", async () => {
    callable.fn = makeCallable({ "queries.listOrders": { orders: [], total: 0 } });
    renderScreen(<OrdersScreen />);
    expect(await screen.findByText("No bills yet today")).toBeInTheDocument();
    expect(screen.queryByText("No bills match")).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear date" })).toBeNull();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeDisabled(); // nothing to export
  });

  /* Cloud-scale audit: a busy day has far more bills than one page. */
  test("a day's takings come from the server's whole-day summary, not the bills on screen", async () => {
    callable.fn = makeCallable({
      "queries.listOrders": { orders: [summary], total: 5000, has_more: true, next_cursor: "c1", summary: { bills: 5000, voided: 12, gross: 4123456.5 } },
    });
    renderScreen(<OrdersScreen />);
    expect(await screen.findByText(/5000 bills · 12 cancelled, not counted/)).toBeInTheDocument();
    expect(screen.getByText("₹41,23,456.50")).toBeInTheDocument();
  });

  test("Load more fetches the next page with the server's cursor and appends it", async () => {
    const second = { ...summary, id: "b2", bill_no: "FOOD-000000" };
    const spy = makeCallable({
      "queries.listOrders": (b: { cursor?: string }) =>
        b.cursor === "c1" ? { orders: [second], has_more: false, next_cursor: null, summary: null } : { orders: [summary], has_more: true, next_cursor: "c1", summary: null },
    });
    callable.fn = spy;
    renderScreen(<OrdersScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("FOOD-000000")).toBeInTheDocument();
    expect(screen.getByText("FOOD-000001")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  test("says the immutability rule on the screen itself", async () => {
    callable.fn = makeCallable({ "queries.listOrders": { orders: [], total: 0 } });
    renderScreen(<OrdersScreen />);
    expect(await screen.findByText(/a correction is a new bill/i)).toBeInTheDocument();
  });
});

/* ── audit log ──────────────────────────────────────────────────────────── */

describe("audit log", () => {
  // #74 W2: the filter is in staff words; the raw entity type is still what it sends.
  test("filters by what staff call things, with no website orders", async () => {
    const spy = makeCallable({ "queries.auditLog": { entries: [], has_more: false } });
    callable.fn = spy;
    renderScreen(<AuditScreen />);
    const filter = await screen.findByLabelText("Entity");
    const names = within(filter).getAllByRole("option").map((o) => o.textContent);
    expect(names).toEqual(expect.arrayContaining(["Everything", "Table bill", "KOT", "Table", "Staff", "Menu item (food)"]));
    expect(names.some((n) => /website/i.test(n ?? ""))).toBe(false);
    await userEvent.selectOptions(filter, "KOT");
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith("queries", "auditLog", expect.objectContaining({ entity_type: "kitchen_ticket" })));
  });

  test("reads like a ledger: who, what, when, and the detail on demand", async () => {
    callable.fn = makeCallable({
      "queries.auditLog": {
        entries: [
          {
            id: 1, actor_id: "u1", actor_username: "anita", actor_role: "manager",
            action: "menu.item.price_change", entity_type: "food_item", entity_id: "i1",
            details: { name: "Masala Dosa", price: { from: 120, to: 140 } }, created_at: "2026-09-19T10:00:00.000Z",
          },
        ],
        total: 1,
      },
    });

    renderScreen(<AuditScreen />);
    // V7: in words, not the code; the detail as lines, not JSON.
    expect(await screen.findByText("Price changed", { selector: ".aud-action" })).not.toHaveClass("is-danger"); // V7: red only for undoing
    expect(screen.queryByText("menu.item.price_change")).toBeNull();
    expect(screen.getByText(/anita/)).toBeInTheDocument();

    await userEvent.click(screen.getByText("Price changed", { selector: ".aud-action" }).closest("button")!);
    expect(await screen.findByText("₹120.00 → ₹140.00")).toBeInTheDocument();
    expect(screen.getByText("Price")).toBeInTheDocument();
    expect(document.querySelector(".aud-detail")!.textContent).not.toMatch(/[{}"]/);
  });

  test("V7 only a cancel, void, delete or reject is marked red", async () => {
    const e = (id: number, action: string) => ({ id, actor_id: "u1", actor_username: "anita", actor_role: "manager", action, entity_type: "bill", entity_id: `b${id}`, details: {}, created_at: "2026-09-19T10:00:00.000Z" });
    callable.fn = makeCallable({ "queries.auditLog": { entries: [e(1, "bill.void"), e(2, "staff.delete"), e(3, "qr_order.reject"), e(4, "bill.create")], has_more: false } });
    renderScreen(<AuditScreen />);
    for (const t of ["Bill cancelled", "Staff deleted", "QR order rejected"]) expect(await screen.findByText(t, { selector: ".aud-action" })).toHaveClass("is-danger");
    expect(screen.getByText("Bill created", { selector: ".aud-action" })).not.toHaveClass("is-danger");
  });

  test("V7 the action filter is a list in staff words that sends the action code", async () => {
    const spy = makeCallable({ "queries.auditLog": { entries: [], has_more: false } });
    callable.fn = spy;
    renderScreen(<AuditScreen />);
    await userEvent.selectOptions(await screen.findByLabelText("Action"), "Bill cancelled");
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith("queries", "auditLog", expect.objectContaining({ action: "bill.void" })));
  });

  /* #42 (R1-37): days are the restaurant's (IST), not UTC; a row names the bill, table or person, not an internal id. */
  test("groups by the IST day and shows the bill / table / username instead of the id", async () => {
    const e = (id: number, entity_id: string, details: unknown) => ({ id, actor_id: "u1", actor_username: "anita", actor_role: "manager", action: "x", entity_type: "bill", entity_id, details, created_at: "2026-09-19T20:00:00.000Z" });
    callable.fn = makeCallable({ "queries.auditLog": { entries: [
      e(1, "bill_9f2c", { bill_no: "FOOD-000123" }),
      e(2, "tbl_77aa", { table_no: { from: "T1", to: "T2" } }),
      e(3, "u_31bd", { username: "ravi" }),
      e(4, "s_x", {}),
    ], total: 4 } });
    renderScreen(<AuditScreen />);
    expect(await screen.findByRole("heading", { name: /^Sun, 20 Sept,? 2026$/ })).toBeInTheDocument(); // 01:30 IST on the 20th
    expect(screen.getByText("FOOD-000123")).toHaveAttribute("title", "bill_9f2c");
    expect(screen.getByText("T2")).toBeInTheDocument();
    expect(screen.getByText("ravi")).toBeInTheDocument();
    expect(screen.getByText("s_x")).toBeInTheDocument(); // nothing better to show
  });

  test("pages by has_more, without a total", async () => {
    const entry = { id: 1, actor_id: "u1", actor_username: "anita", actor_role: "manager", action: "bill.create", entity_type: "food_bill", entity_id: "b1", details: {}, created_at: "2026-09-19T10:00:00.000Z" };
    callable.fn = makeCallable({ "queries.auditLog": { entries: [entry], has_more: true, total: null } });
    renderScreen(<AuditScreen />);
    expect(await screen.findByRole("button", { name: "Older" })).toBeEnabled();
    expect(screen.queryByText(/ of /)).toBeNull();
  });

  test("says plainly that nothing here can be edited or removed", async () => {
    callable.fn = makeCallable({ "queries.auditLog": { entries: [], total: 0 } });
    renderScreen(<AuditScreen />);
    expect(await screen.findByText(/nothing here can be edited or removed/i)).toBeInTheDocument();
  });
});

/* ── cafe till ──────────────────────────────────────────────────────────── */

describe("cafe till", () => {
  beforeEach(() => localStorage.clear());
  const cat = { id: "c1", name: "Tea", status: "active", sort_order: 0, kind: "cafe", sales_channel: "OUTSIDE_CAFE" };
  const chai = {
    id: "i1", name: "Cafe Chai", category_id: "c1", category_name: "Tea", price: 20, stock_qty: null,
    description: null, brand: null, bottle_size: null, tax_rate: 0, status: "active", kind: "cafe", image_url: null,
  };

  test("the day's total is the server's whole-day figure, beyond the bills listed", async () => {
    callable.fn = makeCallable({
      "queries.listCategories": [cat],
      "queries.listCatalogItems": [chai],
      "queries.listBills": [],
      "queries.dayTotals": { bills: 2150, voided: 1, gross: 221450 },
    });
    renderScreen(<CafeScreen />);
    expect(await screen.findByRole("button", { name: "2150 bills" })).toBeInTheDocument();
    expect(screen.getByText("₹2,21,450.00")).toBeInTheDocument();
  });

  test("D3 the View bill bar shows the payable total, GST included", async () => {
    callable.fn = makeCallable({ "queries.listCategories": [cat], "queries.listCatalogItems": [chai], "queries.listBills": [] });
    renderScreen(<CafeScreen />);
    await userEvent.click(await screen.findByText("Cafe Chai"));
    const bar = await screen.findByRole("button", { name: /view bill/i });
    expect(within(bar).getByText("₹21.00")).toBeInTheDocument(); // 20 + 5%
  });

  test("A6 a sale not yet settled comes back for the same cashier after the session ends", async () => {
    callable.fn = makeCallable({ "queries.listCategories": [cat], "queries.listCatalogItems": [chai], "queries.listBills": [] });
    const first = renderScreen(<CafeScreen />);
    await userEvent.click(await screen.findByText("Cafe Chai"));
    first.unmount();
    renderScreen(<CafeScreen />);
    expect(await screen.findByText(/your unsaved bill was restored/i)).toBeInTheDocument();
    expect(within(await screen.findByRole("button", { name: /view bill/i })).getByText("₹21.00")).toBeInTheDocument();
  });

  test("settles a sale as a CAFE bill; its lines send no tax rate (the menu sets it)", async () => {
    const spy = makeCallable({
      "queries.listCategories": [cat],
      "queries.listCatalogItems": [chai],
      "queries.listBills": [],
      "billing.createBill": { id: "b1", bill_no: "CAFE-000001", type: "CAFE" },
    });
    callable.fn = spy;

    renderScreen(<CafeScreen />);
    await userEvent.click(await screen.findByText("Cafe Chai"));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    // "Save" rather than "Save & print": this test is about the bill the
    // server is sent, and jsdom has no window.print(). The counter now has
    // both, which is the point — it could not print at all before.
    expect(screen.getByRole("button", { name: /save & print/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      const call = spy.mock.calls.find((c) => c[1] === "createBill");
      expect((call![2] as any).type).toBe("CAFE");
      expect((call![2] as any).items[0]).not.toHaveProperty("tax_rate");
    });
  });

  test("gives the operator their own takings summary — they have no dashboard", async () => {
    callable.fn = makeCallable({
      "queries.listCategories": [cat],
      "queries.listCatalogItems": [chai],
      "queries.listBills": [],
    });
    renderScreen(<CafeScreen />);
    expect(await screen.findByText(/today at this counter/i)).toBeInTheDocument();
  });

  test("today's takings leave out a cancelled bill and yesterday's sales", async () => {
    const now = new Date();
    const bill = (id: string, grand_total: number, created_at: string, voided = false) => ({
      id, bill_no: id, type: "CAFE", customer_name: "-", created_at, grand_total, payment_method: "Cash", status: "paid", voided,
    });
    callable.fn = makeCallable({
      "queries.listCategories": [cat],
      "queries.listCatalogItems": [chai],
      "queries.listBills": [
        bill("CAFE-000003", 40, now.toISOString()),
        bill("CAFE-000002", 100, now.toISOString(), true),
        bill("CAFE-000001", 500, new Date(now.getTime() - 36 * 3600_000).toISOString()),
      ],
    });
    renderScreen(<CafeScreen />);
    expect(await screen.findByRole("button", { name: "1 bill" })).toBeInTheDocument();
    expect(screen.getByText(money(40))).toBeInTheDocument();
    expect(screen.queryByText(money(140))).not.toBeInTheDocument();
  });
});

/* ── tables ─────────────────────────────────────────────────────────────── */

describe("tables and QR codes", () => {
  const t = { id: "t1", table_no: "6", seats: 4, status: "available", qr_token: "tok", open_orders: 0, new_orders: 0, menu_url: "/menu/tok", bill: null };

  /* #23: each card says at a glance whether the table is free, its running bill, or an order waiting. */
  test("cards show Free, Occupied with the running bill, and an order pending", async () => {
    callable.fn = makeCallable({ "queries.qrAdminTables": [
      t,
      { ...t, id: "t2", table_no: "7", bill: 480 },
      { ...t, id: "t3", table_no: "8", new_orders: 1, open_orders: 1 },
    ] });
    renderScreen(<TablesScreen />);
    const card = async (n: string) => (await screen.findByText(`Table ${n}`)).closest(".tbl-card") as HTMLElement;
    expect(within(await card("6")).getByText("Free")).toBeInTheDocument();
    expect(within(await card("7")).getByText("Occupied ₹480.00")).toBeInTheDocument();
    expect(within(await card("8")).getByText(/order pending/i)).toBeInTheDocument();
  });

  test("lists tables and offers a printable code", async () => {
    callable.fn = makeCallable({ "queries.qrAdminTables": [t] });
    renderScreen(<TablesScreen />);
    expect(await screen.findByText("Table 6")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /show qr/i }));
    expect(await screen.findByText(/print this, laminate it/i)).toBeInTheDocument();
    expect(screen.getByText(/scan to see the menu and order/i)).toBeInTheDocument();
  });

  /* #15 / #25: a name over 16 characters and seats outside 1-50 are said inline and block Save; 0 seats is never saved as 4. */
  test("the table form checks the name length and the seats inline", async () => {
    const sent: unknown[] = [];
    callable.fn = makeCallable({ "queries.qrAdminTables": [t], "tablesAdmin.createTable": (b: unknown) => { sent.push(b); return { id: "t9" }; } });
    renderScreen(<TablesScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "+ Table" }));
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByLabelText(/table number or name/i);
    const seats = within(dialog).getByLabelText(/seats/i);
    const save = within(dialog).getByRole("button", { name: "Save" });
    await userEvent.type(name, "Garden Table 16ch");
    expect(within(dialog).getByText("16 characters at most.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    await userEvent.type(name, "{Backspace}");
    await userEvent.clear(seats);
    await userEvent.type(seats, "0");
    expect(within(dialog).getByText("Seats must be a whole number from 1 to 50.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    await userEvent.clear(seats);
    await userEvent.type(seats, "6");
    await userEvent.click(save);
    await waitFor(() => expect(sent).toEqual([{ id: undefined, table_no: "Garden Table 16c", seats: 6 }]));
  });

  /* #24: an in-app sheet, not the browser's confirm(): Cancel changes nothing; confirming makes the new code. */
  test("regenerating a code warns that the printed one stops working", async () => {
    const sent: unknown[] = [];
    callable.fn = makeCallable({ "queries.qrAdminTables": [t], "tablesAdmin.regenerateQrToken": (b: unknown) => { sent.push(b); return { id: "t1" }; } });
    renderScreen(<TablesScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /new code/i }));
    let dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/The printed QR on this table will stop working\. Generate a new code\?/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(sent).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: /new code/i }));
    dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Generate new code" }));
    await waitFor(() => expect(sent).toEqual([{ id: "t1" }]));
  });

  /* #22: T2 before T10, as a person counts. */
  test("tables are listed in natural order", async () => {
    callable.fn = makeCallable({ "queries.qrAdminTables": ["T10", "T2", "T1"].map((n, i) => ({ ...t, id: `t${i}`, table_no: n })) });
    renderScreen(<TablesScreen />);
    await screen.findByText("Table T10");
    expect([...document.querySelectorAll(".tbl-card strong")].map((e) => e.textContent)).toEqual(["Table T1", "Table T2", "Table T10"]);
  });

  test("Delete table asks first, then deletes and the table leaves the list", async () => {
    let list = [t];
    const sent: unknown[] = [];
    callable.fn = makeCallable({
      "queries.qrAdminTables": () => list,
      "tablesAdmin.deleteTable": (body: unknown) => { sent.push(body); list = []; return { id: "t1", table_no: "6", archived: true }; },
    });
    renderScreen(<TablesScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /delete table 6/i }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/history/i);
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    expect(sent).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: /delete table 6/i }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete table" }));
    await waitFor(() => expect(sent).toEqual([{ id: "t1" }]));
    expect(await screen.findByText(/table 6 removed/i)).toBeInTheDocument();
    expect(screen.queryByText("Table 6")).toBeNull();
  });

  test("a table with an open bill is not deleted, and the reason shows", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminTables": [t],
      "tablesAdmin.deleteTable": () => { throw new Error("Table 6 has an open bill or a pending order. Settle, release or reject it first."); },
    });
    renderScreen(<TablesScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /delete table 6/i }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete table" }));
    expect(await screen.findByText(/has an open bill/i)).toBeInTheDocument();
  });
});
