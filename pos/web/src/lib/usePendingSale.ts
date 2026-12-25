/**
 * The till's side of lib/pendingSale: which retry key a sale uses, and what
 * to do about sales left unconfirmed by a reload, a closed tab or a sign-out.
 * The question itself is asked by components/PendingSaleBanner.
 */
import { useCallback, useEffect, useState } from "react";
import { useSession } from "./session";
import { money } from "./format";
import {
  clearPendingSale,
  listPendingSales,
  lookupPendingSale,
  newClientRef,
  recordsForTab,
  savePendingSale,
  tabId,
  touchPendingSales,
  type PendingLine,
  type PendingSale,
  type Till,
} from "./pendingSale";

export interface SaleDraft {
  signature: string;
  total: number;
  lines: PendingLine[];
  discount: string;
  discountMode?: string;
  acHall?: boolean;
  packing?: string;
}

export type LookupState = "checking" | "unbilled" | "unknown";

export const at = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });

const TOUCH_MS = 10_000;

export function usePendingSale(till: Till) {
  const staffId = useSession({ optional: true })?.user?.id ?? null;
  const [tab] = useState(tabId);
  const scope = `${staffId}|${till}`;
  /* Sales from before this screen opened that the server has not confirmed,
     oldest first. Recomputed when the cashier or the till changes. */
  const [held, setHeld] = useState(() => ({ scope, queue: staffId ? recordsForTab(staffId, till, tab) : [] }));
  if (held.scope !== scope) setHeld({ scope, queue: staffId ? recordsForTab(staffId, till, tab) : [] });
  const queue = held.queue;
  const [lookups, setLookups] = useState<Record<string, LookupState>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [memory, setMemory] = useState<{ signature: string; ref: string } | null>(null);

  const drop = useCallback((ref: string) => setHeld((h) => ({ ...h, queue: h.queue.filter((p) => p.clientRef !== ref) })), []);

  // Ask the server about the oldest held sale (once; again on "Check again").
  const head = queue[0];
  const headState: LookupState = head ? lookups[head.clientRef] ?? "checking" : "checking";
  const asked = head ? head.clientRef in lookups : true;
  useEffect(() => {
    if (!head || asked || !staffId) return;
    const ref = head.clientRef;
    lookupPendingSale(head).then(
      (r) => {
        if (r.found) {
          clearPendingSale(staffId, till, ref);
          drop(ref);
          setNotice(`The sale sent at ${at(head.savedAt)} was billed as ${r.bill_no} — do not charge it again.`);
        } else {
          setLookups((l) => ({ ...l, [ref]: "unbilled" }));
        }
      },
      () => setLookups((l) => ({ ...l, [ref]: "unknown" })),
    );
  }, [head, asked, staffId, till, drop]);

  /* While open, keep this tab's records marked as in use, and pick up the
     records of a tab that has since been closed. */
  useEffect(() => {
    if (!staffId) return;
    const id = setInterval(() => {
      touchPendingSales(staffId, till, tab);
      const orphans = recordsForTab(staffId, till, tab).filter((p) => p.tabId !== tab);
      if (orphans.length) {
        setHeld((h) => {
          const known = new Set(h.queue.map((p) => p.clientRef));
          const add = orphans.filter((p) => !known.has(p.clientRef));
          return add.length ? { ...h, queue: [...h.queue, ...add] } : h;
        });
      }
    }, TOUCH_MS);
    return () => clearInterval(id);
  }, [staffId, till, tab]);

  /** The key to send this sale with, or null when the cashier must look first. */
  const begin = useCallback(
    async (sale: SaleDraft): Promise<string | null> => {
      if (!staffId) {
        if (memory?.signature === sale.signature) return memory.ref;
        const ref = newClientRef();
        setMemory({ signature: sale.signature, ref });
        return ref;
      }
      if (head) {
        setNotice(`Restore or discard the unconfirmed sale from ${at(head.savedAt)} first.`);
        return null;
      }
      const mine = listPendingSales(staffId, till).filter((p) => p.tabId === tab);
      // The same cart again: a retry, so the same key.
      const same = mine.find((p) => p.signature === sale.signature);
      if (same) return same.clientRef;
      /* A different cart while an earlier attempt of this tab is unconfirmed —
         usually the cashier edited the order after an error. If that attempt
         did reach the server, the customer has a bill already: stop and say
         so rather than charge a second time. */
      for (const prior of mine) {
        try {
          const r = await lookupPendingSale(prior);
          clearPendingSale(staffId, till, prior.clientRef);
          if (r.found) {
            setNotice(`The earlier attempt at ${at(prior.savedAt)} WAS billed as ${r.bill_no} (${money(r.grand_total ?? prior.total)}). Check it before charging again.`);
            return null;
          }
        } catch {
          setNotice("Could not check the earlier unconfirmed sale. Try again when the connection is back.");
          return null;
        }
      }
      const ref = newClientRef();
      savePendingSale({ v: 2, clientRef: ref, till, staffId, tabId: tab, seenAt: Date.now(), savedAt: new Date().toISOString(), ...sale });
      return ref;
    },
    [staffId, till, tab, head, memory],
  );

  /** The server confirmed this key's bill. */
  const confirm = useCallback(
    (ref: string) => {
      setMemory(null);
      if (staffId) clearPendingSale(staffId, till, ref);
    },
    [staffId, till],
  );

  /** Put the held cart back; this tab takes it over and keeps its key. */
  const restore = useCallback((): PendingSale | null => {
    if (!head) return null;
    savePendingSale({ ...head, tabId: tab, seenAt: Date.now() });
    drop(head.clientRef);
    return head;
  }, [head, tab, drop]);

  const discard = useCallback(() => {
    if (!head || !staffId) return;
    clearPendingSale(staffId, till, head.clientRef);
    drop(head.clientRef);
  }, [head, staffId, till, drop]);

  const retry = useCallback(() => {
    if (!head) return;
    setLookups((l) => {
      const next = { ...l };
      delete next[head.clientRef];
      return next;
    });
  }, [head]);

  return { unresolved: head ?? null, waiting: Math.max(0, queue.length - 1), state: headState, notice, clearNotice: () => setNotice(null), retry, begin, confirm, restore, discard };
}

export type PendingSaleApi = ReturnType<typeof usePendingSale>;
