/**
 * V15/V4/M1/M3: the old display face drew "(" like "{", "1" like "l" and a
 * 0.175em word space ("Foodbilling"); the mono face's dotted 0 read as 8 in bill
 * numbers. One UI family (the system stack, B2) for all screen text, tabular figures for
 * codes; the mono face only on the 80mm receipt.
 */
import { test, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const read = (f: string) => readFileSync(join(SRC, f), "utf8");
const css = (dir: string): string[] => readdirSync(join(SRC, dir), { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? css(join(dir, d.name)) : d.name.endsWith(".css") ? [join(dir, d.name)] : []));

// B2: self-hosted Inter drew "(" like "{" on the till's 1x screen; the system face is hinted and clean.
const SYSTEM = '"Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif';
test("screen text uses the system font stack: no Inter, no Plus Jakarta Sans", () => {
  expect(read("styles/tokens.css")).toContain(`--font-display: ${SYSTEM};`);
  expect(read("styles/tokens.css")).toContain(`--font-body: ${SYSTEM};`);
  expect(css(".").filter((f) => /Inter\b|inter-\d/.test(read(f)))).toEqual([]);
  expect(read("../index.html")).not.toMatch(/inter/i);
  expect(css(".").filter((f) => /Jakarta/.test(read(f)))).toEqual([]);
  expect(read("../index.html")).not.toMatch(/jakarta/i);
});

test("the mono face is only on the printed receipt", () => {
  expect(css(".").filter((f) => !f.endsWith("Receipt.css") && /var\(--font-mono\)/.test(read(f)))).toEqual([]);
});

test("V15: every shipped font file is one fonts.css loads, so no old face can come back", () => {
  const used = read("styles/fonts.css");
  expect(readdirSync(join(SRC, "../public/fonts")).filter((f) => !used.includes(`/fonts/${f}`))).toEqual([]);
});
