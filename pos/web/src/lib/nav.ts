/**
 * Which role may open which screen, and where each role lands after login.
 *
 * Ported from the POS's own page-gate.js so the React app gates exactly as the
 * previous front-end did. This is convenience and wayfinding only — the server
 * enforces the same matrix on every request (lib/authz.ts), so hiding a tab
 * here is never the thing standing between a cook and the audit log.
 */
import type { Role } from "./types";
import type { IconName } from "../components/Icon";
import { FEATURES } from "./features";

export interface NavItem {
  path: string;
  label: string;
  /** Short label for the bottom tab bar on a phone. */
  short: string;
  roles: Role[];
  icon: IconName;
}

/** Legacy role names still present in older data. */
export function normalizeRole(raw: string | null | undefined): Role | null {
  const r = String(raw ?? "").trim().toLowerCase();
  const aliased = r === "staff" ? "billing" : r === "cafe" ? "cafe_billing" : r;
  const valid: Role[] = ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing", "waiter"];
  return valid.includes(aliased as Role) ? (aliased as Role) : null;
}

const ALL_OPS: Role[] = ["admin", "manager", "billing"];

/* Every screen the app knows about. Entries whose feature is switched off are
   filtered out below rather than deleted, so phase 2 is a flag flip. */
const ALL_NAV: NavItem[] = [
  { path: "/dashboard", label: "Dashboard", short: "Home", icon: "dashboard", roles: ["admin", "manager", "owner", "billing"] },
  // #76: bills a manager settled to the owner's account (not charged). Second, so
  // it stays in the owner's phone tab bar where its unread badge is seen.
  { path: "/owner-account", label: "Owner's account", short: "Account", icon: "wallet", roles: ["owner"] },
  { path: "/billing", label: "Food billing", short: "Food", icon: "food", roles: ALL_OPS },
  { path: "/alcohol", label: "Bar billing", short: "Bar", icon: "bar", roles: ALL_OPS },
  { path: "/cafe", label: "Cafe billing", short: "Cafe", icon: "cafe", roles: ["admin", "manager", "cafe_billing"] },
  { path: "/qr-orders", label: "QR orders", short: "QR", icon: "qr", roles: ALL_OPS },
  { path: "/website-orders", label: "Website orders", short: "Web", icon: "globe", roles: ALL_OPS },
  { path: "/kitchen", label: "Kitchen", short: "Kitchen", icon: "kitchen", roles: ["admin", "manager", "kitchen"] },
  { path: "/orders", label: "Bill history", short: "Bills", icon: "receipt", roles: [...ALL_OPS, "owner"] },
  { path: "/menu", label: "Menu", short: "Menu", icon: "menu", roles: ["admin", "manager"] },
  { path: "/tables", label: "Tables & QR", short: "Tables", icon: "tables", roles: ["admin", "manager"] },
  // The owner's Staff is view-only (isReadOnly; the server allows it the list alone).
  { path: "/staff", label: "Staff", short: "Staff", icon: "staff", roles: ["admin", "owner"] },
  { path: "/audit", label: "Audit log", short: "Audit", icon: "audit", roles: ["admin", "owner"] },
  { path: "/reports", label: "Reports", short: "Reports", icon: "receipt", roles: ["admin", "manager", "owner"] },
  { path: "/waiter-activity", label: "Waiter activity", short: "Waiters", icon: "staff", roles: ["admin", "manager"] },
  // The waiter tablet. Waiter only: no other role places waiter orders, and a
  // waiter reaches no other screen (the server refuses every other action).
  { path: "/waiter", label: "My tables", short: "Tables", icon: "tables", roles: ["waiter"] },
];

/** Paths belonging to a feature that is not in service. */
const DISABLED_PATHS: string[] = [...(FEATURES.websiteOrders ? [] : ["/website-orders"])];

export const NAV: NavItem[] = ALL_NAV.filter((item) => !DISABLED_PATHS.includes(item.path));

/**
 * Is this path switched off by a feature flag, as opposed to merely not
 * permitted for this role? `canAccess` cannot tell the two apart — a filtered
 * NAV makes an off path look like an unknown one, which it lets through — so
 * the router asks this directly.
 */
export function isDisabled(path: string): boolean {
  return DISABLED_PATHS.some((p) => path === p || path.startsWith(p + "/"));
}

/** The screen a role lands on after signing in. */
export const HOME: Record<Role, string> = {
  admin: "/dashboard",
  manager: "/dashboard",
  owner: "/dashboard",
  billing: "/dashboard",
  kitchen: "/kitchen",
  cafe_billing: "/cafe",
  waiter: "/waiter",
};

/** M6: `hasBar` false (nothing active on the bar) drops the Bar till. */
export function navFor(role: Role, hasBar = true): NavItem[] {
  return NAV.filter((item) => item.roles.includes(role) && (hasBar || item.path !== "/alcohol"));
}

export function canAccess(role: Role | null, path: string, hasBar = true): boolean {
  if (!role) return false;
  if (!hasBar && (path === "/alcohol" || path.startsWith("/alcohol/"))) return false; // B7, as navFor
  // A switched-off screen is closed to everyone, including admins. Checked
  // before the lookup below, which would otherwise treat a filtered-out path
  // as "not a gated screen" and wave it through.
  if (isDisabled(path)) return false;
  const item = NAV.find((n) => path === n.path || path.startsWith(n.path + "/"));
  if (!item) return true; // not a gated screen (e.g. /settings)
  return item.roles.includes(role);
}

/**
 * The owner may look at everything they can reach, but may not change a single
 * thing. Screens ask this before rendering any control that writes.
 */
export function isReadOnly(role: Role | null): boolean {
  return role === "owner";
}

/**
 * The phone's bottom tab bar (T-09). It holds at most `slots` tabs: with more
 * sections than that (the admin has 11), the first `slots − 1` stay on the bar
 * and the rest move behind a "More" tab, instead of running off a 360px screen
 * in a strip with nothing to show it scrolls. `moreActive` marks More as the
 * current tab while one of its sections is open.
 */
export function tabsFor(items: NavItem[], pathname: string, slots = 5): { primary: NavItem[]; more: NavItem[]; moreActive: boolean } {
  if (items.length <= slots) return { primary: items, more: [], moreActive: false };
  const primary = items.slice(0, slots - 1);
  const more = items.slice(slots - 1);
  return { primary, more, moreActive: more.some((i) => pathname === i.path || pathname.startsWith(i.path + "/")) };
}
