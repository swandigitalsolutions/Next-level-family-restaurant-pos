/**
 * The waiter tablet (FEAT-W). What matters: the tables carry no money, an
 * order goes out as ids and quantities only, a lost reply keeps the cart and
 * the SAME retry key, and a rejection shows the reason as plain text with a
 * way to fix it.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable, sessionUser } from "../test/render";
import type { WaiterOrder, WaiterTable } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../lib/api", () => {
  class ApiError extends Error {
    status: number; code: string;
    constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
  }
  return { callable: (...args: unknown[]) => callable.fn(...args), getToken: () => "t", me: vi.fn(), login: vi.fn(), logout: vi.fn(), ApiError };
});
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return { ...actual, useRealtime: () => {}, useSession: () => ({ user: sessionUser("waiter"), role: "waiter", connection: "connected" }) };
});
vi.mock("../lib/useMediaQuery", () => ({ useMediaQuery: () => true }));

import { ApiError } from "../lib/api";
import { WaiterScreen } from "./Waiter";

const tables: WaiterTable[] = [
  { id: "t5", table_no: "T05", seats: 4, state: "free", my_orders: [] },
  { id: "t6", table_no: "T06", seats: 4, state: "pending", my_orders: [{ ref: "r9", order_no: "WTR-000009", display_status: "PENDING" }] },
];
const menu = {
  categories: [{
    category: "Starters",
    items: [
      { id: "tikka", kind: "food", name: "Chicken Tikka", price: 200, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: true },
      { id: "roll", kind: "food", name: "Veg Roll", price: 80, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: false },
    ],
  }],
};
const order = (over: Partial<WaiterOrder> = {}): WaiterOrder => ({
  ref: "r1", order_no: "WTR-000001", table_id: "t5", table_no: "T05", status: "NEW", kitchen_status: null, display_status: "PENDING",
  items: [{ id: "tikka", name: "Chicken Tikka", kind: "food", qty: 2, price: 200, tax_rate: 0, line_total: 400, note: null }],
  note: null, subtotal: 400, tax: 0, grand_total: 400, reject_reason: null, resubmitted_from: null, resubmitted_from_no: null,
  created_at: new Date().toISOString(), ...over,
});

beforeEach(() => {
  localStorage.clear();
  callable.fn.mockReset();
});

describe("the waiter tablet", () => {
  test("tables show their state and my orders on them, and no money", async () => {
    callable.fn.mockImplementation(makeCallable({ "waiter.listTables": { tables }, "waiter.listMyOrders": { orders: [] } }));
    renderScreen(<WaiterScreen />);
    const list = await screen.findByRole("list", { name: "Tables" });
    expect(within(list).getByText("T05")).toBeTruthy();
    expect(within(list).getByText("Order pending")).toBeTruthy();
    expect(within(list).getByText(/WTR-000009 · Pending/)).toBeTruthy();
    expect(list.textContent).not.toMatch(/₹/);
  });

  test("an order goes to billing as ids and quantities only, with a retry key, and lands in My orders", async () => {
    const sent: any[] = [];
    callable.fn.mockImplementation(makeCallable({
      "waiter.listTables": { tables },
      "waiter.listMyOrders": { orders: [] },
      "waiter.getMenu": menu,
      "waiter.createOrder": (body: any) => { sent.push(body); return order(); },
    }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    await user.click(await screen.findByRole("button", { name: /T05/ }));
    const tikka = await screen.findByRole("button", { name: /Add Chicken Tikka/ });
    await user.click(tikka);
    await user.click(tikka);
    expect(screen.getByRole("button", { name: /Add Veg Roll.*unavailable/ }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Total").nextElementSibling?.textContent).toMatch(/400/);
    await user.click(screen.getByRole("button", { name: "Send to billing" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ tableId: "t5", items: [{ id: "tikka", qty: 2 }], clientRef: expect.stringMatching(/^[A-Za-z0-9_-]{22,128}$/) });
    expect(JSON.stringify(sent[0])).not.toMatch(/price|total|tax/);
    expect(await screen.findByRole("heading", { name: "My orders" })).toBeTruthy();
  });

  test("W-AB-12: a reply lost to the wifi keeps the cart, says it is not confirmed, and Send again uses the same key", async () => {
    const keys: string[] = [];
    let fail = true;
    callable.fn.mockImplementation(makeCallable({
      "waiter.listTables": { tables },
      "waiter.listMyOrders": { orders: [] },
      "waiter.getMenu": menu,
      "waiter.createOrder": (body: any) => {
        keys.push(body.clientRef);
        if (fail) { fail = false; throw new ApiError(0, "offline", "Cannot reach the POS server."); }
        return order({ deduplicated: true });
      },
    }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    await user.click(await screen.findByRole("button", { name: /T05/ }));
    await user.click(await screen.findByRole("button", { name: /Add Chicken Tikka/ }));
    await user.click(screen.getByRole("button", { name: "Send to billing" }));
    expect(await screen.findByText(/Not confirmed/)).toBeTruthy();
    expect(within(screen.getByRole("complementary", { name: "Order" })).getByText("Chicken Tikka")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Send to billing" }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[1]).toBe(keys[0]);
  });

  test("W-RJ-03/12: a rejection shows the reason as plain text, with Edit & resubmit", async () => {
    const reason = "<img src=x onerror=alert(1)> Dal Fry finished";
    callable.fn.mockImplementation(makeCallable({
      "waiter.listTables": { tables },
      "waiter.listMyOrders": { orders: [order({ status: "REJECTED", display_status: "REJECTED", reject_reason: reason })] },
    }));
    const user = userEvent.setup();
    const { container } = renderScreen(<WaiterScreen />);
    await user.click(await screen.findByRole("tab", { name: /My orders/ }));
    expect(await screen.findByText(reason)).toBeTruthy();
    expect(container.querySelector("img[src='x']")).toBeNull();
    expect(screen.getByText("Rejected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit & resubmit" })).toBeTruthy();
  });

  test("Edit & resubmit opens the table with the rejected order's items and sends a resubmit", async () => {
    const sent: any[] = [];
    callable.fn.mockImplementation(makeCallable({
      "waiter.listTables": { tables },
      "waiter.listMyOrders": { orders: [order({ status: "REJECTED", display_status: "REJECTED", reject_reason: "No tikka" })] },
      "waiter.getMenu": menu,
      "waiter.resubmitOrder": (body: any) => { sent.push(body); return order({ ref: "r2", order_no: "WTR-000002" }); },
    }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    await user.click(await screen.findByRole("tab", { name: /My orders/ }));
    await user.click(await screen.findByRole("button", { name: "Edit & resubmit" }));
    expect(await screen.findByRole("heading", { name: /T05 · edit & resubmit/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Resubmit to billing" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ ref: "r1", items: [{ id: "tikka", qty: 2 }] });
    expect(sent[0].tableId).toBeUndefined();
  });

  test("status chips carry words, not colour alone", async () => {
    const all = (["PENDING", "ACCEPTED", "PREPARING", "READY", "COMPLETED", "CANCELLED"] as const).map((s, i) => order({ ref: `r${i}`, order_no: `WTR-00000${i}`, display_status: s }));
    callable.fn.mockImplementation(makeCallable({ "waiter.listTables": { tables }, "waiter.listMyOrders": { orders: all } }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    await user.click(await screen.findByRole("tab", { name: /My orders/ }));
    for (const label of ["Pending", "Accepted", "Preparing", "Ready", "Completed", "Cancelled"]) {
      expect(await screen.findByText(label)).toBeTruthy();
    }
  });
});
