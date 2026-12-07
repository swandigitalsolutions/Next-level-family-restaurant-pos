/**
 * Live table state on every till and tablet: refetch on the server's
 * "tables.changed" signal, on reconnect, when the screen comes back into view,
 * and every 15 s while visible as a safety net.
 */
import { test, expect, vi, afterEach } from "vitest";
import { renderHook } from "@testing-library/react";

const rt = vi.hoisted(() => ({ calls: [] as Array<{ fn: () => void; types?: string[] }> }));
vi.mock("./session", () => ({ useRealtime: (fn: () => void, types?: string[]) => { rt.calls.push({ fn, types }); } }));

import { useTableSync } from "./useTableSync";
import { RESYNC_EVENT } from "./realtime";

afterEach(() => vi.useRealTimers());

test("refetches on tables.changed, on reconnect, on coming back into view, and every 15 s", () => {
  vi.useFakeTimers();
  const reload = vi.fn();
  renderHook(() => useTableSync(reload));
  const last = rt.calls[rt.calls.length - 1];
  expect(last.types).toEqual(expect.arrayContaining(["tables.changed", RESYNC_EVENT]));
  // #21: a burst of signals (a settle touches several tables) is one refetch, ~500 ms later.
  for (let i = 0; i < 5; i++) last.fn();
  expect(reload).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(reload).toHaveBeenCalledTimes(1);
  reload.mockClear();
  vi.advanceTimersByTime(14_500);
  expect(reload).toHaveBeenCalledTimes(1);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reload).toHaveBeenCalledTimes(2);
});

/* #41: the catalog is kept live the same way, on "menu.changed". */
test("useMenuSync refetches the catalog on menu.changed, debounced", async () => {
  vi.useFakeTimers();
  const { useMenuSync } = await import("./useTableSync");
  const reload = vi.fn();
  renderHook(() => useMenuSync(reload));
  const last = rt.calls[rt.calls.length - 1];
  expect(last.types).toEqual(expect.arrayContaining(["menu.changed", RESYNC_EVENT]));
  last.fn(); last.fn();
  vi.advanceTimersByTime(500);
  expect(reload).toHaveBeenCalledTimes(1);
});
