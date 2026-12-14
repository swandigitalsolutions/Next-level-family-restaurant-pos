/** #76: the owner's list of bills settled to their account (not charged). */
import { test, expect, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable } from "../test/render";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../lib/api", () => ({ callable: (...a: unknown[]) => callable.fn(...a), getToken: () => "t" }));

import { OwnerAccountScreen } from "./OwnerAccount";

const bill = { id: "b1", bill_no: "FOOD-000041", date: "2026-12-09", created_at: "2026-12-09T15:00:00.000Z",
  items: [{ itemName: "Chicken Biryani", qty: 2, lineTotal: 560 }, { itemName: "Lassi", qty: 1, lineTotal: 80 }],
  value: 640, settled_by: "Manager Demo", note: "Owner's guests", cancelled: null };

test("date, bill no, items, value, who settled it and the note; the month's total", async () => {
  callable.fn = makeCallable({ "reports.ownerAccount": { month: "2026-12", bills: [bill], total: { bills: 1, value: 640 } } });
  renderScreen(<OwnerAccountScreen />);
  const row = (await screen.findByText("FOOD-000041")).closest("li") as HTMLElement;
  for (const t of ["9 Dec 2026", "Chicken Biryani × 2, Lassi × 1", "₹640.00", "Manager Demo", "Owner's guests"]) expect(within(row).getByText(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
  expect(screen.getByText(/1 bill · ₹640.00 not charged/)).toBeInTheDocument();
  expect(callable.fn).toHaveBeenCalledWith("reports", "ownerAccount", { month: expect.stringMatching(/^\d{4}-\d{2}$/) });
});

test("another month on request; an empty month says so", async () => {
  callable.fn = makeCallable({ "reports.ownerAccount": (b: { month: string }) => ({ month: b.month, bills: [], total: { bills: 0, value: 0 } }) });
  renderScreen(<OwnerAccountScreen />);
  expect(await screen.findByText("Nothing on the owner's account this month")).toBeInTheDocument();
  const month = screen.getByLabelText("Month");
  await userEvent.clear(month);
  await userEvent.type(month, "2026-11");
  expect(callable.fn).toHaveBeenLastCalledWith("reports", "ownerAccount", { month: "2026-11" });
});

// L1: a cancelled bill stays on the owner's list, marked, with the reason and who.
test("a cancelled owner's-account bill stays listed, marked with the reason and who cancelled it", async () => {
  const gone = { ...bill, id: "b2", bill_no: "FOOD-000042", cancelled: { reason: "Wrong table", by: "Manager Demo", at: "2026-12-09T16:00:00.000Z" } };
  callable.fn = makeCallable({ "reports.ownerAccount": { month: "2026-12", bills: [gone], total: { bills: 0, value: 0 } } });
  renderScreen(<OwnerAccountScreen />);
  const row = (await screen.findByText("FOOD-000042")).closest("li") as HTMLElement;
  expect(within(row).getByText(/Cancelled by Manager Demo: Wrong table/)).toBeInTheDocument();
});
