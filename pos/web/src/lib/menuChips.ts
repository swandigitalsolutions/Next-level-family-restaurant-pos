/** B12: the tills' category chips. An item whose category was deleted would be
 *  reachable only under "All"; it gets one "Uncategorised" chip instead. */
type Cat = { id: string; name: string };
type It = { category_id: string };
export const UNCATEGORISED = "none";
const orphan = (it: It, cats: Cat[]) => !cats.some((c) => c.id === it.category_id);
export const menuChips = (cats: Cat[], items: It[]) => [
  { value: "all", label: "All" },
  ...cats.map((c) => ({ value: c.id, label: c.name })),
  ...(items.some((i) => orphan(i, cats)) ? [{ value: UNCATEGORISED, label: "Uncategorised" }] : []),
];
export const inChip = (it: It, chip: string, cats: Cat[]) =>
  chip === "all" || it.category_id === chip || (chip === UNCATEGORISED && orphan(it, cats));
