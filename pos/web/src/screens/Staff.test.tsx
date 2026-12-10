/**
 * Staff management. The thing that must not be got wrong: the role picker has
 * to tell a restaurant owner, in plain words, what each role can and cannot
 * do — and deactivation must say their history is kept and it can be undone.
 */
import { describe, test, expect, beforeEach, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderScreen, makeCallable, sessionUser } from "../test/render";
import type { Staff } from "../lib/types";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
const signedIn = vi.hoisted(() => ({ role: "admin" as "admin" | "owner" }));
vi.mock("../lib/api", () => ({
  callable: (...args: unknown[]) => callable.fn(...args),
  getToken: () => "t",
  me: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  ApiError: class extends Error {},
}));
vi.mock("../lib/session", async () => {
  const actual = await vi.importActual<typeof import("../lib/session")>("../lib/session");
  return {
    ...actual,
    useSession: () => ({
      user: sessionUser(signedIn.role),
      role: signedIn.role,
      connection: "connected",
      loading: false,
      signIn: vi.fn(),
      signOut: vi.fn(),
      refresh: vi.fn(),
    }),
    useRealtime: () => {},
  };
});

import { StaffScreen } from "./Staff";

const member = (over: Partial<Staff> = {}): Staff => ({
  // The real staffAdmin.listStaff returns `id`, not `uid`. Getting this wrong
  // in the mock is what let a broken screen pass its own tests.
  id: "u_1",
  username: "reception1",
  full_name: "Anita",
  phone: "9000000000",
  role: "billing",
  status: "active",
  ...over,
});

beforeEach(() => {
  signedIn.role = "admin";
  callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member()] } });
});

describe("the owner's view", () => {
  test("lists name, username, role and active/inactive, with no add, edit, password or deactivate control", async () => {
    signedIn.role = "owner";
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member(), member({ id: "u_2", username: "cook1", full_name: "Ravi", role: "kitchen", status: "inactive" })] } });
    renderScreen(<StaffScreen />);
    expect(await screen.findByText("Anita")).toBeInTheDocument();
    expect(screen.getByText("@cook1")).toBeInTheDocument();
    expect(screen.getByText("Reception / billing")).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByText("Deactivated")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("staff list", () => {
  test("shows each person, their username and their role", async () => {
    renderScreen(<StaffScreen />);
    expect(await screen.findByText("Anita")).toBeInTheDocument();
    expect(screen.getByText("@reception1")).toBeInTheDocument();
    expect(screen.getByText("Reception / billing")).toBeInTheDocument();
  });

  // #74 W3: no website orders here, so the billing role is not described with them.
  test("the billing role reads as the QR orders board, with no website orders", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));
    expect(await screen.findByText(/and the QR orders board\./)).toBeInTheDocument();
    expect(screen.queryByText(/website/i)).toBeNull();
  });

  test("a deactivated account is marked, not hidden", async () => {
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member({ status: "inactive" })] } });
    renderScreen(<StaffScreen />);
    expect(await screen.findByText("Deactivated")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reactivate/i })).toBeInTheDocument();
  });

  test("an admin cannot deactivate their own account and lock themselves out", async () => {
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member({ id: "u_admin", username: "admin", role: "admin" })] } });
    renderScreen(<StaffScreen />);
    await screen.findByText("You");
    expect(screen.getByRole("button", { name: /deactivate/i })).toBeDisabled();
  });
});

describe("the role picker", () => {
  test("every role is offered, described in plain words", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));

    for (const title of ["Admin", "Manager", "Owner", "Reception / billing", "Kitchen", "Cafe billing"]) {
      expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    }
    expect(screen.getByText(/never sees prices, bills, or any money at all/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot bill, settle, or change anything at all/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot manage staff accounts or read the audit log/i)).toBeInTheDocument();
  });

  test("says a role change takes effect immediately, with no re-login", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));
    expect(screen.getByText(/takes effect on their very next tap/i)).toBeInTheDocument();
  });

  test("creating an account sends the chosen role and password", async () => {
    const spy = makeCallable({ "staffAdmin.listStaff": { staff: [member()] }, "staffAdmin.createStaff": { id: "u_2" } });
    callable.fn = spy;

    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));

    await userEvent.type(screen.getByLabelText(/full name/i), "Suresh");
    await userEvent.type(screen.getByLabelText(/username/i), "cook1");
    await userEvent.type(screen.getByLabelText(/^password/i), "Kitchen#2026");
    await userEvent.click(screen.getByText("Kitchen").closest("label")!);
    await userEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        "staffAdmin",
        "createStaff",
        expect.objectContaining({ username: "cook1", full_name: "Suresh", role: "kitchen", password: "Kitchen#2026" }),
      ),
    );
  });

  test("a refusal is shown inside the open sheet, where the admin is looking", async () => {
    callable.fn = makeCallable({
      "staffAdmin.listStaff": { staff: [member()] },
      "staffAdmin.createStaff": () => {
        throw new Error("Password must be at least 8 characters");
      },
    });
    // jsdom has no scrollIntoView.
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));
    await userEvent.type(screen.getByLabelText(/full name/i), "Suresh");
    await userEvent.type(screen.getByLabelText(/username/i), "cook1");
    await userEvent.type(screen.getByLabelText(/^password/i), "short");
    await userEvent.click(screen.getByRole("button", { name: /^save$/i }));

    const dialog = screen.getByRole("dialog");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Password must be at least 8 characters");
    // Scrolled to: on a phone the admin is at the bottom of the sheet, by Save.
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    // Once only: not repeated on the page behind the sheet as well.
    expect(screen.getAllByText("Password must be at least 8 characters")).toHaveLength(1);

    // Closing the sheet takes the stale refusal with it.
    await userEvent.click(within(dialog).getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByText("Password must be at least 8 characters")).not.toBeInTheDocument();
  });

  test("the password field says how long a password must be", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));
    expect(screen.getByText(/at least 8 characters/i)).toBeInTheDocument();
  });

  test("a new account cannot be saved without a password", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));
    await userEvent.type(screen.getByLabelText(/username/i), "cook1");
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
  });

  test("a username cannot be changed once the account exists", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
    expect(screen.getByLabelText(/username/i)).toBeDisabled();
  });
});

describe("passwords", () => {
  test("resetting a password sends only the new password", async () => {
    const spy = makeCallable({ "staffAdmin.listStaff": { staff: [member()] }, "staffAdmin.updateStaff": { ok: true } });
    callable.fn = spy;

    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /^password$/i }));
    await userEvent.type(screen.getByLabelText(/new password/i, { selector: "input" }), "Fresh#2026");
    await userEvent.click(screen.getByRole("button", { name: /set password/i }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("staffAdmin", "updateStaff", { uid: "u_1", password: "Fresh#2026" }),
    );
  });

  test("makes clear nobody is emailed — the manager tells them directly", async () => {
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /^password$/i }));
    expect(screen.getByText(/nobody is emailed/i)).toBeInTheDocument();
  });
});

/* FEAT-W (W-HP-01, W-UI-04): the admin creates a waiter from the Staff screen. */
describe("the waiter role", () => {
  test("is in the role picker, says what it can and cannot do, and is sent as 'waiter'", async () => {
    const spy = makeCallable({ "staffAdmin.listStaff": { staff: [member()] }, "staffAdmin.createStaff": { id: "u_w" } });
    callable.fn = spy;
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: /add a staff member/i }));
    expect(screen.getByText(/Takes table orders on the waiter tablet/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/full name/i), "Waiter One");
    await userEvent.type(screen.getByLabelText(/username/i), "waiter1");
    await userEvent.type(screen.getByLabelText(/^password/i), "Waiter#2026a");
    await userEvent.click(screen.getByText("Waiter").closest("label")!);
    await userEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("staffAdmin", "createStaff", expect.objectContaining({ username: "waiter1", role: "waiter" })),
    );
  });

  test("a waiter in the staff list is labelled Waiter", async () => {
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member({ id: "u_w", username: "waiter1", role: "waiter" })] } });
    renderScreen(<StaffScreen />);
    expect(await screen.findByText("Waiter")).toBeInTheDocument();
  });
});

/* #7: an account with no history can be deleted; one with history is refused
   by the server (deactivate instead) and the refusal is shown in the sheet. */
describe("deleting an account", () => {
  test("asks first, then deletes and says so", async () => {
    const del = vi.fn(() => ({ message: "Staff account deleted" }));
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member()] }, "staffAdmin.deleteStaff": del });
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(/only an account with no bills, orders or audit entries/i)).toBeInTheDocument();
    expect(del).not.toHaveBeenCalled();
    await userEvent.click(within(sheet).getByRole("button", { name: "Delete account" }));
    expect(del).toHaveBeenCalledWith({ uid: "u_1" });
    expect(await screen.findByText(/reception1 was deleted/i)).toBeInTheDocument();
  });

  test("a refusal (the account has history) is shown in the sheet", async () => {
    callable.fn = makeCallable({
      "staffAdmin.listStaff": { staff: [member()] },
      "staffAdmin.deleteStaff": () => { throw new Error("This account has history (bills, orders or audit entries). Deactivate it instead."); },
    });
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const sheet = await screen.findByRole("dialog");
    await userEvent.click(within(sheet).getByRole("button", { name: "Delete account" }));
    expect(await within(sheet).findByText(/deactivate it instead/i)).toBeInTheDocument();
  });

  test("there is no Delete on your own account", async () => {
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member({ id: "u_admin", username: "admin", role: "admin" })] } });
    renderScreen(<StaffScreen />);
    await screen.findByText("You");
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });
});

/* #62: Deactivate asks in the app's own sheet, as Delete does, never the
   browser's confirm(); the wording says what happens and that it can be undone. */
describe("deactivating an account", () => {
  test("asks in a sheet, then deactivates", async () => {
    const native = vi.spyOn(window, "confirm");
    const off = vi.fn(() => ({ message: "Staff account deactivated" }));
    callable.fn = makeCallable({ "staffAdmin.listStaff": { staff: [member()] }, "staffAdmin.deactivateStaff": off });
    renderScreen(<StaffScreen />);
    await userEvent.click(await screen.findByRole("button", { name: "Deactivate" }));
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(/can't sign in; their history is kept\. you can reactivate later/i)).toBeInTheDocument();
    expect(off).not.toHaveBeenCalled();
    await userEvent.click(within(sheet).getByRole("button", { name: "Deactivate account" }));
    expect(off).toHaveBeenCalledWith({ uid: "u_1" });
    expect(await screen.findByText(/reception1 can no longer sign in/i)).toBeInTheDocument();
    expect(native).not.toHaveBeenCalled();
  });
});
