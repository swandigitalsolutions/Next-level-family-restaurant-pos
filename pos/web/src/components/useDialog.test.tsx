import { test, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { useDialog } from "./useDialog";

function Host({ onClose }: { onClose: () => void }) {
  const ref = useDialog(true, onClose);
  return <div ref={ref} role="dialog" tabIndex={-1} />;
}

/* #67: the first key press unlocks audio and re-renders the app while the
   Escape is still being dispatched. The Escape listener was re-attached on
   every render (onClose is new each time), and a listener removed mid-dispatch
   is skipped by the browser, so the first Escape did nothing. It must stay put
   across renders and still call the latest onClose. */
test("the Escape listener survives re-renders and calls the latest onClose", () => {
  const add = vi.spyOn(window, "addEventListener");
  const keydowns = () => add.mock.calls.filter((c) => c[0] === "keydown").length;
  const { rerender } = render(<Host onClose={() => {}} />);
  const before = keydowns();
  const latest = vi.fn();
  rerender(<Host onClose={latest} />);
  expect(keydowns()).toBe(before);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(latest).toHaveBeenCalledTimes(1);
  add.mockRestore();
});
