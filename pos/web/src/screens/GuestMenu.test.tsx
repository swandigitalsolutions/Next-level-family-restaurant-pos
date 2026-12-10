/**
 * The QR guest menu: search across every category, and the message a guest
 * sees when the table's code is no longer in use.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen } from "../test/render";
import { GuestMenuScreen } from "./GuestMenu";

const dish = (id: string, name: string) => ({ id, kind: "food", name, price: 100, tax_rate: 0, brand: null, bottle_size: null, image_url: null, available: true });
const menu = {
  restaurant: "Next Level", table: { id: "t1", label: "T1", token: "tok" },
  categories: [
    { category: "Starters", items: [dish("a", "Chicken Tikka"), dish("b", "Veg Roll")] },
    { category: "Mains", items: [dish("c", "Paneer Butter Masala"), dish("d", "Chicken Biryani")] },
  ],
};
function serve(status: number, body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: status < 400, status, json: async () => body })));
}

beforeEach(() => serve(200, { success: true, data: menu }));
afterEach(() => vi.unstubAllGlobals());

describe("guest menu search", () => {
  test("filters dishes by name across all categories, says when nothing matches, and clears", async () => {
    const user = userEvent.setup();
    renderScreen(<GuestMenuScreen />);
    const box = await screen.findByRole("searchbox", { name: /search/i });
    await user.type(box, "chicken");
    expect(screen.getByText("Chicken Tikka")).toBeInTheDocument();
    expect(screen.getByText("Chicken Biryani")).toBeInTheDocument();
    expect(screen.queryByText("Veg Roll")).not.toBeInTheDocument();
    expect(screen.queryByText("Paneer Butter Masala")).not.toBeInTheDocument();
    // Only the sections with a match stay.
    expect(screen.getByRole("heading", { name: "Starters" })).toBeInTheDocument();

    await user.clear(box);
    await user.type(box, "pizza");
    expect(screen.getByText("No dishes match")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /clear search/i }));
    expect((box as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Veg Roll")).toBeInTheDocument();
    expect(screen.getByText("Paneer Butter Masala")).toBeInTheDocument();
  });

  test("the search sits in the sticky bar with the categories", async () => {
    renderScreen(<GuestMenuScreen />);
    const box = await screen.findByRole("searchbox", { name: /search/i });
    const bar = box.closest(".guest-bar");
    expect(bar).not.toBeNull();
    expect(within(bar as HTMLElement).getByRole("navigation", { name: "Menu sections" })).toBeInTheDocument();
  });
});

test("a deleted table's QR code says it is no longer in use", async () => {
  serve(410, { success: false, error: "This table is no longer in use, please ask our staff." });
  renderScreen(<GuestMenuScreen />);
  expect(await screen.findByText("This table is no longer in use, please ask our staff.")).toBeInTheDocument();
});
