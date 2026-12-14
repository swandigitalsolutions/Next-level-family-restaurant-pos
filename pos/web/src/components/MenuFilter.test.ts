/** B11: a tablet (768-1279px) is touched, so the menu search stays a 44px tap target;
 *  only from 1280px (a laptop with a mouse) does it slim to 40px to line up with the chips. */
import { test, expect } from "vitest";
import { readFileSync } from "node:fs";

test("B11 the menu search is 40px tall only from 1280px", () => {
  const css = readFileSync("src/components/MenuFilter.css", "utf8");
  const blocks = [...css.matchAll(/@media \(min-width: (\d+)px\) \{([\s\S]*?)\n\}/g)].map((m) => [Number(m[1]), m[2]] as const);
  const slim = blocks.filter(([, body]) => /height:\s*40px/.test(body)).map(([w]) => w);
  expect(slim).toEqual([1280]);
  expect(css).toMatch(/:not\(\.wtr \*\) > \.ui-input \{ min-height: 40px/); // never on the waiter's tablet
});
