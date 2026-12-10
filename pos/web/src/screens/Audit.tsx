/**
 * The audit log. Admin and owner only — the manager role is deliberately
 * excluded, so the person running the floor cannot review the record of their
 * own price changes.
 *
 * Append-only: the database revokes UPDATE and DELETE on this table, so there
 * is nothing to edit here even in principle. It reads like a ledger rather
 * than a feed, because it gets opened when something has gone wrong and the
 * job is to scan, find, and copy a reference out.
 */
import { Fragment, useState } from "react";
import { useQuery } from "../lib/useQuery";
import { dateTime, money, titleCase } from "../lib/format";
import { FEATURES } from "../lib/features";
import { Button, EmptyState, ErrorNote, Field, Pill, Select, Spinner } from "../components/ui";
import type { AuditEntry } from "../lib/types";
import "./Audit.css";

/** #42: the restaurant's day (IST), not the UTC date: 01:30 IST belongs to that morning. */
const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric" });

/** #42: what a person calls the thing - the bill no, the table, the username - else the id. */
function entityLabel(e: AuditEntry): string {
  const d = (e.details ?? {}) as Record<string, unknown>;
  for (const key of ["bill_no", "table_no", "order_no", "kot_no", "username", "name"]) {
    const v = d[key] as unknown;
    const shown = v && typeof v === "object" ? (v as { to?: unknown }).to : v;
    if (typeof shown === "string" && shown) return shown;
  }
  return e.entity_id;
}

/* #74: in staff words; the value is the raw entity type the server filters on. */
const ENTITY_TYPES: Array<[string, string]> = [
  ["", "Everything"], ["food_bill", "Food bill"], ["alcohol_bill", "Bar bill"], ["cafe_bill", "Cafe bill"], ["bill", "Cancelled bill"],
  ["table_session", "Table bill"], ["qr_order", "QR order"], ["kitchen_ticket", "KOT"], ["restaurant_table", "Table"],
  ["food_item", "Menu item (food)"], ["alcohol_item", "Menu item (bar)"], ["cafe_item", "Menu item (cafe)"], ["category", "Menu category"],
  ["catalog_item", "Stock"], ["user", "Staff"], ["bills", "Report export"],
  ...(FEATURES.websiteOrders ? [["website_order", "Website order"] as [string, string]] : []),
];

/* V7: what happened, in staff words, grouped for the filter. The value is the
   action code the server matches. An unknown code shows as itself. */
const ACTIONS: Array<[string, Array<[string, string]>]> = [
  ["Bills", [["bill.create", "Bill created"], ["bill.void", "Bill cancelled"], ["table.settle", "Table bill settled"], ["report.export", "Report exported"],
    ...(FEATURES.websiteOrders ? [["website.settle", "Website order settled"] as [string, string]] : [])]],
  ["Tables", [["table.create", "Table added"], ["table.update", "Table changed"], ["table.archive", "Table archived"], ["table.delete", "Table deleted"],
    ["table.move", "Bill moved to another table"], ["table.move_items", "Items moved to another table"], ["table.item_void", "Item removed from a table bill"],
    ["table.release", "Table released"], ["table.auto_release", "Idle table released"], ["qr.regenerate", "Table QR changed"]]],
  ["Orders and kitchen", [["qr_order.push", "QR order sent to the bill"], ["qr_order.reject", "QR order rejected"], ["qr_order.cancel", "QR order cancelled"],
    ["qr_order.expire", "QR order expired"], ["waiter_order.create", "Waiter order placed"], ["waiter_order.cancel", "Waiter order cancelled"],
    ["kitchen.accept", "Kitchen accepted an order"], ["kot.reprint", "KOT reprinted"],
    ...(FEATURES.websiteOrders ? [["website.order.additems", "Items added to a website order"] as [string, string]] : [])]],
  ["Menu and stock", [["menu.item.create", "Dish added"], ["menu.item.delete", "Dish deleted"], ["menu.item.price_change", "Price changed"],
    ["menu.item.status", "Dish switched on or off"], ["menu.replace_from_card", "Menu replaced from the card"], ["category.create", "Category added"],
    ["category.update", "Category changed"], ["category.delete", "Category deleted"], ["stock.oversold", "Sold beyond stock"]]],
  ["Staff", [["staff.create", "Staff added"], ["staff.update", "Staff changed"], ["staff.deactivate", "Staff switched off"], ["staff.delete", "Staff deleted"]]],
];
const ACTION_LABEL: Record<string, string> = Object.fromEntries(ACTIONS.flatMap(([, a]) => a));
/** Red only for what takes something away; every other action reads in the text colour. */
const UNDOING = /void|cancel|delete|reject/;

/** One detail value in words: a change as "old → new", money as rupees, a list joined. */
function shown(key: string, v: unknown): string {
  if (v && typeof v === "object" && !Array.isArray(v) && "to" in v) return `${shown(key, (v as { from?: unknown }).from)} → ${shown(key, (v as { to: unknown }).to)}`;
  if (Array.isArray(v)) return v.map((x) => shown(key, x)).join(", ");
  if (typeof v === "number" && key.endsWith("_paise")) return money(v / 100);
  if (typeof v === "number" && /price|amount|total/.test(key)) return money(v);
  if (v && typeof v === "object") return Object.entries(v).map(([k, x]) => `${titleCase(k)}: ${shown(k, x)}`).join(", ");
  return v === null || v === undefined || v === "" ? "—" : String(v);
}

export function AuditScreen() {
  const [entityType, setEntityType] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);
  const limit = 50;

  /* No total: counting the whole log on every page grew with every bill ever
     written. The server says whether an older page exists. (`total` is kept
     for an older server, which still sends it.) */
  const { data, error, initial, reload } = useQuery<{ entries: AuditEntry[]; total?: number | null; has_more?: boolean }>("queries", "auditLog", {
    entity_type: entityType,
    action: actionFilter,
    limit,
    offset: page * limit,
  });

  const entries = data?.entries ?? [];
  const hasOlder = data?.has_more ?? (typeof data?.total === "number" ? (page + 1) * limit < data.total : false);

  // Group by day so a long ledger stays scannable.
  const days = entries.reduce<Array<{ day: string; rows: AuditEntry[] }>>((acc, entry) => {
    const day = entry.created_at ? dayOf(entry.created_at) : "";
    const last = acc[acc.length - 1];
    if (last && last.day === day) last.rows.push(entry);
    else acc.push({ day, rows: [entry] });
    return acc;
  }, []);

  return (
    <div className="aud">
      <header className="board-head">
        <h1>Audit log</h1>
        <p>Every privileged change, in order. Nothing here can be edited or removed.</p>
      </header>

      <div className="aud-filters">
        <Field label="Entity">
          <Select
            value={entityType}
            onChange={(e) => {
              setEntityType(e.target.value);
              setPage(0);
            }}
          >
            {ENTITY_TYPES.map(([t, label]) => (
              <option key={t} value={t}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Action">
          <Select
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
              setPage(0);
            }}
          >
            <option value="">Every action</option>
            {ACTIONS.map(([group, list]) => (
              <optgroup key={group} label={group}>
                {list.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
              </optgroup>
            ))}
          </Select>
        </Field>
      </div>

      {error && <ErrorNote message={error} onRetry={reload} />}

      {initial ? (
        <Spinner label="Loading the log" />
      ) : entries.length === 0 ? (
        <EmptyState title="Nothing recorded for this filter" hint="Try clearing the entity or action filter." />
      ) : (
        <>
          {days.map(({ day, rows }) => (
            <section key={day} className="aud-day">
              <h2>{day}</h2>
              <ul className="aud-list">
                {rows.map((entry) => {
                  const id = String(entry.id);
                  const open = expanded === id;
                  return (
                    <li key={id}>
                      <button type="button" className="aud-row" onClick={() => setExpanded(open ? null : id)} aria-expanded={open}>
                        <span className="aud-time num">{dateTime(entry.created_at).split(", ")[1] ?? dateTime(entry.created_at)}</span>
                        <span className={`aud-action${UNDOING.test(entry.action) ? " is-danger" : ""}`}>{ACTION_LABEL[entry.action] ?? entry.action}</span>
                        <span className="aud-actor">
                          {entry.actor_username}
                          <Pill tone="neutral">{entry.actor_role}</Pill>
                        </span>
                        <span className="aud-entity num" title={entry.entity_id}>{entityLabel(entry)}</span>
                      </button>
                      {open && (
                        <dl className="aud-detail">
                          {Object.entries(entry.details ?? {}).map(([k, v]) => (
                            <Fragment key={k}><dt>{titleCase(k.replace(/_paise$/, ""))}</dt><dd>{shown(k, v)}</dd></Fragment>
                          ))}
                          <dt>Record</dt><dd className="num">{entry.entity_id}</dd>
                        </dl>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}

          <div className="aud-pager">
            <Button onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0}>
              Newer
            </Button>
            <span className="num">
              {page * limit + 1}–{page * limit + entries.length}
            </span>
            <Button onClick={() => setPage((p) => p + 1)} disabled={!hasOlder}>
              Older
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
