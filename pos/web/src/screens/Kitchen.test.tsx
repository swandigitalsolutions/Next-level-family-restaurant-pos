/**
 * The kitchen screen's two absolute rules, asserted rather than assumed:
 * no money ever reaches it, and the whole card advances the ticket.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable } from "../test/render";
import type { KitchenTicket } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
const realtime = vi.hoisted(() => ({ cb: (_e: { type: string }) => {} }));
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
  return {
    ...actual,
    useSession: () => ({ user: null, role: "kitchen", connection: "connected", loading: false, signIn: vi.fn(), signOut: vi.fn(), refresh: vi.fn() }),
    useRealtime: (cb: (e: { type: string }) => void) => { realtime.cb = cb; },
  };
});

import { KitchenScreen } from "./Kitchen";

const ticket = (over: Partial<KitchenTicket> = {}): KitchenTicket => ({
  id: "kt_1",
  source: "qr",
  source_id: "abc",
  ref: "QR-000001",
  table_label: "7",
  customer_name: "Ravi",
  items: [
    { name: "Masala Dosa", kind: "food", qty: 2, note: "" },
    { name: "Filter Coffee", kind: "food", qty: 1, note: "less sugar" },
  ],
  status: "QUEUED",
  note: "",
  accepted_by: "reception1",
  created_at: new Date(Date.now() - 60_000).toISOString(),
  ready_at: null,
  done_at: null,
  ...over,
});

beforeEach(() => {
  callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [ticket()] } });
});

describe("kitchen display", () => {
  test("shows the dish, the quantity, the table and the age", async () => {
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("Masala Dosa")).toBeInTheDocument();
    expect(screen.getByText("TABLE 7")).toBeInTheDocument();
    expect(screen.getByText("QR-000001")).toBeInTheDocument();
    expect(screen.getByText("less sugar")).toBeInTheDocument();
  });

  test("NEVER shows money — no rupee sign, no price, anywhere on the screen", async () => {
    renderScreen(<KitchenScreen />);
    await screen.findByText("Masala Dosa");
    expect(document.body.textContent).not.toContain("₹");
    for (const word of [/price/i, /total/i, /subtotal/i, /discount/i, /paid/i, /balance/i]) {
      expect(document.body.textContent).not.toMatch(word);
    }
  });

  test("a website ticket is labelled as a pickup, not a table", async () => {
    callable.fn = makeCallable({
      "queries.listKitchenTickets": { tickets: [ticket({ source: "website", table_label: null, ref: "WEB-000012" })] },
    });
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("WEBSITE PICKUP")).toBeInTheDocument();
  });

  test("tapping the card advances the ticket to the next status", async () => {
    const spy = makeCallable({
      "queries.listKitchenTickets": { tickets: [ticket()] },
      "kitchen.setKitchenTicketStatus": { ok: true },
    });
    callable.fn = spy;

    renderScreen(<KitchenScreen />);
    const card = (await screen.findByText("Masala Dosa")).closest("button")!;
    await userEvent.click(card);

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("kitchen", "setKitchenTicketStatus", { id: "kt_1", status: "PREPARING" }),
    );
  });

  test("the action label tells the cook what the tap will do at each stage", async () => {
    callable.fn = makeCallable({
      "queries.listKitchenTickets": {
        tickets: [ticket({ id: "a", status: "QUEUED" }), ticket({ id: "b", status: "PREPARING" }), ticket({ id: "c", status: "READY" })],
      },
    });
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("Start cooking")).toBeInTheDocument();
    expect(screen.getByText("Mark ready")).toBeInTheDocument();
    expect(screen.getByText("Hand over")).toBeInTheDocument();
  });

  /* #39: the KOT number is what the kitchen and the printed KOT call a ticket; the ref stays. */
  test("each ticket shows its KOT number, and keeps its ref", async () => {
    callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [ticket({ kot_no: "K-0042", source: "counter", ref: "COUNTER", table_label: "4" })] } });
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("K-0042")).toBeInTheDocument();
    expect(screen.getByText("COUNTER")).toBeInTheDocument();
  });

  test("a cafe sale's ticket says CAFE, a direct sale's COUNTER", async () => {
    callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [ticket({ id: "a", source: "counter", ref: "CAFE-000004", table_label: null }), ticket({ id: "b", source: "counter", ref: "FOOD-000009", table_label: null })] } });
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("CAFE")).toBeInTheDocument();
    expect(screen.getByText("COUNTER")).toBeInTheDocument();
  });

  /* #27: queued, cooking and ready each have their own label and colour on the ticket. */
  test("each ticket says its stage, in that stage's colour", async () => {
    callable.fn = makeCallable({
      "queries.listKitchenTickets": {
        tickets: [ticket({ id: "a", status: "QUEUED" }), ticket({ id: "b", status: "PREPARING" }), ticket({ id: "c", status: "READY" })],
      },
    });
    renderScreen(<KitchenScreen />);
    for (const [label, cls] of [["Queued", "is-queued"], ["Cooking", "is-preparing"], ["Ready", "is-ready"]]) {
      const badge = await screen.findByText(label, { selector: ".kds-ticket-status" });
      expect(badge.closest(".kds-ticket-wrap")).toHaveClass(cls);
    }
  });

  // V17: the reprint button sits inside the ticket card, not below it.
  test("reprint is part of its ticket's card", async () => {
    callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [ticket({ kot_no: "K-0042" })] } });
    renderScreen(<KitchenScreen />);
    const reprint = await screen.findByRole("button", { name: "Reprint KOT K-0042" });
    expect(reprint.closest(".kds-ticket-wrap")).toHaveClass("is-queued");
  });

  test("a quiet kitchen gets a calm empty state, not an error", async () => {
    callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [] } });
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("No tickets")).toBeInTheDocument();
  });

  test("counts by status are shown so a cook can see the load at a glance", async () => {
    callable.fn = makeCallable({
      "queries.listKitchenTickets": {
        tickets: [ticket({ id: "a" }), ticket({ id: "b" }), ticket({ id: "c", status: "READY" })],
      },
    });
    renderScreen(<KitchenScreen />);
    await screen.findByText("queued");
    expect(screen.getByText("queued").parentElement?.textContent).toContain("2");
    expect(screen.getByText("ready").parentElement?.textContent).toContain("1");
  });
});

/* FEAT-W (W-UI-03): a waiter's ticket names the waiter; nothing else changes. */
describe("waiter tickets", () => {
  test("show who took the order, and its line notes, still without money", async () => {
    callable.fn = makeCallable({
      "queries.listKitchenTickets": {
        tickets: [ticket({ id: "kt_w", ordered_by: "waiter1", customer_name: "Ravi Kumar", items: [{ name: "Chicken Tikka", kind: "food", qty: 2, note: "less spicy" }] })],
      },
    });
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("Waiter: Ravi Kumar")).toBeInTheDocument(); // full name (N1)
    expect(screen.getByText("less spicy")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/₹|price|total/i);
  });

  test("a guest ticket has no waiter line", async () => {
    callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [ticket({ id: "kt_g" })] } });
    renderScreen(<KitchenScreen />);
    await screen.findByText(/TABLE/);
    expect(screen.queryByText(/^Waiter:/)).not.toBeInTheDocument();
  });
});

/* #30 (R1-23): a cancelled ticket does not just vanish: it stays up, marked, untappable, out of the counts. */
test("a cancelled ticket says STOP — cancelled, cannot be advanced, and is not counted", async () => {
  callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [ticket({ status: "CANCELLED", kot_no: "K-0005" })] } });
  renderScreen(<KitchenScreen />);
  const card = (await screen.findByText("K-0005")).closest("button")!;
  expect(card.textContent).toMatch(/Cancelled/);
  expect(card.textContent).toMatch(/Stop — do not cook/);
  expect(card).toBeDisabled();
  expect(card.closest(".kds-ticket-wrap")!.className).toMatch(/is-cancelled/);
  expect(document.querySelector(".kds-counts")!.textContent).toMatch(/^0 queued0 cooking0 ready$/);
});

/* #13: the kitchen prints a KOT for each new ticket when this device is set
   to, and any ticket can be reprinted. The KOT comes from kitchen.printKot:
   with the owner's KOT_SHOW_PRICES on it has rate, amount and total; the
   screen itself never shows money. Tickets already printed on this device
   are not printed again after a reload; one that arrived meanwhile is. */
describe("printed KOT", () => {
  const kot = (t: KitchenTicket, priced = true) => ({
    ...t, items: undefined,
    lines: t.items.map((i) => ({ name: i.name, qty: i.qty, note: i.note, ...(priced ? { rate: 120, amount: 120 * i.qty } : {}) })),
    ...(priced ? { total: t.items.reduce((a, i) => a + 120 * i.qty, 0) } : {}),
  });
  function setup(priced = true) {
    const board = { tickets: [ticket({ kot_no: "K-0001" })] };
    callable.fn = makeCallable({
      "queries.listKitchenTickets": () => ({ tickets: board.tickets }),
      "kitchen.printKot": (b: { id: string; reprint?: boolean }) => ({ ...kot(board.tickets.find((t) => t.id === b.id)!, priced), reprint: b.reprint === true }),
    });
    const printed: string[] = [];
    vi.spyOn(window, "print").mockImplementation(() => { printed.push(document.querySelector(".print-area .kot-slip")?.textContent ?? ""); });
    const arrive = (t: KitchenTicket) => { board.tickets = [...board.tickets, t]; realtime.cb({ type: "ticket.created" }); };
    return { board, printed, arrive };
  }
  const open = async () => { renderScreen(<KitchenScreen />); await screen.findByText("K-0001"); };

  test("M8 auto-print is on by default; switched off it stays off on this device", async () => {
    const k = setup();
    await open();
    await userEvent.click(screen.getByRole("button", { name: /auto-print kot: on/i }));
    expect(localStorage.getItem("kds.autoPrint")).toBe("0");
    k.arrive(ticket({ id: "kt_2", kot_no: "K-0002" }));
    await screen.findByText("K-0002");
    expect(k.printed).toEqual([]);
    cleanup();
    await open();
    expect(screen.getByRole("button", { name: /auto-print kot: off/i })).toBeInTheDocument();
  });

  test("when on, each new ticket prints once: KOT no, ref, table, waiter, notes, rate, amount and total", async () => {
    const k = setup();
    await open(); // on by default (M8)
    k.arrive(ticket({ id: "kt_2", kot_no: "K-0002", ref: "WTR-000002", table_label: "9", note: "no onion", ordered_by: "anil", customer_name: "Anil Kumar" }));
    await waitFor(() => expect(k.printed).toHaveLength(1));
    for (const want of [/K-0002/, /WTR-000002/, /TABLE 9/, /Waiter: Anil Kumar/, /2 × Masala Dosa/, /₹120\.00/, /₹240\.00/, /less sugar/, /no onion/, /Total.*₹360\.00/]) expect(k.printed[0]).toMatch(want);
    expect(screen.getByText("Waiter: Anil Kumar")).toBeInTheDocument(); // #64: the tile and the slip name the same person
    realtime.cb({ type: "ticket.updated" });
    await new Promise((r) => setTimeout(r, 50));
    expect(k.printed).toHaveLength(1); // K-0001 was on the board before; nothing twice
    expect(document.body.textContent).not.toMatch(/₹/); // the screen itself: no money
  });

  test("with prices off on the server, the KOT has no money", async () => {
    const k = setup(false);
    localStorage.setItem("kds.autoPrint", "1");
    await open();
    k.arrive(ticket({ id: "kt_2", kot_no: "K-0002" }));
    await waitFor(() => expect(k.printed).toHaveLength(1));
    expect(k.printed[0]).toMatch(/2 × Masala Dosa/);
    expect(k.printed[0]).not.toMatch(/₹|Total/);
    // #57: a guest's ticket names the source, never the guest as the waiter.
    expect(k.printed[0]).toMatch(/Guest QR/);
    expect(k.printed[0]).not.toMatch(/Waiter|Ravi|REPRINT/);
  });

  test("a reload prints nothing twice, but prints a ticket that came in meanwhile", async () => {
    const k = setup();
    await open();
    k.arrive(ticket({ id: "kt_2", kot_no: "K-0002" }));
    await waitFor(() => expect(k.printed).toHaveLength(1));
    cleanup();
    k.board.tickets = [...k.board.tickets, ticket({ id: "kt_3", kot_no: "K-0003" })]; // arrived while the screen was reloading
    await open();
    await waitFor(() => expect(k.printed).toHaveLength(2));
    expect(k.printed[1]).toMatch(/K-0003/);
  });

  /* #56: marked REPRINT, and asked for as a reprint so the server audits it. */
  test("Reprint KOT prints that ticket again, marked REPRINT", async () => {
    const k = setup();
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Reprint KOT K-0001" }));
    await waitFor(() => expect(k.printed).toHaveLength(1));
    expect(k.printed[0]).toMatch(/REPRINT.*K-0001/);
    expect(callable.fn).toHaveBeenCalledWith("kitchen", "printKot", { id: "kt_1", reprint: true });
  });

  test("a counter KOT says Counter", async () => {
    const k = setup();
    await open();
    k.board.tickets = [ticket({ source: "counter", ref: "COUNTER", customer_name: "" })];
    await userEvent.click(screen.getByRole("button", { name: "Reprint KOT K-0001" })); // the same ticket id, now served as a counter KOT
    await waitFor(() => expect(k.printed).toHaveLength(1));
    expect(k.printed[0]).toMatch(/Counter/);
  });

  // #74: no source tag is a counter ticket, never "Website".
  test("a KOT with no source says Counter, not Website", async () => {
    const k = setup();
    await open();
    k.board.tickets = [ticket({ source: undefined, ref: "COUNTER", customer_name: "" })];
    await userEvent.click(screen.getByRole("button", { name: "Reprint KOT K-0001" }));
    await waitFor(() => expect(k.printed).toHaveLength(1));
    expect(k.printed[0]).toMatch(/Counter/);
    expect(k.printed[0]).not.toMatch(/Website/);
  });
});

/* 25 Dec 2026: billing approved a waiter's edit. The ticket says so until a
   cook taps Seen, and a revised KOT prints once per edit. */
describe("an edited order", () => {
  const changes = { added: [{ itemId: "i9", name: "Dal Fry", qty: 1, note: "no garlic" }], removed: [{ itemId: "i2", name: "Veg Roll", qty: 1 }] };
  const edited = (at: string, over: Partial<KitchenTicket> = {}) => ticket({ kot_no: "K-0001", edited_at: at, edit_seen: false, edit_changes: changes, ...over });

  test("the ticket shows ORDER EDITED – PLEASE CHECK with + added and struck-through removed lines, until Seen", async () => {
    const spy = makeCallable({ "queries.listKitchenTickets": { tickets: [edited("2026-12-25T10:00:00.000Z")] }, "kitchen.markEditSeen": { id: "kt_1" } });
    callable.fn = spy;
    localStorage.setItem("kds.autoPrint", "0");
    renderScreen(<KitchenScreen />);
    expect(await screen.findByText("ORDER EDITED – PLEASE CHECK")).toBeInTheDocument();
    expect(screen.getByText("+ 1 Dal Fry — no garlic")).toBeInTheDocument();
    expect(screen.getByText("− 1 Veg Roll").closest("s")).not.toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Seen" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("kitchen", "markEditSeen", { id: "kt_1" }));
  });

  test("once seen, the banner is gone", async () => {
    callable.fn = makeCallable({ "queries.listKitchenTickets": { tickets: [edited("2026-12-25T10:00:00.000Z", { edit_seen: true })] } });
    localStorage.setItem("kds.autoPrint", "0");
    renderScreen(<KitchenScreen />);
    await screen.findByText("Masala Dosa");
    expect(screen.queryByText("ORDER EDITED – PLEASE CHECK")).toBeNull();
  });

  test("an edit auto-prints an EDITED KOT once; a later edit prints again", async () => {
    const board = { tickets: [ticket({ kot_no: "K-0001" })] };
    const spy = makeCallable({
      "queries.listKitchenTickets": () => ({ tickets: board.tickets }),
      "kitchen.printKot": (b: { id: string; edit?: boolean }) => b.edit
        ? { ...board.tickets[0], items: undefined, edited: true, reprint: false, lines: [{ name: "Dal Fry", qty: 1, note: "no garlic", sign: "+" }, { name: "Veg Roll", qty: 1, note: "", sign: "−" }] }
        : { ...board.tickets[0], items: undefined, reprint: false, lines: [] },
    });
    callable.fn = spy;
    const printed: string[] = [];
    vi.spyOn(window, "print").mockImplementation(() => { printed.push(document.querySelector(".print-area .kot-slip")?.textContent ?? ""); });
    renderScreen(<KitchenScreen />);
    await screen.findByText("K-0001");
    board.tickets = [edited("2026-12-25T10:00:00.000Z")];
    realtime.cb({ type: "ticket.edited" });
    await waitFor(() => expect(printed).toHaveLength(1));
    expect(spy).toHaveBeenCalledWith("kitchen", "printKot", { id: "kt_1", edit: true });
    expect(printed[0]).toMatch(/EDITED KOT/);
    expect(printed[0]).toMatch(/K-0001/);
    expect(printed[0]).toMatch(/\+ 1 × Dal Fry/);
    expect(printed[0]).toMatch(/− 1 × Veg Roll/);
    realtime.cb({ type: "ticket.updated" });
    await new Promise((r) => setTimeout(r, 50));
    expect(printed).toHaveLength(1);
    board.tickets = [edited("2026-12-25T10:05:00.000Z")];
    realtime.cb({ type: "ticket.edited" });
    await waitFor(() => expect(printed).toHaveLength(2));
  });
});
