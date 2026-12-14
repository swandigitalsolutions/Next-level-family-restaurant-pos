/** B12: items whose category was deleted are reachable under one "Uncategorised" chip. */
import { test, expect } from "vitest";
import { menuChips, inChip } from "./menuChips";

const cats = [{ id: "c1", name: "Starters" }];
const items = [{ category_id: "c1" }, { category_id: "gone" }];

test("B12 an Uncategorised chip appears only when an item's category is gone, and holds those items", () => {
  expect(menuChips(cats, items).map((c) => c.label)).toEqual(["All", "Starters", "Uncategorised"]);
  expect(menuChips(cats, [items[0]]).map((c) => c.label)).toEqual(["All", "Starters"]);
  expect(items.filter((i) => inChip(i, "none", cats))).toEqual([{ category_id: "gone" }]);
  expect(items.filter((i) => inChip(i, "c1", cats))).toEqual([{ category_id: "c1" }]);
  expect(items.filter((i) => inChip(i, "all", cats))).toHaveLength(2);
});
