/**
 * #81: the till's menu search and category chips on one row (search left,
 * chips scrolling right), so the dish grid gets the height. Full width,
 * stacked, on a phone. Shared by every till (food, bar, cafe) and the waiter.
 */
import { Input, Segmented } from "./ui";
import "./MenuFilter.css";

export function MenuFilter<T extends string>({ search, onSearch, label, categories, value, onChange }: {
  search: string;
  onSearch: (q: string) => void;
  label: string;
  categories: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="menu-filter">
      <Input type="search" placeholder="Search the menu…" value={search} onChange={(e) => onSearch(e.target.value)} aria-label={label} />
      {categories.length > 0 && <Segmented scroll value={value} onChange={onChange} options={categories} />}
    </div>
  );
}
