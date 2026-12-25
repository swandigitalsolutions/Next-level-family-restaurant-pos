/**
 * The kitchen display.
 *
 * Designed for its environment, not for a phone: a tablet or monitor on a
 * wall, read from one to two metres, in steam and glare, by cooks who glance
 * at it between tasks and may have wet hands.
 *
 * Two rules are absolute here:
 *   1. NO MONEY on the screen. No price, no total, no payment state. The
 *      server does not even send it (see the alarm-chain test that asserts
 *      this). Only the printed KOT may carry rates (#13, the owner's
 *      KOT_SHOW_PRICES, fetched per KOT from kitchen.printKot).
 *   2. Oldest first. The opposite of every other board — the oldest ticket is
 *      the most urgent, because someone has been waiting for it longest.
 *
 * The whole card is the button. A cook advances a ticket by hitting a large
 * target, not by finding a small one.
 */
import { useCallback, useEffect, useState } from "react";
import { useQuery, useTicker, useAction } from "../lib/useQuery";
import { useRealtime, useSession } from "../lib/session";
import { alarmChannels, RESYNC_EVENT } from "../lib/realtime";
import { callable } from "../lib/api";
import { elapsed, minutesSince, money } from "../lib/format";
import { useAlarm, useAudioUnlockOnFirstGesture } from "../alarm/useAlarm";
import { SoundManager } from "../alarm/SoundManager";
import { EmptyState, ErrorNote, Spinner } from "../components/ui";
import { PrintArea } from "../components/Receipt";
import { printWhenReady } from "../lib/receipts";
import type { KitchenTicket, TicketStatus } from "../lib/types";
import "./Kitchen.css";

const NEXT: Record<TicketStatus, TicketStatus | null> = {
  QUEUED: "PREPARING",
  PREPARING: "READY",
  READY: "DONE",
  DONE: null,
  CANCELLED: null,
};

/** #27: the stage, on the ticket itself, in the colour of its count up top. */
const STAGE: Partial<Record<TicketStatus, string>> = { QUEUED: "Queued", PREPARING: "Cooking", READY: "Ready", CANCELLED: "Cancelled" };

const ACTION_LABEL: Record<TicketStatus, string> = {
  QUEUED: "Start cooking",
  PREPARING: "Mark ready",
  READY: "Hand over",
  DONE: "Done",
  CANCELLED: "Stop — do not cook", // #30: shown for 10 minutes after a cancel
};

const where = (t: Pick<KitchenTicket, "source" | "table_label" | "ref">) =>
  t.source === "website" ? "WEBSITE PICKUP" : t.table_label ? `TABLE ${t.table_label}` : t.ref.startsWith("CAFE") ? "CAFE" : "COUNTER";

/** #13: a ticket as kitchen.printKot gives it; rate, amount and total only when the owner has KOT prices on. */
type Kot = Omit<KitchenTicket, "items"> & {
  reprint: boolean;
  /** 25 Dec 2026: the revised KOT for an approved edit: only the changed lines, each signed + or −, never priced. */
  edited?: boolean;
  lines: Array<{ name: string; qty: number; note: string; rate?: number; amount?: number; sign?: "+" | "−" }>;
  total?: number;
};
type PrintJob = { id: string; reprint?: boolean; edit?: boolean };

/** #64: on a waiter order the ticket's customer name is the waiter's full name; the screen tile and the slip both show it. */
const waiterOf = (t: Pick<KitchenTicket, "ordered_by" | "customer_name">) => (t.ordered_by ? `Waiter: ${t.customer_name || t.ordered_by}` : null);
/** #57: who sent it. The waiter by name; a guest's or the counter's own ticket says so (customer_name is the guest). */
const sentBy = (k: Kot) => waiterOf(k) ?? (k.source === "qr" ? "Guest QR" : "Counter"); // #74

function KotSlip({ kot }: { kot: Kot }) {
  return (
    <div className="receipt kot-slip">
      {kot.reprint && <strong>REPRINT</strong>}
      {kot.edited && <strong>EDITED KOT</strong>}
      <strong>KOT {kot.kot_no ?? kot.ref}</strong>
      <div>{kot.ref}</div>
      <div>{where(kot)}</div>
      <div>{kot.created_at ? new Date(kot.created_at).toLocaleString("en-IN", { hour12: true }) : ""}</div>
      <div>{sentBy(kot)}</div>
      <hr />
      {kot.lines.map((l, i) => (
        <div key={i}>
          {l.sign ? `${l.sign} ` : ""}{l.qty} × {l.name}
          {l.rate !== undefined && <> @ {money(l.rate)} = {money(l.amount)}</>}
          {l.note && <div>  - {l.note}</div>}
        </div>
      ))}
      {kot.total !== undefined && <><hr /><strong>Total {money(kot.total)}</strong></>}
      {kot.note && <><hr /><div>{kot.note}</div></>}
    </div>
  );
}

/** The tickets this device has printed (or found on the board when auto-print
 * came on), so a reload or reconnect prints only what it has not. */
const PRINTED = "kds.printed";
const printedIds = (): Set<string> | null => {
  const raw = localStorage.getItem(PRINTED);
  return raw ? new Set<string>(JSON.parse(raw)) : null;
};
/** The same for approved edits: one key per edit, so a later edit of the same ticket prints again. */
const PRINTED_EDITS = "kds.printedEdits";
const editKey = (t: KitchenTicket) => `${t.id}@${t.edited_at}`;
const printedEditKeys = (): Set<string> | null => {
  const raw = localStorage.getItem(PRINTED_EDITS);
  return raw ? new Set<string>(JSON.parse(raw)) : null;
};
const markPrintedEdits = (tickets: KitchenTicket[]) =>
  localStorage.setItem(PRINTED_EDITS, JSON.stringify(tickets.filter((t) => t.edited_at).map(editKey)));
const unseenEdit = (t: KitchenTicket) => Boolean(t.edited_at && t.edit_changes && !t.edit_seen);

/** Ageing thresholds, in minutes. Tuned to a dhaba kitchen's own sense of late. */
function ageClass(createdAt: string | null, now: number): string {
  const mins = minutesSince(createdAt, now);
  if (mins >= 15) return "is-late";
  if (mins >= 8) return "is-ageing";
  return "is-fresh";
}

export function KitchenScreen() {
  const { user, signOut, connection } = useSession();
  const { data, error, initial, reload } = useQuery<{ tickets: KitchenTicket[] }>("queries", "listKitchenTickets", { scope: "open" });
  const now = useTicker(1000);
  const action = useAction();
  const alarm = useAlarm();
  const [soundOpen, setSoundOpen] = useState(false);
  const [flash, setFlash] = useState(false);
  useAudioUnlockOnFirstGesture();
  // M8: on unless switched off on this device; a kitchen screen exists to print KOTs.
  const [autoPrint, setAutoPrint] = useState(() => localStorage.getItem("kds.autoPrint") !== "0");
  const [toPrint, setToPrint] = useState<Kot[]>([]);

  // A new ticket refreshes the board and flashes the screen edge — a cook may
  // be across the room with their back to it, where a sound alone is not enough.
  useRealtime(
    useCallback(
      (event) => {
        reload();
        const missedTickets = event.type === RESYNC_EVENT && Boolean((event.missed as { kitchen?: number } | undefined)?.kitchen);
        if (event.type === "ticket.created" || event.type === "ticket.edited" || missedTickets) {
          setFlash(true);
          setTimeout(() => setFlash(false), 2500);
        }
      },
      [reload],
    ),
  );

  const tickets = data?.tickets ?? [];

  async function printKots(jobs: PrintJob[]) {
    const kots = await action.run(() => Promise.all(jobs.map((job) => callable<Kot>("kitchen", "printKot", job))));
    if (kots) setToPrint((p) => [...p, ...kots]);
  }
  const markPrinted = (ids: string[]) => localStorage.setItem(PRINTED, JSON.stringify(ids));

  /* #13: print each ticket on the board this device has not printed. Recorded
     before the fetch, so a burst of refreshes cannot print one twice. */
  useEffect(() => {
    if (!data || !autoPrint) return;
    const done = printedIds();
    const doneEdits = printedEditKeys();
    const fresh = done ? data.tickets.filter((t) => !done.has(t.id)).map((t) => t.id) : [];
    /* An approved edit prints a revised KOT of the changed lines once. Not for a
       ticket printed whole just now: its KOT already has the edited items, and a
       second slip saying "+ 1 Dal Fry" would get it cooked twice. */
    const edits = done && doneEdits
      ? data.tickets.filter((t) => unseenEdit(t) && !fresh.includes(t.id) && !doneEdits.has(editKey(t))).map((t) => t.id)
      : [];
    markPrinted(data.tickets.map((t) => t.id));
    markPrintedEdits(data.tickets);
    const jobs: PrintJob[] = [...fresh.map((id) => ({ id })), ...edits.map((id) => ({ id, edit: true }))];
    if (jobs.length) printKots(jobs);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- printKots only reads stable setters
  }, [data, autoPrint]);
  useEffect(() => {
    if (toPrint.length) printWhenReady().then(() => setToPrint([]));
  }, [toPrint]);
  function toggleAutoPrint() {
    if (!autoPrint) { // what is on the board now was dealt with already
      markPrinted(tickets.map((t) => t.id));
      markPrintedEdits(tickets);
    }
    localStorage.setItem("kds.autoPrint", autoPrint ? "0" : "1");
    setAutoPrint(!autoPrint);
  }
  const counts = {
    QUEUED: tickets.filter((t) => t.status === "QUEUED").length,
    PREPARING: tickets.filter((t) => t.status === "PREPARING").length,
    READY: tickets.filter((t) => t.status === "READY").length,
  };

  async function advance(ticket: KitchenTicket) {
    const next = NEXT[ticket.status];
    if (!next) return;
    alarm.acknowledgeAll(); // touching the board is acknowledgement
    await action.run(() => callable("kitchen", "setKitchenTicketStatus", { id: ticket.id, status: next }));
    reload();
  }

  /** A cook has read the edit: the banner goes, on every kitchen screen. */
  async function markSeen(ticket: KitchenTicket) {
    alarm.acknowledgeAll();
    await action.run(() => callable("kitchen", "markEditSeen", { id: ticket.id }));
    reload();
  }

  return (
    <div className={`kds theme-kitchen${flash ? " is-flashing" : ""}`}>
      <header className="kds-top">
        <h1 className="sr-only">Kitchen orders</h1>
        <div className="kds-counts">
          <span className="kds-count is-queued">
            <em className="num">{counts.QUEUED}</em> queued
          </span>
          <span className="kds-count is-prep">
            <em className="num">{counts.PREPARING}</em> cooking
          </span>
          <span className="kds-count is-ready">
            <em className="num">{counts.READY}</em> ready
          </span>
        </div>

        <span className="kds-clock num">
          {new Date(now).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true })}
        </span>

        {connection !== "connected" && <span className="kds-offline">Reconnecting…</span>}

        <button
          type="button"
          className={alarm.settings.muted ? "kds-sound is-muted" : "kds-sound"}
          onClick={() => setSoundOpen(true)}
        >
          {alarm.settings.muted ? "🔕 Sound off" : "🔔 Sound on"}
        </button>

        <button type="button" className="kds-sound" aria-pressed={autoPrint} onClick={toggleAutoPrint}>
          Auto-print KOT: {autoPrint ? "On" : "Off"}
        </button>

        <button type="button" className="kds-out" onClick={signOut}>
          Sign out
        </button>
      </header>

      {alarm.settings.muted && (
        <p className="kds-muted-warning" role="status">
          Sound is OFF — new tickets will arrive silently. Someone must watch this screen.
        </p>
      )}

      {action.error && <ErrorNote message={action.error} />}
      {error && <ErrorNote message={error} onRetry={reload} />}

      {initial ? (
        <Spinner label="Loading tickets" />
      ) : tickets.length === 0 ? (
        <EmptyState title="No tickets" hint="Nothing to cook right now. Orders appear here the moment reception accepts them." />
      ) : (
        <div className="kds-grid">
          {tickets.map((ticket) => {
            const next = NEXT[ticket.status];
            return (
              <div key={ticket.id} className={`kds-ticket-wrap ${ageClass(ticket.created_at, now)} is-${ticket.status.toLowerCase()}${unseenEdit(ticket) ? " is-edited" : ""}`}>
              {unseenEdit(ticket) && (
                <div className="kds-edit" role="alert">
                  <strong className="kds-edit-title">ORDER EDITED – PLEASE CHECK</strong>
                  <ul className="kds-edit-lines">
                    {(ticket.edit_changes?.added ?? []).map((a, i) => (
                      <li key={`a${i}`} className="is-added">{`+ ${a.qty} ${a.name}${a.note ? ` — ${a.note}` : ""}`}</li>
                    ))}
                    {(ticket.edit_changes?.removed ?? []).map((r, i) => (
                      <li key={`r${i}`} className="is-removed"><s>{`− ${r.qty} ${r.name}`}</s></li>
                    ))}
                  </ul>
                  <button type="button" className="kds-edit-seen" onClick={() => markSeen(ticket)} disabled={action.busy}>
                    Seen
                  </button>
                </div>
              )}
              <button
                type="button"
                className="kds-ticket"
                onClick={() => advance(ticket)}
                disabled={!next || action.busy}
              >
                <span className="kds-ticket-head">
                  <span className="kds-ticket-where">
                    {where(ticket)}
                  </span>
                  <span className="kds-ticket-age num">{elapsed(ticket.created_at, now)}</span>
                </span>

                <span className="kds-ticket-kot">
                  {ticket.kot_no && <strong className="num">{ticket.kot_no}</strong>}
                  <span className="kds-ticket-status">{STAGE[ticket.status]}</span>
                </span>
                <span className="kds-ticket-ref">{ticket.ref}</span>
                {ticket.ordered_by && <span className="kds-ticket-waiter">{waiterOf(ticket)}</span>}

                <ul className="kds-items">
                  {ticket.items.map((item, i) => (
                    <li key={`${item.name}-${i}`}>
                      <span className="kds-qty num">{item.qty}</span>
                      <span className="kds-name">{item.name}</span>
                      {item.note && <span className="kds-note">{item.note}</span>}
                    </li>
                  ))}
                </ul>

                {ticket.note && <span className="kds-ticket-note">{ticket.note}</span>}

                <span className="kds-ticket-action">{ACTION_LABEL[ticket.status]}</span>
              </button>
              <button type="button" className="kds-reprint" aria-label={`Reprint KOT ${ticket.kot_no ?? ticket.ref}`} onClick={() => printKots([{ id: ticket.id, reprint: true }])} disabled={action.busy}>
                Reprint KOT
              </button>
              </div>
            );
          })}
        </div>
      )}

      <PrintArea receipts={[]}>{toPrint.length > 0 && toPrint.map((k, i) => <KotSlip key={`${k.id}-${i}`} kot={k} />)}</PrintArea>
      <SoundManager open={soundOpen} onClose={() => setSoundOpen(false)} channels={alarmChannels(user?.channels)} />
    </div>
  );
}
