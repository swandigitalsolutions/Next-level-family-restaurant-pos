/** Waiter activity (FEAT-W, W-UI-05): per-waiter counts for a date range. */
import { test, expect, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable } from "../test/render";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../lib/api", () => ({ callable: (...args: unknown[]) => callable.fn(...args), getToken: () => "t", me: vi.fn(), login: vi.fn(), logout: vi.fn(), ApiError: class extends Error {} }));

import { WaiterActivityScreen } from "./WaiterActivity";

const activity = {
  from: "2026-12-02", to: "2026-12-02",
  waiters: [{ uid: "u1", username: "waiter1", full_name: "Waiter One", orders: 5, accepted: 3, rejected: 1, cancelled: 1, pending: 0 }],
  entries: [{ id: 1, actor_username: "waiter1", action: "waiter_order.create", entity_id: "r1", details: { order_no: "WTR-000001", table_no: "T05" }, created_at: "2026-12-02T08:00:00.000Z" }],
};

test("lists each waiter's counts and what happened, for the chosen dates", async () => {
  const spy = makeCallable({ "queries.waiterActivity": activity });
  callable.fn = spy;
  renderScreen(<WaiterActivityScreen />);
  const row = (await screen.findByText("Waiter One")).closest("tr")!;
  expect(Array.from(row.querySelectorAll("td")).map((td) => td.textContent)).toEqual(["5", "3", "1", "1", "0"]);
  expect(screen.getByText(/WTR-000001/)).toBeInTheDocument();
  const from = screen.getByLabelText("From") as HTMLInputElement;
  await userEvent.clear(from);
  await userEvent.type(from, "2026-12-01");
  await waitFor(() => expect(spy).toHaveBeenCalledWith("queries", "waiterActivity", { from: "2026-12-01", to: expect.any(String) }));
});

test("says so when no waiter ordered in the period", async () => {
  callable.fn = makeCallable({ "queries.waiterActivity": { ...activity, waiters: [], entries: [] } });
  renderScreen(<WaiterActivityScreen />);
  expect(await screen.findByText("No waiter orders in this period")).toBeInTheDocument();
});
