/**
 * The one status a waiter sees for their order, from the order and its
 * kitchen ticket. Labels only: the database keeps its own states.
 *   NEW -> PENDING; REJECTED; CANCELLED (or a cancelled ticket);
 *   accepted -> ACCEPTED, then the kitchen's PREPARING / READY;
 *   handed over (ticket DONE) or put on a bill by hand (SERVED) -> COMPLETED.
 */
export type WaiterDisplayStatus = "PENDING" | "ACCEPTED" | "PREPARING" | "READY" | "COMPLETED" | "REJECTED" | "CANCELLED";

export function waiterDisplayStatus(o: { status?: string | null; kitchen_status?: string | null }): WaiterDisplayStatus {
  const s = String(o.status ?? "NEW").toUpperCase();
  const k = String(o.kitchen_status ?? "").toUpperCase();
  if (s === "NEW") return "PENDING";
  if (s === "REJECTED") return "REJECTED";
  if (s === "CANCELLED" || k === "CANCELLED") return "CANCELLED";
  if (s === "SERVED" || k === "DONE") return "COMPLETED";
  if (k === "READY") return "READY";
  if (k === "PREPARING") return "PREPARING";
  return "ACCEPTED";
}
