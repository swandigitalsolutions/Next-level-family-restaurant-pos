/** #80: the owner dashboard (owner: every range; admin/manager: today) and billing's till summary. */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable, sessionUser } from "../test/render";
import type { Role } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
const who = vi.hoisted(() => ({ role: "owner" as string, bar: undefined as boolean | undefined }));
vi.mock("../lib/api", () => ({ callable: (...a: unknown[]) => callable.fn(...a), getToken: () => "t" }));
vi.mock("../lib/session", async () => ({
  ...(await vi.importActual<typeof import("../lib/session")>("../lib/session")),
  useSession: () => ({ user: { ...sessionUser(who.role as Role), has_bar: who.bar }, role: who.role }),
  useRealtime: () => {},
}));

import { DashboardScreen } from "./Dashboard";

const k = (net: number, bills: number) => ({ net, bills, avg: bills ? net / bills : 0, discount: 50, voids: 1, voided: 70 });
const trend = Array.from({ length: 30 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 11 + i)).toISOString().slice(0, 10), net: i === 23 ? 9000 : 100 }));
const dash = {
  range: "today", from: "2026-12-10", to: "2026-12-10",
  kpis: { now: k(123456, 40), prev: k(98765, 32), week_ago: k(123456, 41) },
  by_hour: [{ hour: 13, net: 50000 }, { hour: 20, net: 73456 }],
  by_type: [{ key: "FOOD", bills: 30, net: 100000 }, { key: "ALCOHOL", bills: 4, net: 20000 }, { key: "CAFE", bills: 6, net: 3456 }],
  by_payment: [{ key: "UPI", bills: 25, net: 80000 }, { key: "Cash", bills: 15, net: 43456 }],
  tables: [{ table_no: null, source: "counter", bills: 3, net: 1500 }, { table_no: null, source: "cafe", bills: 2, net: 300 }, { table_no: "4", source: null, bills: 6, net: 9000 }],
  trend,
  top_items: [{ name: "Chicken Biryani", qty: 24, amount: 7200 }],
  slow_items: [{ name: "Lassi", qty: 0 }],
};
const { trend: _t, top_items: _i, slow_items: _s, ...todayOnly } = dash;

beforeEach(() => { who.role = "owner"; who.bar = undefined; });

describe("owner dashboard", () => {
  test("KPIs in ₹ with Indian grouping, compared with yesterday and the same weekday last week", async () => {
    callable.fn = makeCallable({ "reports.ownerDashboard": dash });
    renderScreen(<DashboardScreen />);
    const net = (await screen.findByText("Net sales")).closest("div") as HTMLElement;
    expect(within(net).getByText("₹1,23,456")).toBeInTheDocument();
    expect(within(net).getByText(/\+25% vs yesterday/)).toBeInTheDocument(); // 123456 / 98765
    expect(within(net).getByText(/0% vs last Thu/)).toBeInTheDocument(); // 10 Dec 2026 is a Thursday
    expect(screen.getByText("Cancelled bills")).toBeInTheDocument();
  });

  test("#76 the owner's account is its own tile, outside net sales", async () => {
    callable.fn = makeCallable({ "reports.ownerDashboard": { ...dash, owner_account: { bills: 2, value: 960 } } });
    renderScreen(<DashboardScreen />);
    const tile = (await screen.findByText("Owner's account")).closest("div") as HTMLElement;
    expect(within(tile).getByText("₹960")).toBeInTheDocument();
    expect(within(tile).getByText(/2 bills · not charged/)).toBeInTheDocument();
  });

  test("the owner picks a range; the server is asked for exactly that range", async () => {
    callable.fn = makeCallable({ "reports.ownerDashboard": (b: { range: string }) => ({ ...dash, range: b.range, from: "2026-12-04", kpis: { ...dash.kpis, week_ago: null } }) });
    renderScreen(<DashboardScreen />);
    await screen.findByText("₹1,23,456");
    await userEvent.click(screen.getByRole("tab", { name: "7 days" }));
    expect(callable.fn).toHaveBeenLastCalledWith("reports", "ownerDashboard", { range: "7d" });
    expect((await screen.findAllByText(/vs previous 7 days/)).length).toBe(5);
  });

  test("the 30-day trend: dates read '4 Dec', best day named, a table for screen readers", async () => {
    callable.fn = makeCallable({ "reports.ownerDashboard": dash });
    renderScreen(<DashboardScreen />);
    const card = (await screen.findByRole("heading", { name: "Last 30 days" })).closest("section") as HTMLElement;
    expect(within(card).getByText(/Best day: 4 Dec, ₹9,000/)).toBeInTheDocument();
    expect(within(card).getByRole("img", { name: /11 Nov to 10 Dec/ })).toBeInTheDocument();
    expect(within(card).getAllByRole("row")).toHaveLength(31); // header + 30 days
    expect(within(card).queryByText(/\d{2}-\d{2}/)).not.toBeInTheDocument();
  });

  test("every bar carries its value", async () => {
    callable.fn = makeCallable({ "reports.ownerDashboard": dash });
    renderScreen(<DashboardScreen />);
    const hours = (await screen.findByRole("heading", { name: "Sales by hour" })).closest("section") as HTMLElement;
    expect(within(hours).getByText("₹50,000")).toBeInTheDocument();
    expect(within(hours).getByText("₹73,456")).toBeInTheDocument();
    expect(within(hours).getByText("Peak")).toBeInTheDocument();
    const pay = screen.getByRole("heading", { name: "How they paid" }).closest("section") as HTMLElement;
    expect(within(pay).getByText("₹80,000")).toBeInTheDocument();
    expect(screen.getByText("Chicken Biryani")).toBeInTheDocument();
      });

  test("Bar is in the split only when the restaurant has a bar", async () => {
    callable.fn = makeCallable({ "reports.ownerDashboard": dash });
    const split = async () => (await screen.findByRole("heading", { name: "Food, Bar and Cafe" })).closest("section") as HTMLElement;
    const { unmount } = renderScreen(<DashboardScreen />);
    expect(within(await split()).getByText("Bar")).toBeInTheDocument();
    unmount();
    who.bar = false;
    renderScreen(<DashboardScreen />);
    const s = (await screen.findByRole("heading", { name: "Food and Cafe" })).closest("section") as HTMLElement;
    expect(within(s).queryByText("Bar")).not.toBeInTheDocument();
  });

  test("B4 at ₹0 the split is empty grey tracks, and every chart says so", async () => {
    const zero = { ...dash, kpis: { now: k(0, 0), prev: k(0, 0), week_ago: k(0, 0) }, by_hour: [], by_type: [], by_payment: [], tables: [], top_items: [],
      trend: trend.map((d) => ({ ...d, net: 0 })) };
    callable.fn = makeCallable({ "reports.ownerDashboard": zero });
    const { container } = renderScreen(<DashboardScreen />);
    const split = (await screen.findByRole("heading", { name: "Food, Bar and Cafe" })).closest("section") as HTMLElement;
    expect(within(split).getByText("Food")).toBeInTheDocument();
    for (const fill of container.querySelectorAll<HTMLElement>(".dash-bar-fill")) expect(fill.style.width).toBe("0%");
    expect(screen.getAllByText("No sales in this period").length).toBeGreaterThanOrEqual(5);
  });
});

test("slow movers only for a range: on Today they are just a list of 0-sold items", async () => {
  callable.fn = makeCallable({ "reports.ownerDashboard": (b: { range: string }) => ({ ...dash, range: b.range, from: "2026-12-04" }) });
  renderScreen(<DashboardScreen />);
  await screen.findByText("₹1,23,456");
  expect(screen.queryByRole("heading", { name: "Slow movers" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: "7 days" }));
  expect(await screen.findByRole("heading", { name: "Slow movers" })).toBeInTheDocument();
});

describe("admin and manager see today only", () => {
  test.each(["admin", "manager"])("%s: no range picker, no trend or item analysis", async (role) => {
    who.role = role;
    callable.fn = makeCallable({ "reports.ownerDashboard": todayOnly });
    renderScreen(<DashboardScreen />);
    expect(await screen.findByText("₹1,23,456")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "7 days" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Last 30 days" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /top 10/i })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sales by hour" })).toBeInTheDocument();
    expect(callable.fn).toHaveBeenCalledWith("reports", "ownerDashboard", { range: "today" });
  });
});

describe("billing keeps its till summary", () => {
  test("V10 the week's dates read '18 Sep', not '09-18'", async () => {
    who.role = "billing";
    callable.fn = makeCallable({ "queries.dashboard": {
      food_sales_today: 0, alcohol_sales_today: 0, cafe_sales_today: 0, total_sales_today: 0,
      food_bills_today: 0, alcohol_bills_today: 0, cafe_bills_today: 0, total_bills_today: 0,
      trend: [{ date: "2026-09-18", total: 8000 }], payment_mix: [], top_items: [], hourly_flow: [], recent_orders: [], menu_summary: {},
    } });
    const { container } = renderScreen(<DashboardScreen />);
    expect(await screen.findByText("18 Sep")).toBeInTheDocument();
    expect(screen.queryByText("09-18")).not.toBeInTheDocument();
    // B4: nothing sold, so no coloured sliver in the split.
    expect(container.querySelectorAll(".dash-split span")).toHaveLength(0);
  });
});


describe("billing's till summary (the pre-#80 view)", () => {
  beforeEach(() => { who.role = "billing"; });
  const stats = {
    food_sales_today: 6000, alcohol_sales_today: 3000, cafe_sales_today: 1000, total_sales_today: 10000,
    food_bills_today: 20, alcohol_bills_today: 8, cafe_bills_today: 12, total_bills_today: 40,
    trend: [{ date: "2026-09-18", total: 8000 }],
    payment_mix: [{ method: "upi", total: 6000 }, { method: "cash", total: 4000 }],
    top_items: [{ name: "Masala Dosa", qty: 24, revenue: 2880 }],
    hourly_flow: [{ hour: 13, total: 3000 }],
    recent_orders: [],
    menu_summary: {},
  };

  test("leads with today's takings and the average bill", async () => {
    callable.fn = makeCallable({ "queries.dashboard": stats });
    renderScreen(<DashboardScreen />);
    expect(await screen.findByText("₹10,000.00")).toBeInTheDocument();
    expect(screen.getByText("Average bill")).toBeInTheDocument();
    // 10000 / 40
    expect(screen.getByText("₹250.00")).toBeInTheDocument();
  });

  test("splits sales by the four tills the owner thinks in", async () => {
    callable.fn = makeCallable({ "queries.dashboard": stats });
    renderScreen(<DashboardScreen />);
    const legend = (await screen.findByText("Where it came from")).closest("div")!;
    for (const till of ["Food", "Bar", "Cafe"]) {
      expect(within(legend).getByText(till)).toBeInTheDocument();
    }
  });

  test("M6 no Bar slice when the bar sells nothing and made no bill today", async () => {
    who.bar = false;
    callable.fn = makeCallable({ "queries.dashboard": { ...stats, alcohol_sales_today: 0, alcohol_bills_today: 0 } });
    renderScreen(<DashboardScreen />);
    const legend = (await screen.findByText("Where it came from")).closest("div")!;
    expect(within(legend).queryByText("Bar")).not.toBeInTheDocument();
  });

  test("offers no control that changes anything — it is read-only by design", async () => {
    callable.fn = makeCallable({ "queries.dashboard": stats });
    renderScreen(<DashboardScreen />);
    await screen.findByText("₹10,000.00");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  test("an empty morning looks intentional, not broken", async () => {
    callable.fn = makeCallable({
      "queries.dashboard": { ...stats, total_sales_today: 0, total_bills_today: 0, top_items: [], payment_mix: [], hourly_flow: [], trend: [] },
    });
    renderScreen(<DashboardScreen />);
    expect(await screen.findByText(/nothing sold yet today/i)).toBeInTheDocument();
    expect(screen.getByText(/no payments yet today/i)).toBeInTheDocument();
  });
});

// B14: the panel names the counter (and cafe/website) so its rows add up to net sales.
test("B14 Tables by sales has rows for the counter and the cafe beside the tables", async () => {
  who.role = "owner";
  callable.fn = makeCallable({ "reports.ownerDashboard": dash });
  renderScreen(<DashboardScreen />);
  const panel = (await screen.findByRole("heading", { name: "Tables by sales" })).closest("section") as HTMLElement;
  for (const label of ["Counter (direct sale)", "Cafe", "Table 4"]) expect(within(panel).getByText(label)).toBeInTheDocument();
});

// B15: on a 360-390px phone the four range tabs share the row evenly, labels centred, a tighter gap.
test("B15 the range tabs fit a phone: equal columns, centred labels, 4px gap", () => {
  const css = readFileSync("src/screens/Dashboard.css", "utf8");
  const phone = css.match(/@media \(max-width: 479px\) \{([\s\S]*?)\}\s*\}/)?.[1] ?? "";
  expect(phone).toMatch(/\.dash-head \.ui-seg \{[^}]*gap:\s*4px/);
  expect(phone).toMatch(/\.dash-head \.ui-seg button \{[^}]*justify-content:\s*center/);
  expect(phone).toMatch(/\.dash-head \.ui-seg button \{[^}]*min-width:\s*0/);
});
