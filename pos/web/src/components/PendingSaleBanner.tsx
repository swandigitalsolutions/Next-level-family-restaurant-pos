/** The question a till asks when a sale was left unconfirmed (lib/usePendingSale). */
import { Button } from "./ui";
import { money } from "../lib/format";
import { at, type PendingSaleApi } from "../lib/usePendingSale";
import type { PendingSale } from "../lib/pendingSale";

export function PendingSaleBanner({ pending, onRestore }: { pending: PendingSaleApi; onRestore: (sale: PendingSale) => void }) {
  const { unresolved, state, notice, waiting } = pending;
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
            {waiting > 0 && ` (${waiting} more after this)`}
          </p>
          {state === "unknown" && <Button onClick={pending.retry}>Check again</Button>}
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
