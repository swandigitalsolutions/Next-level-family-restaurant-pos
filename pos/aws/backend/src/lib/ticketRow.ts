/** A kitchen ticket as the kitchen screen sees it: no money (README rule 4). */
export const kitchenTicketRow = (r: any) => ({
  id: r.id, source: r.source, source_id: r.source_id, ref: r.ref, table_label: r.table_label ?? null, customer_name: r.customer_name ?? "",
  // #39: the day's KOT number, K-0001...; null on tickets from before it existed.
  kot_no: r.kot_no ? `K-${String(r.kot_no).padStart(4, "0")}` : null,
  items: (r.items || []).map((it: any) => ({ name: it.name, kind: it.kind, qty: Number(it.qty) || 0, note: it.note ?? "" })),
  status: r.status, note: r.note ?? "", accepted_by: r.accepted_by_username ?? "",
  // The waiter who took the order (FEAT-W); null for guest and website orders.
  ordered_by: r.ordered_by_username ?? null,
  created_at: r.created_at ? new Date(r.created_at).toISOString() : null, ready_at: r.ready_at ? new Date(r.ready_at).toISOString() : null, done_at: r.done_at ? new Date(r.done_at).toISOString() : null,
  // 25 Dec 2026: the last approved waiter edit, what it changed, and whether a cook has seen it.
  edited_at: r.edited_at ? new Date(r.edited_at).toISOString() : null,
  edit_changes: r.edit_changes ?? null,
  edit_seen: !!(r.edited_at && r.edit_seen_at && new Date(r.edit_seen_at).getTime() >= new Date(r.edited_at).getTime()),
});
