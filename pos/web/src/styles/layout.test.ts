/** Layout rules that jsdom cannot see, checked in the stylesheets. */
import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const rule = (file: string, selector: string) => {
  const css = readFileSync(join(SRC, file), "utf8");
  const at = css.indexOf(selector + " {");
  return at < 0 ? "" : css.slice(at).split("}")[0];
};

/* #26 (R1-11): a toast only informs. It sits over the bottom bar, so it must
   never swallow a tap meant for the button underneath. */
test("a toast lets taps through to the buttons under it", () => {
  expect(rule("components/ui.css", ".ui-toast")).toMatch(/pointer-events:\s*none/);
});

/* #9: a chip row (menu categories on the tills, the waiter's order screen)
   wraps, so every category is in sight; the waiter's row used to scroll
   sideways under a thin grey scrollbar that looked like a control. */
test("chip rows wrap instead of scrolling sideways", () => {
  const seg = rule("components/ui.css", ".ui-seg");
  expect(seg).toMatch(/flex-wrap:\s*wrap/);
  expect(seg).not.toMatch(/overflow-x/);
  expect(rule("screens/Waiter.css", ".wtr-cats")).not.toMatch(/overflow-x|scrollbar/);
});
