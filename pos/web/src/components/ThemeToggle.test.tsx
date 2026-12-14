/** B16: the first tap flips the theme on screen, even if the screen re-renders mid-tap. */
import { test, expect, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ThemeProvider } from "../lib/theme";
import { ThemeToggle } from "./ThemeToggle";

test("B16 a tap during a re-render stays: the long-press timer is still cancelled", () => {
  vi.useFakeTimers();
  try {
    const ui = (n: number) => <ThemeProvider><ThemeToggle /><i>{n}</i></ThemeProvider>;
    const { rerender } = render(ui(0));
    const sw = screen.getByRole("switch", { name: "Dark mode" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    fireEvent.pointerDown(sw);
    rerender(ui(1)); // the screen's data arrives mid-tap
    fireEvent.pointerUp(sw);
    fireEvent.click(sw);
    act(() => { vi.advanceTimersByTime(1000); }); // past the 600ms long-press
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  } finally {
    vi.useRealTimers();
  }
});
