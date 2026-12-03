/**
 * A field's hint or error must DESCRIBE the control, not become part of its
 * name: "Note for Chicken Tikka" is read as the label, and "Optional, up to
 * 140 characters" as its description (manager's FEAT-W review N3, as T-10 did
 * for the password field).
 */
import { test, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Field, Input } from "./ui";

test("the hint is the input's description, not part of its name", () => {
  render(
    <Field label="Note for Chicken Tikka" hint="Optional, up to 140 characters">
      <Input />
    </Field>,
  );
  const input = screen.getByRole("textbox", { name: "Note for Chicken Tikka" });
  expect(input).toHaveAccessibleDescription("Optional, up to 140 characters");
  expect(input).not.toHaveAttribute("aria-invalid");
});

test("an error describes the input and marks it invalid", () => {
  render(
    <Field label="Reason" error="A reason is required." hint="never shown with an error">
      <Input />
    </Field>,
  );
  const input = screen.getByRole("textbox", { name: "Reason" });
  expect(input).toHaveAccessibleDescription("A reason is required.");
  expect(input).toHaveAttribute("aria-invalid", "true");
});

test("clicking the label still focuses the input", async () => {
  render(
    <Field label="Search the menu">
      <Input />
    </Field>,
  );
  await userEvent.click(screen.getByText("Search the menu"));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Search the menu" }));
});
