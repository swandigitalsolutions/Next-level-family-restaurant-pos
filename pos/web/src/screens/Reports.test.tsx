/** Reports: the GST report (with CSV) and the day-end (Z) report (with print). */
import { test, expect, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable } from "../test/render";

const api = vi.hoisted(() => ({ callable: vi.fn(), saveFile: vi.fn() }));
vi.mock("../lib/api", () => ({
  callable: (...args: unknown[]) => api.callable(...args),
  saveFile: (...args: unknown[]) => api.saveFile(...args),
  getToken: () => "t", me: vi.fn(), login: vi.fn(), logout: vi.fn(), ApiError: class extends Error {},
}));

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
