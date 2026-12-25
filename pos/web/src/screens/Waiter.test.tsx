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

  /* A dish with no photo gets a compact card: no empty picture box taking a row of the grid. */
  test("V16 an open table shows what is already on it, each KOT with its kitchen status", async () => {
    const onTable = {
      kots: [{ kot_no: "K-0003", status: "PREPARING", by: "anil", items: [{ name: "Chicken Tikka", qty: 2, note: "less spicy" }] },
             { kot_no: "K-0004", status: "QUEUED", by: "Counter", items: [{ name: "Veg Roll", qty: 1, note: null }] }],
      waiting: [{ order_no: "WTR-000007", by: "Guest QR", items: [{ name: "Lassi", qty: 2, note: null }] }],
    };
    const spy = makeCallable({ "waiter.listTables": { tables }, "waiter.listMyOrders": { orders: [] }, "waiter.getMenu": menu, "waiter.tableOrders": onTable });
    callable.fn.mockImplementation(spy);
    renderScreen(<WaiterScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /T05/ }));
    const already = await screen.findByText("Already on this table · 2 KOTs, 1 waiting");
    expect(spy).toHaveBeenCalledWith("waiter", "tableOrders", { tableId: "t5" });
    await userEvent.click(already);
    const box = already.closest("details")!;
    expect(within(box).getByText("K-0003 · anil")).toBeInTheDocument();
    expect(within(box).getByText("Preparing")).toBeInTheDocument();
    expect(within(box).getByText("In queue")).toBeInTheDocument();
    expect(within(box).getByText("2 × Chicken Tikka — less spicy")).toBeInTheDocument();
    expect(within(box).getByText("WTR-000007 · Guest QR")).toBeInTheDocument();
    expect(within(box).getByText("Waiting for billing")).toBeInTheDocument();
  });

  test("a dish without a photo has no empty picture box", async () => {
    callable.fn.mockImplementation(makeCallable({ "waiter.listTables": { tables }, "waiter.listMyOrders": { orders: [] }, "waiter.getMenu": menu }));
    renderScreen(<WaiterScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /T05/ }));
    const tikka = await screen.findByRole("button", { name: /Add Chicken Tikka/ });
    expect(tikka.querySelector("img, .wtr-item-ph")).toBeNull();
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
    expect(screen.getByText("GST").nextElementSibling?.textContent).toBe("at billing"); // food: GST is set at the till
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
    for (const label of ["Pending", "Accepted", "Preparing", "Ready", "Served", "Cancelled"]) {
      expect(await screen.findByText(label)).toBeTruthy();
    }
  });

  /* R1-20: a live order shows how long it has been waiting, counting; a finished one its clock time. */
  test("a live order shows a running timer; a served one shows the time it was placed", async () => {
    const placed = new Date(Date.now() - 125_000).toISOString();
    callable.fn.mockImplementation(makeCallable({ "waiter.listTables": { tables }, "waiter.listMyOrders": { orders: [
      order({ ref: "a", order_no: "WTR-000011", display_status: "PREPARING", created_at: placed }),
      order({ ref: "b", order_no: "WTR-000012", display_status: "COMPLETED", created_at: placed }),
    ] } }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    await user.click(await screen.findByRole("tab", { name: /My orders/ }));
    const live = (await screen.findByText("WTR-000011")).closest("li")!;
    expect(live.textContent).toMatch(/Table T05 · 2m \d+s/);
    const done = screen.getByText("WTR-000012").closest("li")!;
    expect(done.textContent).toMatch(/Table T05 · \d{1,2}:\d{2}/);
  });

  test("a rejected order never sticks to the table tile: the table is free and tapping it starts a new order", async () => {
    const rejected = order({ status: "REJECTED", display_status: "REJECTED", reject_reason: "No tikka" });
    const sent: any[] = [];
    callable.fn.mockImplementation(makeCallable({
      // Even if an older server still lists it on the tile.
      "waiter.listTables": { tables: [{ ...tables[0], my_orders: [{ ref: "r1", order_no: "WTR-000001", display_status: "REJECTED" }] }] },
      "waiter.listMyOrders": { orders: [rejected] },
      "waiter.getMenu": menu,
      "waiter.createOrder": (body: any) => { sent.push(body); return order({ ref: "r3", order_no: "WTR-000003" }); },
    }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    const list = await screen.findByRole("list", { name: "Tables" });
    expect(within(list).getByText("Free")).toBeTruthy();
    expect(list.textContent).not.toMatch(/Rejected/);
    // Edit & resubmit, then back out without sending...
    await user.click(screen.getByRole("tab", { name: /My orders/ }));
    await user.click(await screen.findByRole("button", { name: "Edit & resubmit" }));
    await user.click(await screen.findByRole("button", { name: "Back to tables" }));
    // ...and tapping the table is a plain new order, not stuck in resubmit.
    await user.click(screen.getByRole("tab", { name: /Tables/ }));
    await user.click(await screen.findByRole("button", { name: /T05/ }));
    expect(await screen.findByRole("heading", { name: "Table T05" })).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: /Add Chicken Tikka/ }));
    await user.click(screen.getByRole("button", { name: "Send to billing" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ tableId: "t5", items: [{ id: "tikka", qty: 1 }] });
  });

  test("a rejected order already resubmitted no longer counts as needing attention", async () => {
    callable.fn.mockImplementation(makeCallable({
      "waiter.listTables": { tables },
      "waiter.listMyOrders": { orders: [
        order({ ref: "r2", order_no: "WTR-000002", status: "ACCEPTED", display_status: "COMPLETED", resubmitted_from: "r1" }),
        order({ status: "REJECTED", display_status: "REJECTED", reject_reason: "No tikka" }),
      ] },
    }));
    const user = userEvent.setup();
    renderScreen(<WaiterScreen />);
    const tab = await screen.findByRole("tab", { name: /My orders/ });
    await user.click(tab);
    await screen.findByText("WTR-000002");
    expect(tab.textContent).toBe("My orders0");
  });
});

/* 25 Dec 2026: a waiter edits or deletes their own order. Pending: edited in
   place. Accepted until served: the edit or delete goes to billing as a request. */
describe("editing and deleting my orders", () => {
  const accepted = order({ ref: "r2", order_no: "WTR-000002", status: "ACCEPTED", kitchen_status: "QUEUED", display_status: "ACCEPTED" });
  const waiting = order({ ref: "r3", order_no: "WTR-000003", status: "ACCEPTED", kitchen_status: "PREPARING", display_status: "PREPARING", pending_request: { id: "ocr_1", kind: "delete", requested_at: new Date().toISOString() } });
  const turnedDown = order({ ref: "r4", order_no: "WTR-000004", status: "ACCEPTED", kitchen_status: "READY", display_status: "READY", last_decision: { kind: "edit", status: "REJECTED", note: "Already cooking", at: new Date().toISOString() } });
  const served = order({ ref: "r5", order_no: "WTR-000005", status: "ACCEPTED", kitchen_status: "DONE", display_status: "COMPLETED" });
  const all = [order(), accepted, waiting, turnedDown, served];
  const card = (no: string) => screen.getByText(no).closest(".wtr-ord") as HTMLElement;
  async function toMyOrders(map: Record<string, unknown> = {}) {
    const spy = makeCallable({ "waiter.listTables": { tables }, "waiter.listMyOrders": { orders: all }, "waiter.getMenu": menu, "waiter.tableOrders": { kots: [], waiting: [] }, ...map });
    callable.fn.mockImplementation(spy);
    renderScreen(<WaiterScreen />);
    await userEvent.click(await screen.findByRole("tab", { name: /My orders/ }));
    await screen.findByText("WTR-000002");
    return spy;
  }

  test("each card offers what its status allows", async () => {
    await toMyOrders();
    const names = (no: string) => within(card(no)).queryAllByRole("button").map((b) => b.textContent);
    expect(names("WTR-000001")).toEqual(["Edit order", "Cancel order"]);
    expect(names("WTR-000002")).toEqual(["Edit order", "Delete order"]);
    expect(names("WTR-000003")).toEqual(["Withdraw request"]);
    expect(within(card("WTR-000003")).getByText("Delete requested – waiting for billing")).toBeInTheDocument();
    expect(names("WTR-000005")).toEqual([]);
  });

  test("a rejected request shows billing's reason on the card", async () => {
    await toMyOrders();
    expect(within(card("WTR-000004")).getByText("Billing rejected your edit: Already cooking")).toBeInTheDocument();
    expect(within(card("WTR-000004")).getByRole("button", { name: "Edit order" })).toBeInTheDocument();
  });

  test("editing an accepted order sends the edited lines to billing as a request", async () => {
    const sent: any[] = [];
    await toMyOrders({ "waiter.editOrder": (b: any) => { sent.push(b); return { mode: "requested", order: { ...accepted, pending_request: { id: "ocr_9", kind: "edit", requested_at: "" } } }; } });
    await userEvent.click(within(card("WTR-000002")).getByRole("button", { name: "Edit order" }));
    expect(await screen.findByRole("heading", { name: "Table T05 · edit order" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Note for the order")).toBeNull(); // an accepted order's changes are its dishes
    await userEvent.click(within(screen.getByRole("group", { name: "Quantity of Chicken Tikka" })).getByRole("button", { name: "One more" }));
    await userEvent.click(screen.getByRole("button", { name: "Send edit to billing" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ ref: "r2", items: [{ id: "tikka", qty: 3 }], clientRef: expect.stringMatching(/^[A-Za-z0-9_-]{22,128}$/) });
    expect(await screen.findByText("Edit sent to billing")).toBeInTheDocument();
  });

  test("editing a pending order saves it straight away", async () => {
    const sent: any[] = [];
    await toMyOrders({ "waiter.editOrder": (b: any) => { sent.push(b); return { mode: "edited", order: order({ edited: true }) }; } });
    await userEvent.click(within(card("WTR-000001")).getByRole("button", { name: "Edit order" }));
    await userEvent.click(within(await screen.findByRole("group", { name: "Quantity of Chicken Tikka" })).getByRole("button", { name: "One less" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ ref: "r1", items: [{ id: "tikka", qty: 1 }] });
    expect(await screen.findByText("WTR-000001 updated")).toBeInTheDocument();
  });

  test("Delete asks for a reason before sending the request", async () => {
    const sent: any[] = [];
    await toMyOrders({ "waiter.requestDelete": (b: any) => { sent.push(b); return { mode: "requested", order: accepted }; } });
    await userEvent.click(within(card("WTR-000002")).getByRole("button", { name: "Delete order" }));
    const dialog = await screen.findByRole("dialog", { name: /Delete WTR-000002/ });
    const go = within(dialog).getByRole("button", { name: "Send delete request" });
    expect(go).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Reason/), "Guest left");
    await userEvent.click(go);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ ref: "r2", reason: "Guest left", clientRef: expect.stringMatching(/^[A-Za-z0-9_-]{22,128}$/) });
    expect(await screen.findByText("Delete request sent to billing")).toBeInTheDocument();
  });

  test("Withdraw takes the waiting request back", async () => {
    const spy = await toMyOrders({ "waiter.withdrawRequest": { ok: true } });
    await userEvent.click(within(card("WTR-000003")).getByRole("button", { name: "Withdraw request" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("waiter", "withdrawRequest", { ref: "r3" }));
    expect(await screen.findByText("Request withdrawn")).toBeInTheDocument();
  });
});
