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
import { useState } from "react";
import { useQuery } from "../lib/useQuery";
import { dateTime, titleCase } from "../lib/format";
import { Button, EmptyState, ErrorNote, Field, Input, Pill, Select, Spinner } from "../components/ui";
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

const ENTITY_TYPES = ["", "bill", "table_session", "user", "catalog_item", "category", "kitchen_ticket", "website_order", "restaurant_table"];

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
    action: actionFilter.trim(),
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
            {ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {t ? titleCase(t) : "Everything"}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Action starts with">
          <Input
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
              setPage(0);
            }}
            placeholder="e.g. bill. or staff."
          />
        </Field>
      </div>

      {error && <ErrorNote message={error} onRetry={reload} />}

      {initial ? (
        <Spinner label="Loading the log" />
      ) : entries.length === 0 ? (
        <EmptyState icon="🔒" title="Nothing recorded for this filter" hint="Try clearing the entity or action filter." />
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
                        <span className="aud-action">{entry.action}</span>
                        <span className="aud-actor">
                          {entry.actor_username}
                          <Pill tone="neutral">{entry.actor_role}</Pill>
                        </span>
                        <span className="aud-entity num" title={entry.entity_id}>{entityLabel(entry)}</span>
                      </button>
                      {open && (
                        <pre className="aud-detail">{JSON.stringify(entry.details ?? {}, null, 2)}</pre>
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
