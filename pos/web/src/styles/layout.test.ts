/** Layout rules that jsdom cannot see, checked in the stylesheets. */
import { describe, test, expect } from "vitest";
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

/* #16: on a phone the top bar keeps the section's name whole (checked in the
   browser at 360/375/390 for every section): the brand text, the role line and
   below 380px the logo give way. */
test("a phone's top bar gives the section name the room", () => {
  const css = readFileSync(join(SRC, "app/Shell.css"), "utf8");
  const phone = css.slice(css.indexOf("@media (max-width: 479px)"));
  expect(phone).toMatch(/\.shell-brand strong \{ display: none; \}/);
  expect(phone).toMatch(/\.shell-user-role \{ display: none; \}/);
  expect(css.slice(css.indexOf("@media (max-width: 379px)"))).toMatch(/\.shell-logo \{ display: none; \}/);
});

/* Owner bug: with the full menu (27 categories) the wrapped chips filled the
   till and pushed every dish below the fold. A category row is one compact
   row that scrolls on its own; a mouse still gets a thin scrollbar. */
test("a category row is one row that scrolls by itself", () => {
  const row = rule("components/ui.css", ".ui-seg.is-scroll");
  expect(row).toMatch(/flex-wrap:\s*nowrap/);
  expect(row).toMatch(/overflow-x:\s*auto/);
  const css = readFileSync(join(SRC, "components/ui.css"), "utf8");
  expect(css).toMatch(/@media \(pointer: fine\)[^@]*\.ui-seg\.is-scroll/);
  expect(readFileSync(join(SRC, "components/MenuFilter.tsx"), "utf8")).toMatch(/<Segmented[^>]*\bscroll\b/);
  // #81: every till and the waiter share the one filter row.
  for (const f of ["screens/Billing.tsx", "screens/Cafe.tsx", "screens/Waiter.tsx"]) {
    expect(readFileSync(join(SRC, f), "utf8"), f).toMatch(/<MenuFilter\b/);
  }
});

// #81 (owner, 1536×730 laptop): tables two compact rows with a scrollbar that
// shows, search on the chip row, and a name that always leaves room for the price.
test("the till gives the dish grid the height", () => {
  const strip = rule("screens/Billing.css", ".till-table-strip");
  expect(Number(/max-height:\s*(\d+)px/.exec(strip)?.[1])).toBeLessThanOrEqual(120);
  // The global `* { scrollbar-* }` in tokens.css makes Chromium skip ::-webkit-scrollbar, so the strip sets its own.
  expect(strip).toMatch(/scrollbar-width:\s*auto/);
  expect(strip).toMatch(/scrollbar-color:\s*var\(--text-soft\) var\(--surface-dim\)/);
  expect(Number(/min-height:\s*(\d+)px/.exec(rule("screens/Billing.css", ".till-table"))?.[1])).toBeGreaterThanOrEqual(44);
  expect(readFileSync(join(SRC, "components/MenuFilter.css"), "utf8")).toMatch(/@media \(min-width: 768px\)[^}]*\.menu-filter \{ flex-direction: row/);
  expect(rule("screens/Billing.css", ".till-item-name")).toMatch(/line-clamp:\s*2/);
  // "Chicken Oil Fry Kebab (Full)" vs "(Half)": a bill line wraps, never cuts the end off.
  const lineName = rule("screens/Billing.css", ".till-cart .till-line-text strong");
  expect(lineName).toMatch(/line-clamp:\s*2/);
  expect(lineName).not.toMatch(/nowrap/);
});

// M3: each bill row is its own grid, so an `auto` amount column moved the date
// column with every amount's width. V11: the summary buttons stay one line at 390.
test("bill history columns line up row to row", () => {
  const wide = /@media \(min-width: 720px\) \{\s*\.orders-list button \{([^}]*)\}/.exec(readFileSync(join(SRC, "screens/Orders.css"), "utf8"))?.[1] ?? "";
  expect(wide).toMatch(/grid-template-columns:[^;]*\d+(px|rem)\s*;/);
  expect(wide).not.toMatch(/auto\s*;/);
  expect(rule("screens/Orders.css", ".orders-summary .ui-btn")).toMatch(/white-space:\s*nowrap/);
});

// M4 nit: locked adjusters must look locked, not just be disabled.
test("the bill's adjusters dim when no table is picked", () => {
  const r = rule("screens/Billing.css", "fieldset.till-adjust:disabled");
  expect(r).toMatch(/opacity:\s*0?\.\d+/);
  expect(readFileSync(join(SRC, "screens/Billing.css"), "utf8")).toMatch(/fieldset\.till-adjust:disabled \* \{ cursor: not-allowed/);
});

// V5/V6: a filter row is one line that scrolls sideways at 390, never a wrapped stack.
test("the QR order filters and the menu editor's categories scroll in one row", () => {
  const scrolling = (f: string) => (readFileSync(join(SRC, f), "utf8").match(/<Segmented(?:(?!\/>)[\s\S])*?\bscroll\b(?:(?!\/>)[\s\S])*?\/>/g) ?? []).length;
  expect(scrolling("screens/QrOrders.tsx")).toBe(2);
  expect(scrolling("screens/Catalog.tsx")).toBeGreaterThanOrEqual(1);
});

// V12: the sheet's ✕ is top-right, and a button label never breaks over lines
// ("Save & print ₹882.00" went three lines at 390): a row that is too narrow wraps the button instead.
test("a sheet keeps its close top-right and its button labels on one line", () => {
  expect(rule("components/ui.css", ".ui-sheet-head > div")).toMatch(/flex:\s*1/);
  expect(rule("components/ui.css", ".ui-sheet-foot")).toMatch(/flex-wrap:\s*wrap/);
  expect(rule("components/ui.css", ".ui-sheet-foot .ui-btn")).toMatch(/white-space:\s*nowrap/);
});

// V13: at 390 the GST table stacks: one card per rate, each value labelled.
test("the GST report stacks on a phone", () => {
  const css = readFileSync(join(SRC, "screens/Reports.css"), "utf8");
  expect(css).toMatch(/@media \(max-width: 479px\)[\s\S]*\.gst-table td::before \{[^}]*content: attr\(data-label\)/);
  expect(readFileSync(join(SRC, "screens/Reports.tsx"), "utf8")).toMatch(/import "\.\/Reports\.css"/);
});

// V17: the wrapper is the kitchen card (reprint inside it); a phone header stays compact.
test("the kitchen card frames its reprint, and the header is compact on a phone", () => {
  expect(rule("screens/Kitchen.css", ".kds-ticket-wrap")).toMatch(/border:/);
  const css = readFileSync(join(SRC, "screens/Kitchen.css"), "utf8");
  expect(css).toMatch(/@media \(max-width: 479px\)[\s\S]*\.kds-sound, \.kds-out \{[^}]*flex: 1 1 auto/);
});

// V20: on a phone the header shows the waiter's first name, not a cut-off full name.
test("a phone hides the rest of the user's name", () => {
  const css = readFileSync(join(SRC, "app/Shell.css"), "utf8");
  expect(css).toMatch(/@media \(max-width: 479px\)[\s\S]*\.shell-user-rest \{ display: none; \}/);
});

// B1: the phone tab bar is a solid surface; dish photos must not show through it.
test("the phone tab bar is opaque and the page clears it", () => {
  const bar = rule("app/Shell.css", ".shell-tabs");
  expect(bar).toMatch(/background: var\(--surface\);/);
  expect(bar).not.toMatch(/backdrop-filter|transparent/);
  expect(rule("app/Shell.css", ".shell-main")).toMatch(/padding: 14px 12px calc\(84px/);
});

// B2: the system face is wider; "Waiter Demo" must fit the desktop header uncut.
test("the header name slot fits a first and last name", () => {
  expect(rule("app/Shell.css", ".shell-user-name")).toMatch(/max-width: 14ch/);
});

// Item 3: the table strip lands on whole rows, never a half-hidden top row; item 4: the badge is one line.
test("the table strip snaps to whole rows and its pending badge stays on one line", () => {
  expect(rule("screens/Billing.css", ".till-table-strip")).toMatch(/scroll-snap-type: y mandatory/);
  expect(rule("screens/Billing.css", ".till-table")).toMatch(/scroll-snap-align: start/);
  expect(readFileSync(join(SRC, "screens/Billing.css"), "utf8")).toMatch(/\n\.till-table-pending \{[^}]*white-space: nowrap/);
});

// Item 5: each saved month report is one row: month left, download right.
test("saved month reports are tidy rows", () => {
  expect(rule("screens/Reports.css", ".rep-saved li")).toMatch(/justify-content: space-between/);
});

// B3: a tap leaves "hover" on whatever is under the finger, so the first dish looked
// selected after opening a table. Hover styles only where there is a real pointer.
test("waiter hover borders apply only on devices that can hover", () => {
  const css = readFileSync(join(SRC, "screens/Waiter.css"), "utf8");
  expect(css).not.toMatch(/^\.wtr[^{\n]*:hover/m);
  expect(css).toMatch(/@media \(hover: hover\) \{[^@]*\.wtr-item:hover/);
});

// B10: inactive tab labels read at 4.5:1 or better on the bar, light and dark.
test("bottom tab labels use the readable soft text colour", () => {
  expect(readFileSync(join(SRC, "app/Shell.css"), "utf8")).toMatch(/\.shell-tabs a,\r?\n\.shell-tabs > button \{[^}]*color: var\(--text-soft\);/);
});

describe("#80 owner dashboard polish", () => {
  const css = () => readFileSync(join(SRC, "screens/Dashboard.css"), "utf8");
  test("every bar track is the same length: the value column has a fixed width", () => {
    expect(css()).toMatch(/\.dash-bars strong \{[^}]*min-width: 9ch[^}]*text-align: right/);
  });
  test("long item names wrap instead of clipping mid-word", () => {
    const label = /\.dash-bar-label \{([^}]*)\}/.exec(css())?.[1] ?? "";
    expect(label).not.toMatch(/nowrap|ellipsis/);
    expect(label).toMatch(/overflow-wrap: anywhere/);
  });
  test("the owner dashboard fills the main area", () => {
    expect(css()).toMatch(/\.dash\.is-owner \{[^}]*max-width: none/);
  });
});
