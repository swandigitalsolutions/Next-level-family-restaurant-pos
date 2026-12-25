/**
 * Counter sales the till sent but could not confirm, kept across a reload.
 *
 * Every bill carries a retry key (`client_ref`); the server returns the
 * existing bill for a repeat, so retrying is safe — as long as the key
 * survives. It used to live only in memory: send a sale, lose the reply, reload
 * the page, ring it up again, and the new key made a second bill.
 *
 * Now each sale's key and cart are written to localStorage just before the
 * bill is sent and removed once the server confirms it. After a reload the
 * till asks the server about every key it was left holding
 * (billing.findBillByClientRef): billed → it says so and forgets it; not
 * billed → the cashier restores the cart (same key, so a late-arriving
 * original still cannot double-bill) or discards it deliberately. Nothing is
 * dropped silently.
 *
 * Scope.
 *  - One record per sale, under the signed-in staff member and till type
 *    (FOOD, ALCOHOL, CAFE); localStorage is per site, so per restaurant
 *    deployment. Another cashier on the same tablet never sees them, and the
 *    server only reveals a cashier's own bills (managers: any).
 *  - Each browser tab has its own id (sessionStorage, which survives a reload
 *    of that tab). A tab handles its own records and those of tabs that have
 *    gone quiet (closed); a record another open tab is working on is left to
 *    that tab, which refreshes `seenAt` while it is open.
 *  - Stored: the key, item lines, discount and total. No customer name or
 *    phone and no payment details.
 */
import { callable } from "./api";

export type Till = "FOOD" | "ALCOHOL" | "CAFE";

export interface PendingLine {
  item_id: string | null;
  item_name: string;
  item_kind?: string;
  brand?: string | null;
  bottle_size?: string | null;
  price: number;
  qty: number;
  tax_rate?: number;
}

export interface PendingSale {
  v: 2;
  clientRef: string;
  till: Till;
  staffId: string;
  /** The tab that is working on it, and when that tab was last open. */
  tabId: string;
  seenAt: number;
  /** The cart's identity; a different cart is a different sale. */
  signature: string;
  savedAt: string;
  total: number;
  lines: PendingLine[];
  discount: string;
  discountMode?: string;
  /** Food till only (25 Dec 2026): the AC Hall switch and the typed packing charge. */
  acHall?: boolean;
  packing?: string;
}

/** A record whose tab has not been seen for this long belongs to a closed tab. */
export const STALE_MS = 30_000;

const PREFIX = "nlpos.pendingSale.v2";
const scopePrefix = (staffId: string, till: Till) => `${PREFIX}.${staffId}.${till}.`;
export const pendingKey = (staffId: string, till: Till, ref: string) => scopePrefix(staffId, till) + ref;

export function newClientRef(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
}

/** This tab's id: kept for the tab's lifetime, including reloads. */
export function tabId(): string {
  try {
    let id = sessionStorage.getItem("nlpos.tabId");
    if (!id) sessionStorage.setItem("nlpos.tabId", (id = newClientRef()));
    return id;
  } catch {
    return "no-session-storage";
  }
}

export function listPendingSales(staffId: string, till: Till): PendingSale[] {
  const out: PendingSale[] = [];
  try {
    const prefix = scopePrefix(staffId, till);
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      try {
        const p = JSON.parse(localStorage.getItem(k) || "null") as PendingSale;
        if (p && p.v === 2 && p.staffId === staffId && p.till === till && typeof p.clientRef === "string") out.push(p);
      } catch {
        /* one unreadable record must not hide the others */
      }
    }
  } catch {
    /* storage blocked */
  }
  return out.sort((a, b) => a.savedAt.localeCompare(b.savedAt));
}

/** Records this tab should resolve: its own, and those of closed tabs. */
export function recordsForTab(staffId: string, till: Till, tab: string, now = Date.now()): PendingSale[] {
  return listPendingSales(staffId, till).filter((p) => p.tabId === tab || now - p.seenAt > STALE_MS);
}

export function savePendingSale(p: PendingSale): void {
  try {
    localStorage.setItem(pendingKey(p.staffId, p.till, p.clientRef), JSON.stringify(p));
  } catch {
    /* storage blocked: retry safety then lasts for this page only, as before */
  }
}

export function clearPendingSale(staffId: string, till: Till, ref: string): void {
  try {
    localStorage.removeItem(pendingKey(staffId, till, ref));
  } catch {
    /* nothing stored */
  }
}

/** Mark this tab's records as still being worked on. */
export function touchPendingSales(staffId: string, till: Till, tab: string): void {
  for (const p of listPendingSales(staffId, till)) if (p.tabId === tab) savePendingSale({ ...p, seenAt: Date.now() });
}

export interface BillLookup {
  found: boolean;
  id?: string;
  bill_no?: string;
  grand_total?: number;
}

/** Ask the server whether this key's bill exists. Throws if it cannot tell. */
export function lookupPendingSale(p: PendingSale): Promise<BillLookup> {
  return callable<BillLookup>("billing", "findBillByClientRef", { client_ref: p.clientRef });
}
