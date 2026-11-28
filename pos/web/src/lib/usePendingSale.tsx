/**
 * The till's side of lib/pendingSale: which retry key a sale uses, what to do
 * about a sale left unconfirmed by a reload, and the banner that asks.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useSessionUser } from "./session";
import { money } from "./format";
import { Button } from "../components/ui";
import {
  clearPendingSale,
  loadPendingSale,
  lookupPendingSale,
  newClientRef,
  savePendingSale,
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
}

const at = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });

export function usePendingSale(till: Till) {
  const staffId = useSessionUser()?.id ?? null;
  /** A sale from before this page loaded that the server has not confirmed. */
  const [unresolved, setUnresolved] = useState<PendingSale | null>(null);
  const [state, setState] = useState<"checking" | "unbilled" | "unknown">("checking");
  const [notice, setNotice] = useState<string | null>(null);
  // Without a signed-in user (never on a till) the key lives in memory only.
  const memory = useRef<{ signature: string; ref: string } | null>(null);

  const check = useCallback(async () => {
    if (!staffId) return;
    const p = loadPendingSale(staffId, till);
    setUnresolved(p);
    if (!p) return;
    setState("checking");
    try {
      const r = await lookupPendingSale(p);
      if (r.found) {
        clearPendingSale(staffId, till, p.clientRef);
        setUnresolved(null);
        setNotice(`The sale sent at ${at(p.savedAt)} was billed as ${r.bill_no} — do not charge it again.`);
      } else {
        setState("unbilled");
      }
    } catch {
      setState("unknown");
    }
  }, [staffId, till]);

  useEffect(() => {
    void check();
  }, [check]);

  /** The key to send this sale with, or null when the cashier must look first. */
  const begin = useCallback(
    async (sale: SaleDraft): Promise<string | null> => {
      if (!staffId) {
        if (memory.current?.signature !== sale.signature) memory.current = { signature: sale.signature, ref: newClientRef() };
        return memory.current.ref;
      }
      const prior = loadPendingSale(staffId, till);
      // The same cart again: a retry, so the same key.
      if (prior && prior.signature === sale.signature) return prior.clientRef;
      if (prior && unresolved?.clientRef === prior.clientRef) {
        setNotice(`Restore or discard the unconfirmed sale from ${at(prior.savedAt)} first.`);
        return null;
      }
      if (prior) {
        /* A different cart while an earlier attempt is unconfirmed — usually
           the cashier edited the order after an error. If that attempt did
           reach the server, the customer has a bill already: stop and say so
           rather than charge a second time. */
        try {
          const r = await lookupPendingSale(prior);
          if (r.found) {
            clearPendingSale(staffId, till, prior.clientRef);
            setUnresolved(null);
            setNotice(`The earlier attempt at ${at(prior.savedAt)} WAS billed as ${r.bill_no} (${money(r.grand_total ?? prior.total)}). Check it before charging again.`);
            return null;
          }
        } catch {
          setNotice("Could not check the earlier unconfirmed sale. Try again when the connection is back.");
          return null;
        }
      }
      const ref = newClientRef();
      savePendingSale({ v: 1, clientRef: ref, till, staffId, savedAt: new Date().toISOString(), ...sale });
      setUnresolved(null);
      return ref;
    },
    [staffId, till, unresolved],
  );

  /** The server confirmed this key's bill. */
  const confirm = useCallback(
    (ref: string) => {
      memory.current = null;
      if (staffId) clearPendingSale(staffId, till, ref);
    },
    [staffId, till],
  );

  /** Put the unconfirmed cart back; its key is kept, so resending is safe. */
  const restore = useCallback(() => {
    const p = unresolved;
    setUnresolved(null);
    return p;
  }, [unresolved]);

  const discard = useCallback(() => {
    if (staffId && unresolved) clearPendingSale(staffId, till, unresolved.clientRef);
    setUnresolved(null);
  }, [staffId, till, unresolved]);

  return { unresolved, state, notice, clearNotice: () => setNotice(null), check, begin, confirm, restore, discard };
}

/** The question a till asks after a reload left a sale unconfirmed. */
export function PendingSaleBanner({
  pending,
  onRestore,
}: {
  pending: ReturnType<typeof usePendingSale>;
  onRestore: (sale: PendingSale) => void;
}) {
  const { unresolved, state, notice } = pending;
  if (!unresolved && !notice) return null;
  return (
    <div className="ui-error pending-sale" role="alert">
      {notice && (
        <p>
          {notice}{" "}
          <Button variant="ghost" onClick={pending.clearNotice}>
            OK
          </Button>
        </p>
      )}
      {unresolved && (
        <>
          <p>
            <strong>Unconfirmed sale</strong> from {at(unresolved.savedAt)}, {money(unresolved.total)}:{" "}
            {state === "checking"
              ? "checking whether it was billed…"
              : state === "unbilled"
                ? "the server has no bill for it."
                : "could not check whether it was billed."}
          </p>
          {state === "unknown" && (
            <Button onClick={() => void pending.check()}>
              Check again
            </Button>
          )}
          {state === "unbilled" && (
            <>
              <Button
                variant="primary"
                onClick={() => {
                  const p = pending.restore();
                  if (p) onRestore(p);
                }}
              >
                Restore sale
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  if (window.confirm("Discard this unconfirmed sale? It was not billed.")) pending.discard();
                }}
              >
                Discard
              </Button>
            </>
          )}
        </>
      )}
    </div>
  );
}
