/**
 * Reception's board. The behaviour that matters: Accept is the obvious action
 * on a new order, it calls the kitchen handler, and a double-tap cannot read
 * as two orders.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable } from "../test/render";
import type { QrOrder } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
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
  return { ...actual, useRealtime: () => {} };
});

import { QrOrdersScreen } from "./QrOrders";

const order = (over: Partial<QrOrder> = {}): QrOrder => ({
  id: "ref1",
  order_no: "QR-000001",
  public_ref: "ref1",
  table_id: "t1",
  table_label: "6",
  customer_name: "Ravi",
  note: null,
  status: "NEW",
  kitchen_ticket_id: null,
  kitchen_status: null,
  subtotal: 240,
  tax: 0,
  grand_total: 240,
  pushed_to_bill: 0,
  table_session_id: null,
  created_at: new Date(Date.now() - 30_000).toISOString(),
  items: [
    { item_kind: "food", item_id: "i1", item_name: "Masala Dosa", brand: "", bottle_size: "", price: 120, qty: 2, tax_rate: 0, line_total: 240 },
  ],
  ...over,
});

beforeEach(() => {
  callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order()] } });
});

describe("QR orders board", () => {
  test("shows the order number, the table, the items and the total", async () => {
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByText("QR-000001")).toBeInTheDocument();
    expect(screen.getByText("Table 6")).toBeInTheDocument();
    expect(screen.getByText("Masala Dosa")).toBeInTheDocument();
    expect(screen.getAllByText("₹240.00").length).toBeGreaterThan(0);
    expect(screen.getByText("+ GST at billing")).toBeInTheDocument();
  });

  test("Accept to Kitchen is the primary action on a new order", async () => {
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByRole("button", { name: /accept to kitchen/i })).toBeEnabled();
  });

  test("accepting calls the kitchen handler with the order's ref", async () => {
    const spy = makeCallable({
      "queries.qrAdminOrders": { orders: [order()] },
      "kitchen.acceptOrderToKitchen": { id: "kt_1", status: "QUEUED" },
    });
    callable.fn = spy;

    renderScreen(<QrOrdersScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /accept to kitchen/i }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("kitchen", "acceptOrderToKitchen", { source: "qr", id: "ref1" }),
    );
  });

  test("after accepting, the button immediately reads Accepted and cannot be pressed again", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminOrders": { orders: [order()] },
      "kitchen.acceptOrderToKitchen": { id: "kt_1", status: "QUEUED" },
    });

    renderScreen(<QrOrdersScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /accept to kitchen/i }));

    // A nervous double-tap must not look like it placed a second order.
    // V18: a status badge, not a disabled button.
    expect(await screen.findByText(/^✓ Accepted/, { selector: ".board-status" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /accept/i })).toBeNull();
  });

  test("an already-accepted order shows its kitchen progress instead of an Accept button", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminOrders": { orders: [order({ status: "ACCEPTED", kitchen_ticket_id: "kt_9", kitchen_status: "PREPARING" })] },
    });
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByText("✓ Accepted — preparing", { selector: ".board-status" })).toBeInTheDocument();
  });

  test("an order already pushed onto a table bill says so", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order({ pushed_to_bill: 1 })] } });
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByText(/already on the table bill/i)).toBeInTheDocument();
  });

  test("an empty board explains what will land there rather than looking broken", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [] } });
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByText(/no qr orders yet today/i)).toBeInTheDocument();
  });

  test("filtering by status narrows the board", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminOrders": { orders: [order({ public_ref: "a", order_no: "QR-1" }), order({ public_ref: "b", order_no: "QR-2", status: "SERVED" })] },
    });
    renderScreen(<QrOrdersScreen />);
    await screen.findByText("QR-1");
    await userEvent.click(screen.getByRole("tab", { name: /^served/i }));
    expect(screen.queryByText("QR-1")).toBeNull();
    expect(screen.getByText("QR-2")).toBeInTheDocument();
  });
  /* 21 Nov 2026 audit F-3: the kitchen moves its ticket and leaves the order's
     own status at ACCEPTED, so these tabs stayed empty all service. */
  test("an order the kitchen is cooking is filed under Cooking, not Accepted", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminOrders": {
        orders: [order({ status: "ACCEPTED", effective_status: "PREPARING", kitchen_ticket_id: "kt", kitchen_status: "PREPARING" })],
      },
    });
    renderScreen(<QrOrdersScreen />);
    await screen.findByText("QR-000001");
    await userEvent.click(screen.getByRole("tab", { name: /^cooking/i }));
    expect(screen.getByText("QR-000001")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /^accepted/i }));
    expect(screen.queryByText("QR-000001")).toBeNull();
  });

  /* F-2: the server refuses this cancel; the button should not be offered. */
  test("no Cancel once the kitchen has handed the order over", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminOrders": {
        orders: [order({ status: "ACCEPTED", effective_status: "SERVED", kitchen_ticket_id: "kt", kitchen_status: "DONE" })],
      },
    });
    renderScreen(<QrOrdersScreen />);
    // Served: off the working view, under its own filter.
    await userEvent.click(await screen.findByRole("tab", { name: /^Served/ }));
    await screen.findByText("QR-000001");
    expect(screen.queryByRole("button", { name: /^cancel$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /add to table bill/i })).toBeEnabled();
  });

  test("an accepted order still in the queue can still be cancelled", async () => {
    callable.fn = makeCallable({
      "queries.qrAdminOrders": {
        orders: [order({ status: "ACCEPTED", effective_status: "ACCEPTED", kitchen_ticket_id: "kt", kitchen_status: "QUEUED" })],
      },
    });
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByRole("button", { name: /^cancel$/i })).toBeEnabled();
  });
});

/* FEAT-W: waiter orders on the billing board (WAITER_ACCEPTANCE_TESTS.md W-UI-01/02, W-RJ-01). */
describe("waiter orders on the board", () => {
  const waiterOrder = (over: Partial<QrOrder> = {}) =>
    order({
      public_ref: "w1", id: "w1", order_no: "WTR-000001", origin: "waiter", waiter_username: "waiter1", customer_name: "Waiter One",
      items: [{ item_kind: "food", item_id: "i1", item_name: "Chicken Tikka", brand: "", bottle_size: "", price: 200, qty: 2, tax_rate: 0, line_total: 400, note: "less spicy" }],
      ...over,
    });

  test("a waiter order names the waiter and shows the line note; the Waiter orders view lists only those", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order(), waiterOrder()] } });
    renderScreen(<QrOrdersScreen />);
    // The full name the waiter is known by, not the login (N1).
    expect(await screen.findByText("Waiter: Waiter One")).toBeInTheDocument();
    expect(screen.getByText(/less spicy/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Waiter orders/ }));
    expect(screen.queryByText("QR-000001")).not.toBeInTheDocument();
    expect(screen.getByText("WTR-000001")).toBeInTheDocument();
  });

  test("a waiter order is never put on the bill by hand", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [waiterOrder()] } });
    renderScreen(<QrOrdersScreen />);
    await screen.findByText("WTR-000001");
    expect(screen.queryByRole("button", { name: /add to table bill/i })).not.toBeInTheDocument();
  });

  test("Reject needs a reason before it can be confirmed, and sends it", async () => {
    const spy = makeCallable({
      "queries.qrAdminOrders": { orders: [waiterOrder()] },
      "qrOrdersAdmin.rejectQrOrder": { ref: "w1", status: "REJECTED" },
    });
    callable.fn = spy;
    renderScreen(<QrOrdersScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog", { name: /Reject WTR-000001/ });
    const confirm = within(dialog).getByRole("button", { name: "Reject order" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Reason/), "   ");
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Reason/), "Dal Fry finished");
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(spy).toHaveBeenCalledWith("qrOrdersAdmin", "rejectQrOrder", { ref: "w1", reason: "Dal Fry finished" }));
  });

  test("cancelling an accepted waiter order asks for a reason; Escape closes the sheet without cancelling", async () => {
    const spy = makeCallable({ "queries.qrAdminOrders": { orders: [waiterOrder({ status: "ACCEPTED", kitchen_ticket_id: "kt", kitchen_status: "PREPARING", pushed_to_bill: 1 })] } });
    callable.fn = spy;
    renderScreen(<QrOrdersScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("dialog", { name: /Cancel WTR-000001/ })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(spy).not.toHaveBeenCalledWith("qrOrdersAdmin", "setQrOrderStatus", expect.anything());
  });
});

/* FW-01: a cancelled or rejected order leaves the working board (as in a real
   POS); it stays findable under Closed. Guest and waiter orders alike. */
describe("closed orders", () => {
  const closedBoard = () => makeCallable({
    "queries.qrAdminOrders": {
      orders: [
        order({ public_ref: "live", id: "live", order_no: "QR-000010" }),
        order({ public_ref: "gc", id: "gc", order_no: "QR-000011", status: "CANCELLED" }),
        order({ public_ref: "wr", id: "wr", order_no: "WTR-000012", status: "REJECTED", origin: "waiter", waiter_username: "w1", reject_reason: "No stock" }),
        order({ public_ref: "wc", id: "wc", order_no: "WTR-000013", status: "CANCELLED", origin: "waiter", waiter_username: "w1" }),
      ],
    },
  });

  test("are not on the All, Waiter or Guest views", async () => {
    callable.fn = closedBoard();
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByText("QR-000010")).toBeInTheDocument();
    for (const no of ["QR-000011", "WTR-000012", "WTR-000013"]) expect(screen.queryByText(no)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Waiter orders/ }));
    expect(screen.queryByText("WTR-000012")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Guest QR/ }));
    expect(screen.queryByText("QR-000011")).not.toBeInTheDocument();
  });

  test("are listed under Closed, with the reject reason", async () => {
    callable.fn = closedBoard();
    renderScreen(<QrOrdersScreen />);
    await screen.findByText("QR-000010");
    await userEvent.click(screen.getByRole("tab", { name: /Closed/ }));
    for (const no of ["QR-000011", "WTR-000012", "WTR-000013"]) expect(screen.getByText(no)).toBeInTheDocument();
    expect(screen.queryByText("QR-000010")).not.toBeInTheDocument();
    expect(screen.getByText(/No stock/)).toBeInTheDocument();
  });
});

/* A served order is done: no running timer, it says when it was served, and it
   leaves the working view for its own Served filter. */
describe("served orders", () => {
  const served = order({ public_ref: "s1", id: "s1", order_no: "QR-000009", status: "SERVED", effective_status: "SERVED",
    created_at: new Date(Date.now() - 6 * 3600_000).toISOString(), updated_at: "2026-12-05T09:42:00.000Z" });

  test("are off the All view and have no elapsed timer under Served", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order(), served] } });
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByText("QR-000001")).toBeInTheDocument();
    expect(screen.queryByText("QR-000009")).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: /^Served/ }));
    const card = (await screen.findByText("QR-000009")).closest(".board-card") as HTMLElement;
    expect(card.textContent).not.toMatch(/\dh \d+m/);
    expect(card.textContent).toMatch(/Served \d{1,2}:\d{2}\s?(am|pm)/i);
  });
});

describe("a guest order goes on the table bill at accept", () => {
  test("a new one offers Accept, not Add to table bill; one accepted before the update still offers it", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order()] } });
    const { unmount } = renderScreen(<QrOrdersScreen />);
    expect(await screen.findByRole("button", { name: /accept to kitchen/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to table bill" })).toBeNull();
    unmount();
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order({ status: "ACCEPTED", kitchen_ticket_id: "kt" })] } });
    renderScreen(<QrOrdersScreen />);
    expect(await screen.findByRole("button", { name: "Add to table bill" })).toBeInTheDocument();
  });

  test("cancelling it once on the bill asks for the reason the server needs", async () => {
    const spy = makeCallable({ "queries.qrAdminOrders": { orders: [order({ status: "ACCEPTED", kitchen_ticket_id: "kt", pushed_to_bill: 1 })] } });
    callable.fn = spy;
    renderScreen(<QrOrdersScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    const dialog = await screen.findByRole("dialog", { name: /Cancel QR-000001/ });
    await userEvent.type(within(dialog).getByLabelText(/reason/i), "guest left");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel order" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("qrOrdersAdmin", "setQrOrderStatus", { ref: "ref1", status: "CANCELLED", reason: "guest left" }));
  });
});

/* 25 Dec 2026: a waiter asks to edit or delete an accepted order; billing decides. */
describe("waiters' edit and delete requests", () => {
  const editReq = {
    id: "ocr_1", kind: "edit" as const, order_ref: "w1", order_no: "WTR-000012", table_no: "7", waiter: "ravi", reason: null,
    requested_at: new Date().toISOString(),
    added: [{ name: "Paneer Tikka", qty: 1, note: "no onion" }], removed: [{ name: "Butter Naan", qty: 2 }], new_total: 540,
  };
  const deleteReq = { ...editReq, id: "ocr_2", kind: "delete" as const, order_no: "WTR-000013", reason: "Guest left", added: [], removed: [], new_total: null };
  const board = (over: Record<string, unknown> = {}) => makeCallable({ "queries.qrAdminOrders": { orders: [order()], change_requests: [editReq, deleteReq] }, ...over });

  test("each request is a card at the top: what it adds and removes and the new total, or the delete reason", async () => {
    callable.fn = board();
    renderScreen(<QrOrdersScreen />);
    const card = (await screen.findByText("WTR-000012 · Table 7 · EDIT REQUEST by ravi")).closest(".board-req") as HTMLElement;
    expect(within(card).getByText("+ 1 Paneer Tikka — no onion")).toBeInTheDocument();
    const removed = within(card).getByText("− 2 Butter Naan");
    expect(removed.closest("s")).not.toBeNull();
    expect(within(card).getByText("New total ₹540.00")).toBeInTheDocument();
    const del = screen.getByText("WTR-000013 · Table 7 · DELETE REQUEST by ravi").closest(".board-req") as HTMLElement;
    expect(within(del).getByText("Reason: Guest left")).toBeInTheDocument();
    // Above the orders.
    expect(card.compareDocumentPosition(screen.getByText("QR-000001")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("Approve calls approveChangeRequest", async () => {
    const spy = board({ "qrOrdersAdmin.approveChangeRequest": { id: "ocr_1", status: "APPROVED", order_ref: "w1", kind: "edit" } });
    callable.fn = spy;
    renderScreen(<QrOrdersScreen />);
    const card = (await screen.findByText("WTR-000012 · Table 7 · EDIT REQUEST by ravi")).closest(".board-req") as HTMLElement;
    await userEvent.click(within(card).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("qrOrdersAdmin", "approveChangeRequest", { id: "ocr_1" }));
    expect(await screen.findByText("WTR-000012: edit approved. The kitchen has been told.")).toBeInTheDocument();
  });

  test("Reject needs a reason, then calls rejectChangeRequest with it", async () => {
    const spy = board({ "qrOrdersAdmin.rejectChangeRequest": { id: "ocr_2", status: "REJECTED" } });
    callable.fn = spy;
    renderScreen(<QrOrdersScreen />);
    const card = (await screen.findByText("WTR-000013 · Table 7 · DELETE REQUEST by ravi")).closest(".board-req") as HTMLElement;
    await userEvent.click(within(card).getByRole("button", { name: "Reject" }));
    const dialog = await screen.findByRole("dialog", { name: /Reject the delete request for WTR-000013/ });
    const go = within(dialog).getByRole("button", { name: "Reject request" });
    expect(go).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Reason/), "Food is ready");
    await userEvent.click(go);
    await waitFor(() => expect(spy).toHaveBeenCalledWith("qrOrdersAdmin", "rejectChangeRequest", { id: "ocr_2", reason: "Food is ready" }));
  });

  test("an order edited while pending shows an Edited pill", async () => {
    callable.fn = makeCallable({ "queries.qrAdminOrders": { orders: [order({ edited_at: new Date().toISOString() } as Partial<QrOrder>)] } });
    renderScreen(<QrOrdersScreen />);
    const ref = await screen.findByText("QR-000001");
    expect(within(ref.closest(".board-card") as HTMLElement).getByText("Edited")).toBeInTheDocument();
  });
});
