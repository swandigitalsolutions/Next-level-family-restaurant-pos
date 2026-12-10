/** A6: signed out by the server, the login says so. Whether a bill is kept is
 *  told only to its own cashier, after sign-in (A6-b): the login does not know who. */
import { test, expect, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return { ...actual, useSession: () => ({ signIn: vi.fn() }) };
});
import { LoginScreen } from "./Login";
import { SIGNED_OUT_KEY } from "../lib/session";

afterEach(() => { sessionStorage.clear(); localStorage.clear(); });

test("after the server ended the session, the login says so without naming anyone's bill", () => {
  sessionStorage.setItem(SIGNED_OUT_KEY, "1");
  localStorage.setItem("nlpos.draft.u1.FOOD", "{}");
  render(<LoginScreen />);
  expect(screen.getByRole("status")).toHaveTextContent(/^You were signed out\. Sign in to continue\.$/);
});

test("a plain visit to the login shows no such note", () => {
  render(<LoginScreen />);
  expect(screen.queryByRole("status")).toBeNull();
});
