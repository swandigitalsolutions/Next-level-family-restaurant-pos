/**
 * A counter sale the till sent but could not confirm, kept across a reload.
 *
 * Every bill carries a retry key (`client_ref`); the server returns the
 * existing bill for a repeat, so retrying is safe — as long as the key
 * survives. It used to live only in memory: send a sale, lose the reply, reload
 * the page, ring it up again, and the new key made a second bill.
 *
 * Now the key and the cart are written to localStorage just before the bill is
 * sent and removed once the server confirms it. After a reload the till asks
 * the server about that key (billing.findBillByClientRef) before anything else:
 * billed → it says so and forgets it; not billed → the cashier restores the
 * cart (same key, so a late-arriving original still cannot double-bill) or
 * discards it deliberately. Nothing is dropped silently.
 *
 * Scope. One record per signed-in staff member and till type (FOOD, ALCOHOL,
 * CAFE), in this browser; localStorage is per site, so per restaurant
 * deployment. Another cashier signing in on the same tablet does not see or
 * resolve it. Stored: the key, item lines, discount and totals — no customer
 * name or phone and no payment details.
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
  v: 1;
  clientRef: string;
  till: Till;
  staffId: string;
  /** The cart's identity; a different cart is a different sale. */
  signature: string;
  savedAt: string;
  total: number;
  lines: PendingLine[];
  discount: string;
  discountMode?: string;
}

const PREFIX = "nlpos.pendingSale.v1";
export const pendingKey = (staffId: string, till: Till) => `${PREFIX}.${staffId}.${till}`;

export function newClientRef(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
}

export function loadPendingSale(staffId: string, till: Till): PendingSale | null {
  try {
    const raw = localStorage.getItem(pendingKey(staffId, till));
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingSale;
    return p && p.v === 1 && p.staffId === staffId && p.till === till && typeof p.clientRef === "string" ? p : null;
  } catch {
    return null;
  }
}

export function savePendingSale(p: PendingSale): void {
  try {
    localStorage.setItem(pendingKey(p.staffId, p.till), JSON.stringify(p));
  } catch {
    /* storage blocked: retry safety then lasts for this page only, as before */
  }
}

export function clearPendingSale(staffId: string, till: Till, clientRef?: string): void {
  try {
    // Only forget the sale that was asked about, never a newer one.
    if (clientRef && loadPendingSale(staffId, till)?.clientRef !== clientRef) return;
    localStorage.removeItem(pendingKey(staffId, till));
  } catch {
    /* nothing stored */
  }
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
