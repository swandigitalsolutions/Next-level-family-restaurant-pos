/**
 * M7/V16: the empty-state emoji rendered as a tiny glyph (a later `.ui-empty
 * span` rule shrank it) or as a missing-glyph box on older tills. An empty
 * state is its title and hint, with no picture.
 */
import { test, expect } from "vitest";
import { render } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EmptyState } from "./ui";

test("an empty state is words only", () => {
  const { container } = render(<EmptyState title="No bills match" hint="Try clearing the date." />);
  expect(container.textContent).toBe("No bills matchTry clearing the date.");
  expect(container.querySelector("[aria-hidden]")).toBeNull();
});

test("no screen passes an emoji icon to EmptyState", () => {
  const dir = join(__dirname, "../screens");
  const offenders = readdirSync(dir)
    .filter((f) => f.endsWith(".tsx") && !f.includes(".test."))
    .filter((f) => /<EmptyState[^>]*\bicon=/.test(readFileSync(join(dir, f), "utf8")));
  expect(offenders).toEqual([]);
});
