/**
 * A6: the unsaved bill on a till, kept on this device under the cashier and
 * till so a session that ends mid-sale loses nothing. Only that cashier gets
 * it back (the key names them), and only within the business day it was rung
 * up in (A6-b): a draft left overnight is dropped, never restored.
 */
import { todayKey } from "./format";

export const DRAFT_PREFIX = "nlpos.draft.";
export const draftKey = (staffId: string | undefined, till: "FOOD" | "ALCOHOL" | "CAFE") => (staffId ? `${DRAFT_PREFIX}${staffId}.${till}` : null);

/** The server's default DAY_CLOSE_HOUR: the business day runs 04:00 to 04:00 IST. */
const DAY_CLOSE_HOUR = 4;
const businessDay = (t: number) => todayKey(new Date(t - DAY_CLOSE_HOUR * 3_600_000));

export function readDraft<T>(key: string | null, now = Date.now()): T | null {
  if (!key) return null;
  try {
    const d = JSON.parse(localStorage.getItem(key) ?? "null");
    if (d && typeof d.savedAt === "number" && businessDay(d.savedAt) === businessDay(now)) return d;
  } catch { /* unreadable: treated as none */ }
  writeDraft(key, null);
  return null;
}

/** Keep `value` (stamped with the time), or forget the draft when it is falsy. */
export function writeDraft(key: string | null, value: unknown, now = Date.now()): void {
  if (!key) return;
  try { if (value) localStorage.setItem(key, JSON.stringify({ ...(value as object), savedAt: now })); else localStorage.removeItem(key); } catch { /* storage full or private mode */ }
}

const keysOf = (staffId: string) => Object.keys(localStorage).filter((k) => k.startsWith(`${DRAFT_PREFIX}${staffId}.`));
export const hasDraft = (staffId: string) => keysOf(staffId).some((k) => readDraft(k));
export const dropDrafts = (staffId: string) => keysOf(staffId).forEach((k) => localStorage.removeItem(k));
