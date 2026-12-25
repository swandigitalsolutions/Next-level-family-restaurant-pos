/**
 * The waiter tablet's cart (FEAT-W).
 *
 * The server prices every order from the catalog and ignores anything the
 * tablet sends about money; the quote here is only so the waiter can tell the
 * table the total, and it uses the server's own rule (tax per line, half-up in
 * whole paise - lib/billMath) so the two agree to the paisa.
 *
 * A draft (the lines, the note and the retry key) is kept in localStorage per
 * waiter and table until the server confirms the order, so a reload, a dead
 * battery or a reply lost to the wifi never loses the cart and never sends the
 * same order twice: a retry carries the same key, and the server returns the
 * order it already has.
 */
import { lineTaxPaise, toPaise } from "./billMath";
import { newOrderKey } from "./guestOrderKey";
import type { WaiterMenuItem } from "./types";

export const MAX_QTY = 50;
export const MAX_LINE_NOTE = 140;
export const MAX_ORDER_NOTE = 300;
export const MAX_REASON = 300;

export interface CartLine {
  itemId: string;
  name: string;
  kind: "food" | "alcohol";
  price: number;
  taxRate: number;
  qty: number;
  note: string;
}
export type Cart = CartLine[];

/** Invisible characters that can disguise text: zero-width spaces and joiners,
 * direction marks and overrides/isolates, word joiner, BOM (security L1). */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Invisible characters removed, control characters out, whitespace
 * collapsed, trimmed, capped. The server applies the same rule. */
export function cleanNote(raw: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(INVISIBLE, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export function addItem(cart: Cart, item: WaiterMenuItem): Cart {
  if (!item.available) return cart;
  // Another of a dish already in the cart, unless that line carries a note
  // ("less spicy" is for that portion, not the next).
  const at = cart.findIndex((l) => l.itemId === item.id && !l.note);
  if (at >= 0) return setQty(cart, at, cart[at].qty + 1);
  return [...cart, { itemId: item.id, name: item.name, kind: item.kind, price: item.price, taxRate: item.tax_rate, qty: 1, note: "" }];
}

export function setQty(cart: Cart, index: number, qty: number): Cart {
  const n = Math.min(MAX_QTY, Math.max(1, Math.floor(Number(qty) || 1)));
  return cart.map((l, i) => (i === index ? { ...l, qty: n } : l));
}

export function removeLine(cart: Cart, index: number): Cart {
  return cart.filter((_, i) => i !== index);
}

export function setLineNote(cart: Cart, index: number, note: string): Cart {
  return cart.map((l, i) => (i === index ? { ...l, note: cleanNote(note, MAX_LINE_NOTE) } : l));
}

/** The total the server will charge, in rupees. */
export function quote(cart: Cart): { subtotal: number; tax: number; total: number } {
  let sub = 0; let tax = 0;
  for (const l of cart) {
    const linePaise = toPaise(l.price) * l.qty;
    sub += linePaise;
    tax += l.kind === "alcohol" ? lineTaxPaise(linePaise, l.taxRate) : 0;
  }
  return { subtotal: sub / 100, tax: tax / 100, total: (sub + tax) / 100 };
}

/** The order as the server takes it: ids, whole quantities, notes. No money. */
export function cartLinesForServer(cart: Cart): Array<{ id: string; qty: number; note?: string }> {
  return cart.map((l) => (l.note ? { id: l.itemId, qty: l.qty, note: l.note } : { id: l.itemId, qty: l.qty }));
}

/** Why a reject or cancel reason will be refused, or null when it is fine. */
export function reasonError(raw: string, opts: { optional?: boolean } = {}): string | null {
  const r = cleanNote(raw, Number.MAX_SAFE_INTEGER);
  if (!r) return opts.optional ? null : "A reason is required.";
  if (r.length > MAX_REASON) return `Keep it to ${MAX_REASON} characters.`;
  return null;
}

/* ── the draft for one waiter and table ─────────────────────────────── */

/** `editOf`: the order this draft edits (25 Dec 2026); `editPending`: it was still pending, so the edit saves directly. */
export interface Draft { lines: Cart; note: string; clientRef: string; resubmitOf?: string | null; editOf?: string | null; editPending?: boolean }

const keyFor = (uid: string, tableId: string) => `nlfr:waiter-draft:${uid}:${tableId}`;

export function loadDraft(uid: string, tableId: string): Draft {
  try {
    const raw = localStorage.getItem(keyFor(uid, tableId));
    if (raw) {
      const d = JSON.parse(raw) as Partial<Draft>;
      if (Array.isArray(d.lines) && typeof d.clientRef === "string" && /^[A-Za-z0-9_-]{22,128}$/.test(d.clientRef)) {
        return { lines: d.lines, note: typeof d.note === "string" ? d.note : "", clientRef: d.clientRef, resubmitOf: d.resubmitOf ?? null, editOf: d.editOf ?? null, editPending: d.editPending === true };
      }
    }
  } catch {
    /* a corrupt draft is dropped below */
  }
  return { lines: [], note: "", clientRef: newOrderKey(), resubmitOf: null, editOf: null, editPending: false };
}

export function saveDraft(uid: string, tableId: string, draft: Draft): void {
  try {
    localStorage.setItem(keyFor(uid, tableId), JSON.stringify(draft));
  } catch {
    /* private mode or a full store: the cart still works for this session */
  }
}

export function clearDraft(uid: string, tableId: string): void {
  try {
    localStorage.removeItem(keyFor(uid, tableId));
  } catch {
    /* nothing to clear */
  }
}

/** Remove every waiter draft on this device (sign-out on a shared tablet). */
export function clearAllDrafts(): void {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("nlfr:waiter-draft:")) localStorage.removeItem(k);
  } catch {
    /* storage unavailable: nothing was kept */
  }
}
