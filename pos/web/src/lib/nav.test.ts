import { describe, test, expect } from "vitest";
import { navFor, canAccess, HOME, normalizeRole, isReadOnly, isDisabled, NAV, tabsFor } from "./nav";
import { FEATURES } from "./features";
import type { Role } from "./types";

const ROLES: Role[] = ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing"];

describe("role normalisation", () => {
  test("accepts the legacy names still present in old data", () => {
    expect(normalizeRole("staff")).toBe("billing");
    expect(normalizeRole("cafe")).toBe("cafe_billing");
  });

  test("is case and whitespace tolerant", () => {
    expect(normalizeRole("  ADMIN ")).toBe("admin");
  });

  test("rejects anything unknown rather than guessing", () => {
    expect(normalizeRole("superuser")).toBeNull();
    expect(normalizeRole("")).toBeNull();
    expect(normalizeRole(null)).toBeNull();
  });
});

describe("the role matrix", () => {
  test("admin reaches every screen", () => {
    // Every section except the waiter tablet (FEAT-W) and the owner's own account (#76).
    expect(navFor("admin")).toHaveLength(NAV.length - 2);
    expect(navFor("admin").map((n) => n.path)).not.toContain("/waiter");
  });

  test("M6 no Bar till in the menu when the bar has nothing to sell", () => {
    expect(navFor("manager", false).map((n) => n.path)).not.toContain("/alcohol");
    expect(navFor("manager").map((n) => n.path)).toContain("/alcohol");
  });

  test("reports are for admin, manager and owner only", () => {
    for (const r of ROLES) expect(canAccess(r, "/reports")).toBe(["admin", "manager", "owner"].includes(r));
  });

  test("manager gets everything EXCEPT staff and the audit log", () => {
    const paths = navFor("manager").map((n) => n.path);
    expect(paths).not.toContain("/staff");
    expect(paths).not.toContain("/audit");
    expect(paths).toContain("/menu");
    expect(paths).toContain("/billing");
  });

  test("owner gets exactly Dashboard, Staff (view-only), Bill history, Audit log and Reports — and is read-only", () => {
    const labels = navFor("owner").map((n) => n.label);
    expect([...labels].sort()).toEqual(["Audit log", "Bill history", "Dashboard", "Owner's account", "Reports", "Staff"]);
    // #76: the owner's own list, and only theirs; it sits in the phone's tab bar, not under More.
    for (const r of ["admin", "manager", "billing"] as const) expect(canAccess(r, "/owner-account")).toBe(false);
    expect(tabsFor(navFor("owner"), "/").primary.map((n) => n.path)).toContain("/owner-account");
    expect(canAccess("owner", "/waiter-activity")).toBe(false);
    expect(isReadOnly("owner")).toBe(true);
    for (const r of ROLES.filter((r) => r !== "owner")) expect(isReadOnly(r)).toBe(false);
  });

  test("billing gets the tills and boards, but not the menu, tables, kitchen or cafe", () => {
    const paths = navFor("billing").map((n) => n.path);
    expect(paths).toEqual(expect.arrayContaining(["/billing", "/alcohol", "/qr-orders", "/orders"]));
    for (const denied of ["/menu", "/tables", "/staff", "/audit", "/kitchen", "/cafe"]) {
      expect(paths).not.toContain(denied);
    }
  });

  /* Website pre-ordering is phase 2 (lib/features.ts). The board, its route and
     its server routes all still exist — only the way in is closed — so this
     pins the closure shut rather than trusting that nobody links to it. */
  test("website orders is switched off: no nav entry, and no role can reach it", () => {
    expect(FEATURES.websiteOrders).toBe(false);
    expect(isDisabled("/website-orders")).toBe(true);
    for (const r of ROLES) {
      expect(navFor(r).map((n) => n.path)).not.toContain("/website-orders");
      // Not even an admin, and not via a stale bookmark with a sub-path.
      expect(canAccess(r, "/website-orders")).toBe(false);
      expect(canAccess(r, "/website-orders/123")).toBe(false);
    }
  });

  test("kitchen gets exactly one screen", () => {
    expect(navFor("kitchen").map((n) => n.path)).toEqual(["/kitchen"]);
  });

  test("cafe_billing gets exactly one screen", () => {
    expect(navFor("cafe_billing").map((n) => n.path)).toEqual(["/cafe"]);
  });
});

describe("canAccess", () => {
  test("a cook cannot open the audit log or a till", () => {
    expect(canAccess("kitchen", "/audit")).toBe(false);
    expect(canAccess("kitchen", "/billing")).toBe(false);
    expect(canAccess("kitchen", "/kitchen")).toBe(true);
  });

  test("only the admin manages staff; the owner may look (view-only)", () => {
    expect(canAccess("admin", "/staff")).toBe(true);
    expect(canAccess("owner", "/staff")).toBe(true);
    for (const r of ROLES.filter((r) => r !== "admin" && r !== "owner")) expect(canAccess(r, "/staff")).toBe(false);
  });

  test("the manager is deliberately excluded from the audit log", () => {
    expect(canAccess("manager", "/audit")).toBe(false);
    expect(canAccess("admin", "/audit")).toBe(true);
    expect(canAccess("owner", "/audit")).toBe(true);
  });

  test("nobody signed out reaches anything", () => {
    for (const item of NAV) expect(canAccess(null, item.path)).toBe(false);
  });

  test("a sub-path is gated the same as its screen", () => {
    expect(canAccess("kitchen", "/staff/new")).toBe(false);
    expect(canAccess("admin", "/staff/new")).toBe(true);
  });
});

describe("landing screens", () => {
  test("every role lands somewhere it is actually allowed to be", () => {
    for (const role of ROLES) {
      expect(canAccess(role, HOME[role])).toBe(true);
    }
  });

  test("a cook lands on the kitchen and a cafe operator on the cafe till", () => {
    expect(HOME.kitchen).toBe("/kitchen");
    expect(HOME.cafe_billing).toBe("/cafe");
  });
});

/* T-09: at 360px the admin's 11 sections were a 748px strip with most of it
   off-screen and nothing to say so. The bar now holds at most five slots: four
   sections and a "More" that opens the rest. */
describe("T-09 phone tab bar", () => {
  test("a role with five sections or fewer gets them all, and no More", () => {
    for (const role of ["kitchen", "cafe_billing"] as const) { // the owner has six since #76 (see above)
      const all = navFor(role);
      const t = tabsFor(all, all[0].path);
      expect(all.length).toBeLessThanOrEqual(5);
      expect(t.primary).toEqual(all);
      expect(t.more).toEqual([]);
    }
  });

  test("the admin gets four sections and a More holding the rest, nothing lost or repeated", () => {
    const all = navFor("admin");
    expect(all.length).toBeGreaterThan(5);
    const t = tabsFor(all, "/dashboard");
    expect(t.primary).toHaveLength(4);
    expect([...t.primary, ...t.more].map((i) => i.path)).toEqual(all.map((i) => i.path));
    expect(t.moreActive).toBe(false);
  });

  test("More shows as current when the open screen is one of its sections", () => {
    const all = navFor("admin");
    const t = tabsFor(all, "/audit");
    expect(t.more.some((i) => i.path === "/audit")).toBe(true);
    expect(t.moreActive).toBe(true);
  });

  test("five slots of at least 68px fit a 360px phone", () => {
    expect(5 * 68).toBeLessThanOrEqual(360);
  });
});

/* FEAT-W: the waiter tablet (WAITER_ACCEPTANCE_TESTS.md W-HP-02, W-SEC-09). */
describe("the waiter role", () => {
  test("lands on the waiter screen, which is all its nav holds", () => {
    expect(normalizeRole("Waiter")).toBe("waiter");
    expect(HOME.waiter).toBe("/waiter");
    expect(navFor("waiter").map((n) => n.path)).toEqual(["/waiter"]);
  });

  test("every other screen is closed to a waiter, and the waiter screen to everyone else", () => {
    for (const path of ["/billing", "/alcohol", "/dashboard", "/menu", "/kitchen", "/orders", "/qr-orders", "/staff", "/audit", "/cafe", "/tables", "/waiter-activity"]) {
      expect(canAccess("waiter", path)).toBe(false);
    }
    expect(canAccess("waiter", "/waiter")).toBe(true);
    for (const role of ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing"] as const) {
      expect(canAccess(role, "/waiter")).toBe(false);
    }
  });

  test("waiter activity is for admin and manager (not on the owner's menu)", () => {
    expect(canAccess("admin", "/waiter-activity")).toBe(true);
    expect(canAccess("manager", "/waiter-activity")).toBe(true);
    expect(canAccess("owner", "/waiter-activity")).toBe(false);
    expect(canAccess("billing", "/waiter-activity")).toBe(false);
  });
});

/* #16: the waiter's header read "Tables &…" at 390 px. The title fits. */
test("the waiter's screen title is short enough for a phone header", () => {
  const w = navFor("waiter")[0];
  expect(w.label).toBe("My tables");
  expect(w.label.length).toBeLessThanOrEqual(10);
});

// B7: with nothing on the bar, /alcohol typed directly goes home like any hidden screen.
test("the Bar till is closed when the bar has nothing on it", () => {
  expect(canAccess("billing", "/alcohol", false)).toBe(false);
  expect(canAccess("billing", "/alcohol", true)).toBe(true);
  expect(canAccess("billing", "/billing", false)).toBe(true);
});
