/**
 * Retry safety across a lost reply and a page reload (fix/transaction-retry-safety).
 *
 * Till: the sale's retry key is kept in localStorage until the server confirms
 * the bill, so after a reload the till asks about it before anything else and
 * a resend reuses it. Guest QR menu: one key per cart, kept until confirmed.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { renderScreen, makeCallable } from "../test/render";
import type { CatalogItem, Category } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
const user = vi.hoisted(() => ({ current: { id: "u_cash1", username: "cash1", full_name: "Cash One", role: "billing" } as any }));
vi.mock("../lib/api", () => ({
  callable: (...args: unknown[]) => callable.fn(...args),
  getToken: () => "t",
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  ApiError: class extends Error {},
}));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return { ...actual, useRealtime: () => {}, useSessionUser: () => user.current };
});

import { BillingScreen } from "./Billing";
import { GuestMenuScreen } from "./GuestMenu";
import { pendingKey } from "../lib/pendingSale";

const cat: Category = { id: "c1", name: "Mains", status: "active", sort_order: 0, kind: "food", sales_channel: "RESTAURANT" };
const item = (over: Partial<CatalogItem> = {}): CatalogItem => ({
  id: "i1", name: "Masala Dosa", category_id: "c1", category_name: "Mains", price: 120,
  stock_qty: null, description: null, brand: null, bottle_size: null, tax_rate: 0,
  status: "active", kind: "food", image_url: null, ...over,
});
const baseMap = {
  "queries.listCategories": [cat],
  "queries.listCatalogItems": [item(), item({ id: "i2", name: "Paneer Tikka", price: 180 })],
  "queries.listTables": [],
};
const KEY = pendingKey("u_cash1", "FOOD");
const stored = () => JSON.parse(localStorage.getItem(KEY) || "null");
const createCalls = () => (callable.fn as any).mock.calls.filter((c: any[]) => c[1] === "createBill");

async function ringUpAndSave(name = "Masala Dosa") {
  await userEvent.click(screen.getByRole("tab", { name: /direct sale/i }));
  await userEvent.click(await screen.findByText(name));
  await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
  await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
  await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
}

/** A sale sent, reply lost: the server may or may not have it. */
async function loseOneSale() {
  callable.fn = makeCallable({ ...baseMap, "billing.createBill": () => { throw new Error("Network error"); } });
  renderScreen(<BillingScreen kind="food" />);
  await ringUpAndSave();
  await screen.findByText(/was not confirmed/i);
  cleanup(); // the page is reloaded
  return stored();
}

beforeEach(() => {
  user.current = { id: "u_cash1", username: "cash1", full_name: "Cash One", role: "billing" };
});

describe("till: an unconfirmed sale survives a reload", () => {
  test("the key and cart are kept until confirmed, with no customer or payment details", async () => {
    const p = await loseOneSale();
    expect(p.clientRef).toBe(createCalls()[0][2].client_ref);
    expect(p.staffId).toBe("u_cash1");
    expect(p.till).toBe("FOOD");
    expect(p.lines[0]).toMatchObject({ item_id: "i1", qty: 1, price: 120 });
    const raw = localStorage.getItem(KEY)!;
    expect(raw).not.toMatch(/customer|phone|payment|card|upi/i);
  });

  test("after a reload, a sale the server DID bill is reported and never resent", async () => {
    const p = await loseOneSale();
    const lookup = vi.fn(() => ({ found: true, id: "b7", bill_no: "FOOD-000007", grand_total: 120 }));
    callable.fn = makeCallable({ ...baseMap, "billing.findBillByClientRef": lookup, "billing.createBill": () => { throw new Error("must not resend"); } });
    renderScreen(<BillingScreen kind="food" />);
    expect(await screen.findByText(/billed as FOOD-000007 — do not charge it again/i)).toBeInTheDocument();
    expect(lookup).toHaveBeenCalledWith({ client_ref: p.clientRef });
    expect(stored()).toBeNull();
    expect(createCalls()).toHaveLength(0);
  });

  test("a sale the server did NOT bill is restored and resent with the SAME key", async () => {
    const p = await loseOneSale();
    callable.fn = makeCallable({
      ...baseMap,
      "billing.findBillByClientRef": { found: false },
      "billing.createBill": { id: "b1", bill_no: "FOOD-000001", type: "FOOD" },
    });
    renderScreen(<BillingScreen kind="food" />);
    await userEvent.click(await screen.findByRole("button", { name: /restore sale/i }));
    await userEvent.click(await screen.findByRole("button", { name: /view bill/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0][2].client_ref).toBe(p.clientRef);
    await waitFor(() => expect(stored()).toBeNull());
  });

  test("an unresolved sale is not silently replaced by a new one, and discarding asks first", async () => {
    await loseOneSale();
    callable.fn = makeCallable({ ...baseMap, "billing.findBillByClientRef": { found: false }, "billing.createBill": { id: "b2", bill_no: "FOOD-000002", type: "FOOD" } });
    renderScreen(<BillingScreen kind="food" />);
    await screen.findByRole("button", { name: /restore sale/i });
    await ringUpAndSave("Paneer Tikka");
    expect(await screen.findByText(/restore or discard the unconfirmed sale/i)).toBeInTheDocument();
    expect(createCalls()).toHaveLength(0);

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(screen.getByRole("button", { name: /discard/i }));
    expect(stored()).not.toBeNull();
    confirm.mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: /discard/i }));
    expect(stored()).toBeNull();
    confirm.mockRestore();
  });

  test("a different cashier on the same tablet does not see or resolve it", async () => {
    await loseOneSale();
    user.current = { id: "u_cash2", username: "cash2", full_name: "Cash Two", role: "billing" };
    const lookup = vi.fn(() => ({ found: false }));
    callable.fn = makeCallable({ ...baseMap, "billing.findBillByClientRef": lookup });
    renderScreen(<BillingScreen kind="food" />);
    await screen.findByText("Masala Dosa");
    expect(screen.queryByText(/unconfirmed sale/i)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(stored()).not.toBeNull();
  });

  test("editing the cart after a lost reply: if the first attempt WAS billed, stop", async () => {
    let n = 0;
    callable.fn = makeCallable({
      ...baseMap,
      "billing.createBill": () => { n += 1; throw new Error("Network error"); },
      "billing.findBillByClientRef": { found: true, id: "b3", bill_no: "FOOD-000003", grand_total: 120 },
    });
    renderScreen(<BillingScreen kind="food" />);
    await ringUpAndSave();
    await screen.findByText(/was not confirmed/i);
    await userEvent.click(screen.getByRole("button", { name: /^edit$/i }));
    await userEvent.click(await screen.findByText("Paneer Tikka"));
    await userEvent.click(await screen.findByRole("button", { name: /^settle/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    expect(await screen.findByText(/WAS billed as FOOD-000003/)).toBeInTheDocument();
    expect(n).toBe(1);
  });
});

describe("guest QR menu: one key per cart", () => {
  const menu = {
    restaurant: "Next Level Family Restaurant",
    table: { id: "t1", label: "6", token: "tok" },
    categories: [{ category: "Mains", items: [
      { id: "i1", kind: "food", name: "Masala Dosa", price: 120, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: true },
    ] }],
  };
  const posts: any[] = [];
  function mockFetch(onPost: (n: number) => { ok: boolean; body: unknown } | "network") {
    posts.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/api/qr/menu/")) return { ok: true, json: async () => ({ data: menu }) } as Response;
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        const r = onPost(posts.length);
        if (r === "network") throw new TypeError("Failed to fetch");
        return { ok: r.ok, json: async () => r.body } as Response;
      }
      return { ok: true, json: async () => ({ data: { status: "NEW" } }) } as Response;
    }));
  }
  const open = () => render(
    <MemoryRouter initialEntries={["/menu/tok"]}><Routes><Route path="/menu/:token" element={<GuestMenuScreen />} /></Routes></MemoryRouter>,
  );
  async function placeDosa() {
    await userEvent.click(await screen.findByRole("button", { name: /^add$/i }));
    await userEvent.click(screen.getByRole("button", { name: /view order/i }));
    await userEvent.click(screen.getByRole("button", { name: /place order/i }));
  }
  const placed = { ok: true, body: { data: { public_ref: "r1", order_no: "QR-000001", status: "NEW", grand_total: 120, guest_session: "s" } } };

  test("a retry, and a retry after reloading, send the same key; the next order gets a new one", async () => {
    mockFetch((n) => (n <= 2 ? "network" : placed));
    open();
    await placeDosa();
    await screen.findByText(/failed to fetch/i);
    await userEvent.click(screen.getByRole("button", { name: /place order/i })); // tap again
    await waitFor(() => expect(posts).toHaveLength(2));
    cleanup(); // reload, add the same dish again
    open();
    await placeDosa();
    expect(await screen.findByText("Order placed")).toBeInTheDocument();
    expect(posts).toHaveLength(3);
    expect(posts[0].client_ref).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    expect(posts[1].client_ref).toBe(posts[0].client_ref);
    expect(posts[2].client_ref).toBe(posts[0].client_ref);
    expect(localStorage.getItem("nlfr.qr.pending.tok")).toBeNull();
  });

  test("a different cart is a different order, with a different key", async () => {
    mockFetch(() => "network");
    open();
    await placeDosa();
    await screen.findByText(/failed to fetch/i);
    await userEvent.click(screen.getAllByRole("button", { name: /one more/i }).at(-1)!);
    await userEvent.click(screen.getByRole("button", { name: /place order/i }));
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1].items[0].qty).toBe(2);
    expect(posts[1].client_ref).not.toBe(posts[0].client_ref);
  });

  test("the server's refusal of a reused key is shown to the guest", async () => {
    mockFetch(() => ({ ok: false, body: { success: false, error: "This order was already sent. Please refresh the page and check your orders." } }));
    open();
    await placeDosa();
    expect(await screen.findByText(/already sent/i)).toBeInTheDocument();
  });
});
