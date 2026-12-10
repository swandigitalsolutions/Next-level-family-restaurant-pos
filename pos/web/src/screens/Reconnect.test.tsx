/**
 * The whole chain on the real screens: the connection drops, orders are placed,
 * the connection returns, and the board shows them with no refresh and no
 * further event.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { renderScreen } from "../test/render";
import { realtime } from "../lib/realtime";
import { alarmEngine } from "../alarm/soundEngine";

const db = vi.hoisted(() => ({ orders: [] as any[], tickets: [] as any[] }));
vi.mock("../lib/api", () => ({
  callable: async (module: string, action: string, body: { status?: string }) => {
    if (module === "queries" && action === "qrAdminOrders") {
      return { orders: body?.status ? db.orders.filter((o) => o.status === body.status) : db.orders };
    }
    if (module === "queries" && action === "listKitchenTickets") return { tickets: db.tickets };
    return {};
  },
  getToken: () => "t",
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  ApiError: class extends Error {},
}));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return {
    ...actual,
    useSession: () => ({ user: null, role: "kitchen", connection: "connected", loading: false, signIn: vi.fn(), signOut: vi.fn(), refresh: vi.fn() }),
  };
});

import { KitchenScreen } from "./Kitchen";
import { QrOrdersScreen } from "./QrOrders";

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
  }
  close() {}
  push(payload: object) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const joined = Date.now() - 60_000;
const qrOrder = (n: number) => ({
  id: `o${n}`,
  public_ref: `ref-${n}`,
  order_no: `QR-00000${n}`,
  table_label: "T5",
  customer_name: "",
  items: [{ item_name: `Dish ${n}`, qty: 1, line_total: 100 }],
  note: "",
  status: "NEW",
  kitchen_ticket_id: null,
  kitchen_status: null,
  pushed_to_bill: false,
  grand_total: 100,
  created_at: new Date(joined + 30_000 + n).toISOString(),
});
const kitchenTicket = (n: number) => ({
  id: `kt_${n}`,
  source: "qr",
  source_id: `ref-${n}`,
  ref: `QR-00000${n}`,
  table_label: "T5",
  customer_name: "",
  items: [{ name: `Dish ${n}`, kind: "food", qty: 1, note: "" }],
  status: "QUEUED",
  note: "",
  accepted_by: "reception",
  created_at: new Date(joined + 30_000 + n).toISOString(),
  ready_at: null,
  done_at: null,
});

function greet(channels: string[], serverTime: number) {
  FakeSocket.last!.onopen?.();
  FakeSocket.last!.push({ type: "connected", channels, serverTime: new Date(serverTime).toISOString() });
}
function reconnect(channels: string[]) {
  FakeSocket.last!.onclose?.({ code: 1006 });
  window.dispatchEvent(new Event("online"));
  greet(channels, Date.now());
}

let ring: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  db.orders = [];
  db.tickets = [];
  localStorage.setItem("kds.autoPrint", "0"); // printing is Kitchen.test's; this file is the board and the alarm
  vi.stubGlobal("WebSocket", FakeSocket as unknown as typeof WebSocket);
  ring = vi.spyOn(alarmEngine, "ring").mockImplementation(() => {});
  ring.mockClear();
  realtime.connect(`token-${Math.random()}`);
});

afterEach(() => {
  realtime.disconnect();
  vi.unstubAllGlobals();
});

describe("after a lost connection", () => {
  test("reception sees every order placed during the outage, with one alarm", async () => {
    renderScreen(<QrOrdersScreen />);
    greet(["live_orders"], joined);
    await screen.findByText(/No QR orders yet/);
    db.orders = [qrOrder(1), qrOrder(2), qrOrder(3)];
    reconnect(["live_orders"]);
    for (const n of [1, 2, 3]) expect(await screen.findByText(`Dish ${n}`)).toBeInTheDocument();
    await waitFor(() => expect(ring).toHaveBeenCalledTimes(1));
    expect(ring).toHaveBeenCalledWith("qr");
  });

  test("the kitchen sees tickets accepted during the outage, with one alarm", async () => {
    renderScreen(<KitchenScreen />);
    greet(["kitchen"], joined);
    await screen.findByText("No tickets");
    db.tickets = [kitchenTicket(1), kitchenTicket(2)];
    reconnect(["kitchen"]);
    expect(await screen.findByText("Dish 1")).toBeInTheDocument();
    expect(await screen.findByText("Dish 2")).toBeInTheDocument();
    await waitFor(() => expect(ring).toHaveBeenCalledTimes(1));
    expect(ring).toHaveBeenCalledWith("kitchen");
    await waitFor(() => expect(document.querySelector(".kds.is-flashing")).not.toBeNull());
  });

  test("reconnecting again shows the same orders once and stays quiet", async () => {
    renderScreen(<KitchenScreen />);
    greet(["kitchen"], joined);
    await screen.findByText("No tickets");
    db.tickets = [kitchenTicket(1)];
    reconnect(["kitchen"]);
    await screen.findByText("Dish 1");
    await waitFor(() => expect(ring).toHaveBeenCalledTimes(1));
    reconnect(["kitchen"]);
    reconnect(["kitchen"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getAllByText("Dish 1")).toHaveLength(1);
    expect(ring).toHaveBeenCalledTimes(1);
  });
});
