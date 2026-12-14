/** Reports: the GST report (with CSV) and the day-end (Z) report (with print). */
import { test, expect, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable, sessionUser } from "../test/render";
import type { Role } from "../lib/types";

const api = vi.hoisted(() => ({ callable: vi.fn(), saveFile: vi.fn() }));
vi.mock("../lib/api", () => ({
  callable: (...args: unknown[]) => api.callable(...args),
  saveFile: (...args: unknown[]) => api.saveFile(...args),
  getToken: () => "t", me: vi.fn(), login: vi.fn(), logout: vi.fn(), ApiError: class extends Error {},
}));

const who = vi.hoisted(() => ({ role: "manager" as string }));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return { ...actual, useSession: () => ({ user: sessionUser(who.role as Role), role: who.role, connection: "connected" }) };
});

import { ReportsScreen } from "./Reports";

const gst = {
  from: "2026-12-05", to: "2026-12-05", bills: 4,
  rows: [
    { group: "FOOD_CAFE", rate: 5, taxable: 508, cgst: 12.71, sgst: 12.69, tax: 25.4 },
    { group: "ALCOHOL", rate: 18, taxable: 400, cgst: null, sgst: null, tax: 72 },
  ],
  totals: { taxable: 908, cgst: 12.71, sgst: 12.69, tax: 97.4 },
};
const dayEnd = {
  date: "2026-12-05",
  totals: { bills: 4, gross: 915, discount: 7, tax: 97.4, round_off: -0.4, net: 1005 },
  by_payment: [{ key: "Cash", bills: 2, net: 731 }, { key: "UPI", bills: 2, net: 274 }],
  by_type: [{ key: "FOOD", bills: 3, net: 533 }, { key: "ALCOHOL", bills: 1, net: 472 }],
  voided: { count: 1, amount: 236, bills: [{ bill_no: "ALC-000001", type: "ALCOHOL", grand_total: 236, reason: "wrong table", voided_by: "mgr", voided_at: "2026-12-05T08:00:00.000Z" }] },
};

test("GST report: a row per rate, CGST/SGST for food and cafe, one tax figure for the bar, and a CSV", async () => {
  api.callable = makeCallable({ "reports.gstReport": gst });
  renderScreen(<ReportsScreen />);
  const food = (await screen.findByText("Food & cafe")).closest("tr")!;
  expect(Array.from(food.querySelectorAll("td")).map((td) => td.textContent)).toEqual(["5%", "₹508.00", "₹12.71", "₹12.69", "₹25.40"]);
  const bar = screen.getByText("Bar").closest("tr")!;
  expect(Array.from(bar.querySelectorAll("td")).map((td) => td.textContent)).toEqual(["18%", "₹400.00", "—", "—", "₹72.00"]);
  // V13: the first column says what the row is; each cell names its column for the stacked phone view.
  expect(screen.getByRole("columnheader", { name: "Type" })).toBeInTheDocument();
  expect(Array.from(bar.querySelectorAll("td")).map((td) => td.dataset.label)).toEqual(["GST rate", "Taxable value", "CGST", "SGST", "Total tax"]);

  await userEvent.click(screen.getByRole("button", { name: "Download CSV" }));
  const [blob, name] = api.saveFile.mock.calls[0] as [Blob, string];
  expect(name).toBe("gst-report-2026-12-05-to-2026-12-05.csv");
  expect(await blob.text()).toBe(
    "Group,GST rate %,Taxable value,CGST,SGST,Total tax\r\nFood & cafe,5,508.00,12.71,12.69,25.40\r\nBar,18,400.00,,,72.00\r\nTotal,,908.00,12.71,12.69,97.40\r\n",
  );
});

test("day-end report: totals, splits and cancelled bills, and Print puts the Z slip on the 80mm roll", async () => {
  api.callable = makeCallable({ "reports.gstReport": gst, "reports.dayEnd": dayEnd });
  renderScreen(<ReportsScreen />);
  await userEvent.click(await screen.findByRole("tab", { name: "Day-end (Z)" }));
  const table = within((await screen.findByRole("table")) as HTMLElement);
  expect(table.getByText("Net sales").closest("tr")!.textContent).toContain("₹1,005.00");
  expect(table.getByText("Round off").closest("tr")!.textContent).toContain("−₹0.40");
  expect(table.getByText("Paid by Cash (2)").closest("tr")!.textContent).toContain("₹731.00");
  expect(table.getByText("Bar bills (1)")).toBeInTheDocument();
  expect(screen.getByText("wrong table — mgr")).toBeInTheDocument();

  const slip = document.querySelector<HTMLElement>(".print-area .receipt")!;
  expect(slip.textContent).toContain("DAY-END (Z) REPORT");
  expect(slip.style.getPropertyValue("page")).toBe("receipt-0");
  const print = vi.spyOn(window, "print").mockImplementation(() => {});
  await userEvent.click(screen.getByRole("button", { name: "Print Z report" }));
  await waitFor(() => expect(print).toHaveBeenCalledTimes(1));
  print.mockRestore();
});

test("an impossible range is caught before asking the server", async () => {
  const spy = makeCallable({ "reports.gstReport": gst });
  api.callable = spy;
  renderScreen(<ReportsScreen />);
  await screen.findByText("Food & cafe");
  const from = screen.getByLabelText("From") as HTMLInputElement;
  await userEvent.clear(from);
  await userEvent.type(from, "2099-01-01");
  expect(await screen.findByText("The end date is before the start date.")).toBeInTheDocument();
  expect(spy).not.toHaveBeenCalledWith("reports", "gstReport", expect.objectContaining({ from: "2099-01-01" }));
});

const monthRep = {
  month: "2026-12",
  totals: { ...dayEnd.totals, cgst: 12.71, sgst: 12.69 },
  by_payment: dayEnd.by_payment,
  gst: gst.rows,
  by_day: [{ date: "2026-12-05", bills: 4, net: 1005, tax: 97.4 }],
  top_items: [{ name: "Thali", qty: 3, amount: 741 }],
  bills: [{ bill_no: "FD-000001", created_at: "2026-12-05T08:00:00.000Z", grand_total: 259, payment_method: "UPI", source: "COUNTER", table_no: "4" }],
};
const archives = { months: [{ month: "2026-11", created_at: "2026-12-01T00:00:00.000Z" }], storage: { used_mb: 410, limit_mb: 500, warn: true } };

test("#76 the month shows the owner's account on its own line, not in sales, with its bills", async () => {
  who.role = "owner";
  const owner_bills = [{ id: "b9", bill_no: "FD-000009", date: "2026-12-06", created_at: "2026-12-06T15:00:00.000Z", items: [{ itemName: "Thali", qty: 2, lineTotal: 494 }], value: 494, settled_by: "Manager Demo", note: null, cancelled: null },
    { id: "b8", bill_no: "FD-000008", date: "2026-12-05", created_at: "2026-12-05T15:00:00.000Z", items: [], value: 100, settled_by: "Manager Demo", note: null, cancelled: { reason: "Wrong table", by: "Admin Demo", at: "2026-12-05T16:00:00.000Z" } }];
  api.callable = makeCallable({ "reports.gstReport": gst, "reports.monthlyArchives": archives,
    "reports.monthReport": { ...monthRep, owner_account: { bills: 1, value: 494 }, owner_bills, cancelled: { bills: 2, value: 600 } } });
  renderScreen(<ReportsScreen />);
  await userEvent.click(await screen.findByRole("tab", { name: "Month" }));
  const totals = within(await screen.findByRole("table", { name: /Month totals/ }));
  expect(totals.getByText(/Owner's account/).closest("tr")!.textContent).toContain("1 bill, ₹494.00");
  expect(totals.getByText(/Cancelled bills/).closest("tr")!.textContent).toContain("2 bills, ₹600.00"); // B17, as on the dashboard
  expect(screen.getByRole("heading", { name: "Owner's account (not charged): 1 bill, ₹494.00" })).toBeInTheDocument();
  const list = within(screen.getByRole("table", { name: /Owner's account bills/ }));
  expect(list.getByText("FD-000009").closest("tr")!.textContent).toMatch(/6 Dec 2026.*Manager Demo/);
  expect(list.getByText("FD-000008").closest("tr")!.textContent).toContain("Cancelled (₹100.00)"); // L1: listed, marked
});

test("only the owner gets the Month tab", async () => {
  who.role = "manager";
  api.callable = makeCallable({ "reports.gstReport": gst });
  renderScreen(<ReportsScreen />);
  await screen.findByText("Food & cafe");
  expect(screen.queryByRole("tab", { name: "Month" })).toBeNull();
});

test("owner's month: totals, GST, day by day, top items, every bill, the PDF, saved months and the storage warning", async () => {
  who.role = "owner";
  const spy = makeCallable({
    "reports.gstReport": gst, "reports.monthReport": monthRep, "reports.monthlyArchives": archives,
    "reports.monthReportPdf": { filename: "report-2026-12.pdf", pdf_base64: btoa("%PDF-1.3") },
  });
  api.callable = spy;
  renderScreen(<ReportsScreen />);
  await userEvent.click(await screen.findByRole("tab", { name: "Month" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("410 MB of 500 MB");
  const totals = within(await screen.findByRole("table", { name: /Month totals/ }));
  expect(totals.getByText("Net sales").closest("tr")!.textContent).toContain("₹1,005.00");
  expect(totals.getByText("CGST").closest("tr")!.textContent).toContain("₹12.71");
  expect(within(screen.getByRole("table", { name: /GST by rate/ })).getByText("Bar")).toBeInTheDocument();
  expect(within(screen.getByRole("table", { name: /Day by day/ })).getByText("5 Dec 2026").closest("tr")!.textContent).toContain("₹1,005.00");
  expect(within(screen.getByRole("table", { name: /Top items/ })).getByText("Thali").closest("tr")!.textContent).toContain("₹741.00");

  await userEvent.click(screen.getByRole("button", { name: "Show all 1 bill" }));
  expect(within(screen.getByRole("table", { name: /All bills/ })).getByText("FD-000001").closest("tr")!.textContent).toContain("Table 4");

  await userEvent.click(screen.getByRole("button", { name: "Download PDF" }));
  await waitFor(() => expect(api.saveFile).toHaveBeenCalled());
  const [blob, name] = api.saveFile.mock.calls.at(-1) as [Blob, string];
  expect(name).toBe("report-2026-12.pdf");
  expect(blob.type).toBe("application/pdf");
  expect(await blob.text()).toBe("%PDF-1.3");

  await userEvent.click(screen.getByRole("button", { name: "Download November 2026" }));
  await waitFor(() => expect(spy).toHaveBeenCalledWith("reports", "monthReportPdf", { month: "2026-11" }));
});

// #70-b: a month past the 10,000-bill cap says the list is only the first part.
test("a capped bill list says it shows only the first bills", async () => {
  who.role = "owner";
  api.callable = makeCallable({ "reports.gstReport": gst, "reports.monthReport": { ...monthRep, bills_capped: true }, "reports.monthlyArchives": archives });
  renderScreen(<ReportsScreen />);
  await userEvent.click(await screen.findByRole("tab", { name: "Month" }));
  await userEvent.click(await screen.findByRole("button", { name: "Show the first 1 bill" }));
  expect(screen.getByRole("table", { name: "All bills (the first 1 only)" })).toBeInTheDocument();
});

test("owner's month with no bills shows the empty state and no storage warning", async () => {
  who.role = "owner";
  api.callable = makeCallable({
    "reports.gstReport": gst, "reports.monthReport": { ...monthRep, totals: { ...monthRep.totals, bills: 0 }, bills: [], by_day: [], top_items: [], gst: [], by_payment: [] },
    "reports.monthlyArchives": { months: [], storage: { used_mb: 10, limit_mb: null, warn: false } },
  });
  renderScreen(<ReportsScreen />);
  await userEvent.click(await screen.findByRole("tab", { name: "Month" }));
  expect(await screen.findByText("No bills in this month")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});
