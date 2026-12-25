/**
 * Shared constants for the POS Cloud Functions.
 * Ported from backend/app.py + backend/database.py so behaviour stays identical.
 */

/** Deploy region — Mumbai. Firestore location should match (asia-south1). */
export const REGION = "asia-south1";

/** Restaurant local timezone for "today" / hourly rollups (backend/database.py LOCAL_TZ). */
export const RESTAURANT_TZ = process.env.RESTAURANT_TZ || "Asia/Kolkata";

/** #54: a setting that is unset is its default; one that is set but invalid is
 * logged loudly and also the default, never NaN (which would switch a check
 * off) and never a crash (which would take the tills down). */
export function envNumber(name: string, raw: string | undefined, def: number, ok: (n: number) => boolean): number {
  if (raw === undefined) return def;
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (Number.isFinite(n) && ok(n)) return n;
  console.error(`CONFIG ERROR: ${name}=${JSON.stringify(raw)} is not valid; using ${def}.`);
  return def;
}
export function envFlag(name: string, raw: string | undefined, def: boolean): boolean {
  if (raw === undefined) return def;
  if (/^(true|false)$/i.test(raw.trim())) return raw.trim().toLowerCase() === "true";
  console.error(`CONFIG ERROR: ${name}=${JSON.stringify(raw)} is not true or false; using ${def}.`);
  return def;
}

/** #52: the business day ends at this hour, restaurant time (0-23); the day close runs after it. */
export const DAY_CLOSE_HOUR = envNumber("DAY_CLOSE_HOUR", process.env.DAY_CLOSE_HOUR, 4, (n) => Number.isInteger(n) && n >= 0 && n <= 23);

/** Shown on the customer QR menu + printed bills (backend/app.py RESTAURANT_NAME). */
export const RESTAURANT_NAME =
  process.env.RESTAURANT_NAME || "Next Level Family Restaurant";

/**
 * The 7 application roles.
 *   admin        — everything (incl. staff/role/password management)
 *   owner        — dashboard + audit log, strictly view-only
 *   manager      — all operations + catalog/table CRUD + reports; NOT staff mgmt, NOT audit log
 *   billing      — food/bar billing, table sessions, QR + Website order boards, receipts
 *   kitchen      — the kitchen screen only (accepted tickets)
 *   cafe_billing — the outside-cafe till only
 *   waiter       — the waiter tablet only: places table orders, sees its own
 * Claims/records are stored lowercase. `staff`→`billing` and `cafe`→`cafe_billing`
 * are accepted as legacy aliases (normalised at every boundary).
 */
export const VALID_ROLES = ["admin", "manager", "owner", "billing", "kitchen", "cafe_billing", "waiter"] as const;
export type Role = (typeof VALID_ROLES)[number];

/** Carried-over accounts / claims that used an old name. */
export const LEGACY_ROLE_ALIASES: Record<string, Role> = { staff: "billing", cafe: "cafe_billing" };

/** Map any stored/claimed role string through the alias table; unknowns pass through. */
export function normalizeRole(r: unknown): string {
  const s = String(r ?? "").trim().toLowerCase();
  return LEGACY_ROLE_ALIASES[s] ?? s;
}

/** Menu / catalog / table + QR-token management. */
export const MANAGE_ROLES: Role[] = ["admin", "manager"];
/** Restaurant billing + table sessions + QR orders board + Website orders board. */
export const BILLING_ROLES: Role[] = ["admin", "manager", "billing"];
/** Outside-cafe billing page. */
export const CAFE_ROLES: Role[] = ["admin", "manager", "cafe_billing"];
/** Kitchen screen (accepted tickets). */
export const KITCHEN_ROLES: Role[] = ["admin", "manager", "kitchen"];
/** The waiter tablet: place, list, resubmit and cancel its OWN orders. A waiter
 * is in no other role list, so every other callable answers it 403. */
export const WAITER_ROLES: Role[] = ["waiter"];
/** Read-only support view of the waiter screens (tables, menu). */
export const WAITER_SUPPORT_ROLES: Role[] = ["waiter", "manager", "admin"];
/** Waiter activity report: admin and manager (#20: the owner has no such screen) - never the general audit log. */
export const WAITER_ACTIVITY_ROLES: Role[] = ["admin", "manager"];
/** Waiter order limits (security R8/R11). */
export const MAX_WAITER_ORDER_NOTE = 300;
export const MAX_REASON = 300;
export const WAITER_ORDERS_PER_MINUTE = 30;

/** Reports (GST, day-end): read-only, so the owner sees them too. */
export const REPORT_ROLES: Role[] = ["admin", "manager", "owner"];

/** #75: minutes a QR order may wait unaccepted at billing before the manager is called. */
export const escalateMin = (raw: string | undefined) =>
  envNumber("ORDER_ESCALATE_MIN", raw, 5, (n) => Number.isInteger(n) && n >= 1 && n <= 120); // #75-a
export const ORDER_ESCALATE_MIN = escalateMin(process.env.ORDER_ESCALATE_MIN);
/** Audit log read — admin + owner ONLY (manager is deliberately excluded). */
export const AUDIT_ROLES: Role[] = ["admin", "owner"];
/** Dashboard (sales figures) — the roles the web nav shows it to. The kitchen
 * never sees money; the cafe till has its own screen. */
export const DASHBOARD_ROLES: Role[] = ["admin", "manager", "owner", "billing"];
/** Any operational (non-owner) login — used for catalog/name reads. */
export const OPS_ROLES: Role[] = ["admin", "manager", "billing", "cafe_billing", "kitchen"];
/** Catalog ITEM reads carry prices and tax rates: the roles that sell or edit
 * the menu only. The kitchen never receives money (README rule 4), and its
 * screen reads tickets, not the catalog. */
export const CATALOG_READ_ROLES: Role[] = ["admin", "manager", "billing", "cafe_billing"];

/** Catalog sales channel — the explicit "which till sells this" field on every
 * catalog + category doc. RESTAURANT = food/alcohol; OUTSIDE_CAFE = the cafe till. */
export type SalesChannel = "RESTAURANT" | "OUTSIDE_CAFE";
export function salesChannelForKind(kind: unknown): SalesChannel {
  return String(kind).toLowerCase() === "cafe" ? "OUTSIDE_CAFE" : "RESTAURANT";
}
/** Seeded on first setup so the cafe till has somewhere to file items. */
export const DEFAULT_CAFE_CATEGORIES = [
  "Tea", "Coffee", "Ice Creams", "Water Bottles", "Cool Drinks", "Juices", "Other",
] as const;

/** QR order status machine (backend/app.py QR_STATUSES). */
export const QR_STATUSES = [
  "NEW",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "SERVED",
  "CANCELLED",
] as const;
export type QrStatus = (typeof QR_STATUSES)[number];

/** Legal forward transitions (backend/frontend qr-orders.js NEXT_STATUS) + cancel. */
export const QR_NEXT_STATUS: Record<string, QrStatus> = {
  NEW: "ACCEPTED",
  ACCEPTED: "PREPARING",
  PREPARING: "READY",
  READY: "SERVED",
};

/** One legal step forward, or a cancel from any non-terminal state. Mirrors
 * firestore.rules legalQrTransition(). */
export function legalQrTransition(from: string, to: string): boolean {
  if (QR_NEXT_STATUS[from] === to) return true;
  return to === "CANCELLED" && ["NEW", "ACCEPTED", "PREPARING", "READY"].includes(from);
}

/** backend/app.py MAX_QR_LINE_QTY. */
export const MAX_QR_LINE_QTY = 50;

/** Most distinct lines one public QR order may carry (backend/app.py
 * MAX_QR_LINES). Far above a real table's order; it exists so the one
 * unauthenticated write route cannot be used to make the server do unbounded
 * work per request. */
export const MAX_QR_LINES = 40;

/** Most rows one CSV export may render. A Lambda response is hard-capped at
 * 6MB by API Gateway, and the whole file is built in memory first, so an
 * unbounded "export everything" fails with an opaque platform error once the
 * restaurant has enough history. Bounded, it fails with a sentence the owner
 * can act on. */
export const EXPORT_MAX_ROWS = Number(process.env.EXPORT_MAX_ROWS || 20000);

/** Safety caps for counter/session billing (fat-finger + doc-size protection).
 * The caller is an authenticated cashier, so these are sanity limits, not a
 * trust boundary. */
export const MAX_BILL_LINE_QTY = 999;
export const MAX_BILL_LINES = 200;

/** #50: the most a till (not a manager or admin) may discount, in % of the bill before tax. */
export const MAX_TILL_DISCOUNT_PCT = envNumber("MAX_TILL_DISCOUNT_PCT", process.env.MAX_TILL_DISCOUNT_PCT, 20, (n) => n >= 0 && n <= 100);

/** 25 Dec 2026: the flat "AC Hall Charges" a food bill carries when the cashier
 *  turns AC Hall on. The till only says on/off; the amount is the server's. */
export const AC_HALL_CHARGE = 15;
/** The most "Packing Charges" one food bill may carry, in rupees. */
export const MAX_PACKING_CHARGE = 2000;

/** #13: the printed KOT shows rates and amounts (the owner's choice); the kitchen SCREEN never does. */
export const KOT = { showPrices: envFlag("KOT_SHOW_PRICES", process.env.KOT_SHOW_PRICES, true) };

/** Bill-number counters + prefixes (backend/database.py _seed + next_bill_number). */
export const COUNTERS = {
  foodBill: { doc: "foodBill", prefix: "FOOD" },
  alcoholBill: { doc: "alcoholBill", prefix: "ALC" },
  cafeBill: { doc: "cafeBill", prefix: "CAFE" },
  qrOrder: { doc: "qrOrder", prefix: "QR" },
  websiteOrder: { doc: "websiteOrder", prefix: "WEB" },
} as const;

/** Catalog kinds. `cafe` = the outside-cafe menu (tea/coffee/ice cream/bottled
 * drinks); billed on its own CAFE-xxxxx series, no tax, no brand/bottle. */
export const CATALOG_KINDS = ["food", "alcohol", "cafe"] as const;
export type CatalogKind = (typeof CATALOG_KINDS)[number];

/** Kitchen ticket lifecycle (billing "accepts" an order -> QUEUED). */
export const KITCHEN_TICKET_STATUSES = ["QUEUED", "PREPARING", "READY", "DONE"] as const;
export type KitchenTicketStatus = (typeof KITCHEN_TICKET_STATUSES)[number];
const KITCHEN_TICKET_NEXT: Record<string, KitchenTicketStatus> = {
  QUEUED: "PREPARING",
  PREPARING: "READY",
  READY: "DONE",
};
export function legalKitchenTicketTransition(from: string, to: string): boolean {
  if (KITCHEN_TICKET_NEXT[from] === to) return true;
  // allow jumping straight QUEUED/PREPARING -> READY, and any -> DONE
  if (to === "READY" && ["QUEUED", "PREPARING"].includes(from)) return true;
  if (to === "DONE" && ["QUEUED", "PREPARING", "READY"].includes(from)) return true;
  return false;
}

/** Website pre-order channel (Phase 4b). Two separate state machines, exactly
 * as specified by the Website team's contract (see WEBSITE-INTEGRATION.md). */
export const WEBSITE_ORDER_STATUSES = [
  "PENDING_PAYMENT",
  "CONFIRMED",
  "PREPARING",
  "READY",
  "COMPLETED",
  "CANCELLED",
  "PAYMENT_FAILED",
] as const;
export type WebsiteOrderStatus = (typeof WEBSITE_ORDER_STATUSES)[number];

export const WEBSITE_PAYMENT_STATUSES = ["UNPAID", "ADVANCE_PAID", "FAILED", "REFUNDED"] as const;
export type WebsitePaymentStatus = (typeof WEBSITE_PAYMENT_STATUSES)[number];

const WEBSITE_ORDER_NEXT: Record<string, WebsiteOrderStatus> = {
  CONFIRMED: "PREPARING",
  PREPARING: "READY",
};
/** Staff may step status one place forward (CONFIRMED→PREPARING→READY) or CANCEL a
 * live order. PENDING_PAYMENT→CONFIRMED / →PAYMENT_FAILED happen ONLY in the
 * Razorpay webhook; COMPLETED happens ONLY in settleWebsiteOrder. */
export function legalWebsiteOrderTransition(from: string, to: string): boolean {
  if (WEBSITE_ORDER_NEXT[from] === to) return true;
  return to === "CANCELLED" && ["CONFIRMED", "PREPARING", "READY"].includes(from);
}

/** Advance = half the total (goods + tax), rounded to whole paise. */
export const ADVANCE_RATE = 0.5;

/* Login throttle limits: see lib/loginGuard.ts LOGIN_GUARD_RULES. */

