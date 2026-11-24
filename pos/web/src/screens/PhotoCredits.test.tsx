/**
 * CC BY / CC BY-SA menu photos need visible credit where guests see them:
 * the guest menu links to the credits, and the credits name the author and
 * link the licence and the source.
 */
import { describe, test, expect, afterEach, vi } from "vitest";
import { screen } from "@testing-library/react";
import { renderScreen } from "../test/render";
import { GuestMenuScreen } from "./GuestMenu";
import { PhotoCreditsScreen } from "./PhotoCredits";

function mockFetch(handler: (url: string) => { ok: boolean; body: unknown }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const { ok, body } = handler(String(url));
      return { ok, status: ok ? 200 : 500, json: async () => body, text: async () => JSON.stringify(body) } as Response;
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

const menu = {
  restaurant: "Next Level Family Restaurant",
  table: { id: "t1", label: "6", token: "tok" },
  categories: [
    {
      category: "Mains",
      items: [{ id: "i1", kind: "food", name: "Chicken Tikka", price: 220, tax_rate: 0, brand: null, bottle_size: null, image_url: "/assets/menu/chicken-tikka.webp", available: true }],
    },
  ],
};

describe("photo credits", () => {
  test("the guest menu links to the photo credits", async () => {
    mockFetch(() => ({ ok: true, body: { data: menu } }));
    renderScreen(<GuestMenuScreen />, "/menu/tok");
    const link = await screen.findByRole("link", { name: "Photo credits" });
    expect(link).toHaveAttribute("href", "/credits");
  });

  test("each credit names the author and links the licence and the source", async () => {
    mockFetch(() => ({
      ok: true,
      body: {
        notice: "These menu photos come from Wikimedia Commons. Each was cropped, resized and converted to WebP for the menu.",
        photos: [
          {
            dishes: ["Chicken Tikka"],
            author: "Charles Haynes from Hobart, Australia",
            license: "CC BY-SA 2.0",
            licenseUrl: "https://creativecommons.org/licenses/by-sa/2.0/",
            sourceUrl: "https://commons.wikimedia.org/wiki/File:Chicken_tikka.jpg",
          },
          { dishes: ["Lemon Rice"], author: "Someone", license: "Public domain", licenseUrl: null, sourceUrl: "https://commons.wikimedia.org/wiki/File:Lemon.jpg" },
        ],
      },
    }));
    renderScreen(<PhotoCreditsScreen />, "/credits");
    expect(await screen.findByText("Chicken Tikka")).toBeInTheDocument();
    expect(screen.getByText(/Charles Haynes from Hobart, Australia/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "CC BY-SA 2.0" })).toHaveAttribute("href", "https://creativecommons.org/licenses/by-sa/2.0/");
    expect(screen.getAllByRole("link", { name: "Wikimedia Commons" })[0]).toHaveAttribute("href", "https://commons.wikimedia.org/wiki/File:Chicken_tikka.jpg");
    expect(screen.getByText(/cropped, resized and converted/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Public domain" })).toBeNull();
  });

  test("a failed load says so instead of showing an empty list", async () => {
    mockFetch(() => ({ ok: false, body: {} }));
    renderScreen(<PhotoCreditsScreen />, "/credits");
    expect(await screen.findByText("Could not load the credits")).toBeInTheDocument();
  });
});
