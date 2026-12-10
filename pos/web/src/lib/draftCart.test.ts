/** A6-b: a draft is today's business only; yesterday's is gone, not restored. */
import { test, expect, afterEach } from "vitest";
import { readDraft, writeDraft, hasDraft, dropDrafts } from "./draftCart";

afterEach(() => localStorage.clear());
const at = (iso: string) => new Date(iso).getTime();

test("a draft from before the 04:00 day close is dropped; one from the same business day is kept", () => {
  writeDraft("nlpos.draft.u1.FOOD", { lines: [1] }, at("2026-12-10T01:00:00+05:30")); // 1 am: still the 9th's business
  expect(readDraft("nlpos.draft.u1.FOOD", at("2026-12-10T03:30:00+05:30"))).toMatchObject({ lines: [1] });
  expect(readDraft("nlpos.draft.u1.FOOD", at("2026-12-10T04:30:00+05:30"))).toBeNull();
  expect(localStorage.getItem("nlpos.draft.u1.FOOD")).toBeNull();
});

test("a draft without a save time (an old build's) is not trusted", () => {
  localStorage.setItem("nlpos.draft.u1.FOOD", JSON.stringify({ lines: [1] }));
  expect(readDraft("nlpos.draft.u1.FOOD")).toBeNull();
});

test("hasDraft and dropDrafts cover only that cashier's tills", () => {
  writeDraft("nlpos.draft.u1.FOOD", { lines: [1] });
  writeDraft("nlpos.draft.u1.CAFE", { lines: [1] });
  writeDraft("nlpos.draft.u2.FOOD", { lines: [1] });
  expect(hasDraft("u1")).toBe(true);
  dropDrafts("u1");
  expect(hasDraft("u1")).toBe(false);
  expect(hasDraft("u2")).toBe(true);
});
