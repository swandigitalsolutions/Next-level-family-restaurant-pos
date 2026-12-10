/**
 * #49 (R1-45): text contrast is decided by the design tokens, so it is tested
 * there. Every text token on every ground it is used on meets WCAG AA (4.5:1)
 * in the light, dark and kitchen themes; and no rule puts a hard-coded white
 * or the body text colour on a coloured ground (that is what --on-* are for).
 */
import { describe, test, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const css = readFileSync(join(SRC, "styles/tokens.css"), "utf8");
const block = (selector: string) => {
  const body = css.slice(css.indexOf(selector + " {") + selector.length + 2);
  return Object.fromEntries([...body.slice(0, body.indexOf("}")).matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
};
const light = block(":root");
const theme = { light, dark: { ...light, ...block(':root[data-theme="dark"]') }, kitchen: { ...light, ...block(".theme-kitchen") } };

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

const PAIRS: Array<[string, string]> = [
  ...["text", "text-soft", "text-faint"].flatMap((t) => ["bg", "bg-deep", "surface", "surface-dim"].map((g) => [t, g] as [string, string])),
  ["text", "surface-raised"], ["text-soft", "surface-raised"], // #79 S2: the selected sound card
  ["on-accent", "accent"], ["on-ok", "ok"], ["on-warn", "warn"],
];

describe.each(Object.entries(theme))("%s theme", (_name, t) => {
  test.each(PAIRS)("--%s on --%s is at least 4.5:1", (fg, bg) => {
    expect(t[fg], `--${fg}`).toBeDefined();
    expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5);
  });
});

test("the dark theme's two copies (device setting, toggle) are identical", () => {
  const media = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"));
  const inMedia = Object.fromEntries([...media.slice(0, media.search(/\}\s*\}/)).matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
  const toggle = css.slice(css.indexOf(':root[data-theme="dark"] {'));
  const inToggle = Object.fromEntries([...toggle.slice(0, toggle.indexOf("}")).matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]));
  expect(inMedia).toEqual(inToggle);
});

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith(".css") ? [join(dir, d.name)] : []));

// #79 S2: the selected sound card was hard-coded white under the dark theme's near-white text (1.18:1).
test("the selected sound card takes its ground from the tokens", () => {
  const sm = readFileSync(join(SRC, "alarm/SoundManager.css"), "utf8");
  expect(sm.slice(sm.indexOf(".sm-tone.is-selected {")).split("}")[0]).toMatch(/background:\s*var\(--surface-raised\)/);
});

test("text on an accent, ok, warn or danger ground is always its --on-* colour", () => {
  const bad: string[] = [];
  for (const f of files(SRC)) {
    for (const rule of readFileSync(f, "utf8").split("}")) {
      if (/background:\s*var\(--(accent|ok|warn|danger)\)/.test(rule) && /(^|[^-])color:\s*(?!\s|var\(--on-)/.test(rule)) bad.push(`${f}: ${rule.trim().slice(0, 80)}`);
    }
  }
  expect(bad).toEqual([]);
});
