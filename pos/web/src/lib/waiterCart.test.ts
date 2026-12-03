import { describe, test, expect, beforeEach } from "vitest";
import {
  addItem, setQty, removeLine, setLineNote, quote, cartLinesForServer, reasonError,
  loadDraft, saveDraft, clearDraft, MAX_QTY, MAX_LINE_NOTE, type Cart,
} from "./waiterCart";
import type { WaiterMenuItem } from "./types";

const item = (id: string, price: number, kind: "food" | "alcohol" = "food", tax_rate = 0): WaiterMenuItem => ({
  id, kind, name: id, price, tax_rate, brand: null, bottle_size: null, image_url: null, available: true,
});
const tikka = item("tikka", 200);
const roll = item("roll", 80);
const beer = item("beer", 250, "alcohol", 18);
const shot = item("shot", 12.25, "alcohol", 18);

describe("the waiter's cart", () => {
  test("adding the same dish again raises its quantity; a new dish is a new line", () => {
    let c: Cart = [];
    c = addItem(c, tikka); c = addItem(c, tikka); c = addItem(c, roll);
    expect(c.map((l) => [l.itemId, l.qty])).toEqual([["tikka", 2], ["roll", 1]]);
  });

  test("quantity stays within 1..50, and an unavailable dish is never added", () => {
    let c = addItem([], tikka);
    c = setQty(c, 0, 0); expect(c[0].qty).toBe(1);
    c = setQty(c, 0, 99); expect(c[0].qty).toBe(MAX_QTY);
    c = setQty(c, 0, 2.7); expect(c[0].qty).toBe(2);
    expect(addItem([], { ...roll, available: false })).toEqual([]);
  });

  test("remove takes the line out; notes are trimmed, control characters stripped, capped", () => {
    let c = addItem(addItem([], tikka), roll);
    c = setLineNote(c, 0, "  less\u0007 spicy \n");
    expect(c[0].note).toBe("less spicy");
    c = setLineNote(c, 0, "x".repeat(MAX_LINE_NOTE + 20));
    expect(c[0].note).toHaveLength(MAX_LINE_NOTE);
    c = removeLine(c, 1);
    expect(c.map((l) => l.itemId)).toEqual(["tikka"]);
  });

  test("the quote uses the server's rule: tax per line, half-up in whole paise", () => {
    let c = setQty(addItem([], tikka), 0, 2);
    c = addItem(c, roll);
    expect(quote(c)).toEqual({ subtotal: 480, tax: 0, total: 480 });
    let d = addItem(addItem([], tikka), beer); d = setQty(d, 1, 2);
    expect(quote(d)).toEqual({ subtotal: 700, tax: 90, total: 790 });
    // 12.25 at 18% is 220.5 paise per line: 221 each, never the float 4.41.
    const e = [...addItem([], shot), { ...addItem([], shot)[0], note: "neat" }];
    expect(quote(e).tax).toBe(4.42);
  });

  test("what goes to the server is ids, whole quantities and notes - never a price", () => {
    const c = setLineNote(addItem(addItem([], tikka), roll), 0, "less spicy");
    expect(cartLinesForServer(c)).toEqual([{ id: "tikka", qty: 1, note: "less spicy" }, { id: "roll", qty: 1 }]);
  });
});

describe("the reject / cancel reason", () => {
  test("is required, 1..300 characters after trimming", () => {
    expect(reasonError("")).toMatch(/required/i);
    expect(reasonError("   ")).toMatch(/required/i);
    expect(reasonError("x".repeat(301))).toMatch(/300/);
    expect(reasonError("Dal Fry finished")).toBeNull();
    expect(reasonError("", { optional: true })).toBeNull();
  });
});

describe("a draft survives a reload or a lost reply (W-AB-12)", () => {
  beforeEach(() => localStorage.clear());

  test("the cart and its retry key are kept per waiter and table until the order is confirmed", () => {
    const d = loadDraft("u_a", "tbl_5");
    expect(d.lines).toEqual([]);
    expect(d.clientRef).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    saveDraft("u_a", "tbl_5", { ...d, lines: addItem([], tikka), note: "window" });
    const again = loadDraft("u_a", "tbl_5");
    expect(again.clientRef).toBe(d.clientRef);
    expect(again.lines.map((l) => l.itemId)).toEqual(["tikka"]);
    expect(again.note).toBe("window");
    expect(loadDraft("u_b", "tbl_5").lines).toEqual([]); // another waiter's draft is separate
    clearDraft("u_a", "tbl_5");
    const fresh = loadDraft("u_a", "tbl_5");
    expect(fresh.lines).toEqual([]);
    expect(fresh.clientRef).not.toBe(d.clientRef);
  });

  test("a corrupt stored draft is ignored rather than crashing the tablet", () => {
    localStorage.setItem("nlfr:waiter-draft:u_a:tbl_5", "{not json");
    expect(loadDraft("u_a", "tbl_5").lines).toEqual([]);
  });
});

/* Security L1: invisible characters can disguise a note or a reason (a
   right-to-left override turns "less spicy" into something else on screen). */
describe("invisible characters", () => {
  test("bidi controls, zero-width characters and the BOM are stripped from notes and reasons", async () => {
    const { cleanNote } = await import("./waiterCart");
    const sneaky = "less\u200B spicy\u202E\u2066 x\uFEFF\u200F\u2069\u2060";
    expect(cleanNote(sneaky, 140)).toBe("less spicy x");
    expect(reasonError("\u200B\u202E\uFEFF")).toMatch(/required/i);
  });
});

/* Security L4: tablets are shared between shifts. Signing out leaves no
   cart, note or retry key behind for the next person. */
describe("signing out", () => {
  test("clears every waiter draft and nothing else", async () => {
    const { logout } = await import("./api");
    localStorage.setItem("nlfr.session.token", "tok");
    saveDraft("u_a", "tbl_1", { ...loadDraft("u_a", "tbl_1"), note: "window" });
    saveDraft("u_b", "tbl_2", loadDraft("u_b", "tbl_2"));
    localStorage.setItem("nlfr.theme", "dark");
    globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
    logout();
    const left = Object.keys(localStorage);
    expect(left.filter((k) => k.startsWith("nlfr:waiter-draft:"))).toEqual([]);
    expect(localStorage.getItem("nlfr.theme")).toBe("dark");
  });
});
