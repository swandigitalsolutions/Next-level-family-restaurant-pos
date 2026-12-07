/**
 * #8: on a phone the bottom tab bar is fixed over the bottom of the screen. A
 * role with one section (the waiter) has nowhere to go with it, and it covered
 * the waiter's "Review order" bar. One section: no tab bar, no space kept for it.
 */
import { test, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { sessionUser } from "../test/render";
import type { Role } from "../lib/types";

const who = vi.hoisted(() => ({ role: "waiter" as string }));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return {
    ...actual,
    useRealtime: () => {},
    useSession: () => ({ user: sessionUser(who.role as Role), role: who.role, connection: "connected", signOut: () => {} }),
  };
});

import { Shell } from "./Shell";
import { ThemeProvider } from "../lib/theme";

const renderAt = (role: Role, path: string) => {
  who.role = role;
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

test("a role with several sections keeps its tab bar", () => {
  const { container } = renderAt("billing", "/dashboard");
  expect(container.querySelector(".shell-tabs")).toBeTruthy();
});
