/**
 * #8: on a phone the bottom tab bar is fixed over the bottom of the screen. A
 * role with one section (the waiter) has nowhere to go with it, and it covered
 * the waiter's "Review order" bar. One section: no tab bar, no space kept for it.
 */
import { test, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { writeDraft, hasDraft } from "../lib/draftCart";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { sessionUser } from "../test/render";
import type { Role } from "../lib/types";

const unread = vi.hoisted(() => ({ n: 0, calls: 0 }));
vi.mock("../lib/api", async () => ({
  ...(await vi.importActual<typeof import("../lib/api")>("../lib/api")),
  callable: async (m: string, a: string) => {
    if (m === "reports" && a === "ownerAccountUnread") { unread.calls += 1; return { unread: unread.n }; }
    throw new Error(`unexpected call ${m}.${a}`);
  },
}));
const who = vi.hoisted(() => ({ role: "waiter" as string, channels: [] as string[], alarms: undefined as string[] | undefined, signOut: vi.fn() }));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return {
    ...actual,
    useRealtime: () => {},
    useSession: () => ({ user: { ...sessionUser(who.role as Role), channels: who.channels, alarms: who.alarms }, role: who.role, connection: "connected", signOut: who.signOut }),
  };
});

import { Shell } from "./Shell";
import { ThemeProvider } from "../lib/theme";

const renderAt = (role: Role, path: string, channels: string[] = []) => {
  who.role = role;
  who.channels = channels;
  return render(
    <ThemeProvider><MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<Shell />}>
          <Route path={path} element={<p>screen</p>} />
        </Route>
      </Routes>
    </MemoryRouter></ThemeProvider>,
  );
};

test("a one-section role (the waiter) gets no bottom tab bar to cover its screen", () => {
  const { container } = renderAt("waiter", "/waiter");
  expect(screen.getByText("screen")).toBeTruthy();
  expect(container.querySelector(".shell-tabs")).toBeNull();
  expect(container.querySelector(".shell")?.classList.contains("is-single")).toBe(true);
});

// V20: a phone shows the first name only; the rest of the name is a separate span the phone hides.
test("the header splits the name so a phone can show the first name only", () => {
  const { container } = renderAt("waiter", "/waiter");
  const first = container.querySelector(".shell-user-first")!.textContent!;
  expect(first).not.toMatch(/\s/);
  expect(container.querySelector(".shell-user-name")!.textContent!.startsWith(first)).toBe(true);
});

test("a role with several sections keeps its tab bar", () => {
  const { container } = renderAt("billing", "/dashboard");
  expect(container.querySelector(".shell-tabs")).toBeTruthy();
});

// #79: the bell and "Order sounds" only where the server sends a feed that rings.
test.each([
  ["owner", [], false],
  ["waiter", ["waiter"], false],
  ["billing", ["live_orders", "website_orders"], true],
  ["kitchen", ["kitchen"], true],
] as const)("%s: order sounds shown = %s", (role, channels, shown) => {
  renderAt(role as Role, "/x", [...channels]);
  expect(!!screen.queryByRole("button", { name: "Order sounds" })).toBe(shown);
});

// B9: the bell follows what may ring. Admin has none; the manager's rings for escalations only.
test.each([
  ["admin", [], [], false],
  ["manager", ["escalation", "kitchen"], ["escalation"], true],
] as const)("B9 %s: order sounds shown = %s", (role, channels, alarms, shown) => {
  who.alarms = [...alarms];
  renderAt(role as Role, "/x", [...channels]);
  expect(!!screen.queryByRole("button", { name: "Order sounds" })).toBe(shown);
  who.alarms = undefined;
});

// A6-b: signing out with a bill still on a till asks what to do with it.
test.each([
  ["Keep it", true],
  ["Discard it", false],
])("Sign out with an unsaved bill asks Keep or Discard: %s", async (choice, kept) => {
  who.signOut.mockClear();
  renderAt("billing", "/billing");
  const id = sessionUser("billing").id;
  writeDraft(`nlpos.draft.${id}.FOOD`, { lines: [1] });
  await userEvent.click(screen.getByRole("button", { expanded: false, name: /test billing/i }));
  await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(screen.getByRole("dialog", { name: /unsaved bill/i })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${choice}`) }));
  expect(who.signOut).toHaveBeenCalledTimes(1);
  expect(hasDraft(id)).toBe(kept);
  localStorage.clear();
});

// #76: the owner is told about bills settled to their account: a badge on "Owner's account".
test("#76 the owner's badge counts unread Owner's account bills; nobody else asks", async () => {
  unread.n = 2; unread.calls = 0;
  renderAt("owner", "/dashboard");
  const links = await screen.findAllByRole("link", { name: /Owner.s account\W*2\s*unread/ });
  expect(links.length).toBeGreaterThan(0);
  renderAt("manager", "/dashboard");
  expect(unread.calls).toBe(1); // the manager's shell never asked
});
