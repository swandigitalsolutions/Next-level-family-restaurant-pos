/** Shapes returned by the POS server. Mirrors the row mappers in
 *  aws/backend/src/handlers/callable/queries.ts — keep the two in step. */

export type Role = "admin" | "manager" | "owner" | "billing" | "kitchen" | "cafe_billing" | "waiter";

export type Kind = "food" | "alcohol" | "cafe";

export interface Category {
  id: string;
  name: string;
  status: string;
  sort_order: number;
  kind: Kind;
  sales_channel: string;
}

export interface CatalogItem {
  id: string;
  name: string;
  category_id: string;
  category_name: string;
  price: number;
  /** null means "not stock-tracked" — distinct from 0, which means sold out. */
  stock_qty: number | null;
  description: string | null;
  brand: string | null;
  bottle_size: string | null;
  tax_rate: number;
  status: string;
  kind: Kind;
  image_url: string | null;
}

export interface TableRow {
  id: string;
  table_no: string;
  seats: number;
  status: "available" | "open";
  session_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  opened_at: string | null;
  subtotal: number;
  tax: number;
  grand_total: number;
  /** V3: what Settle charges at the default GST, rounded (the tile shows it). */
  payable?: number;
  item_count: number;
  /** R1-18: orders on this table waiting to be accepted. */
  pending?: number;
}

export interface SessionLine {
  item_kind: Kind;
  item_id: string | null;
  item_name: string;
  brand: string;
  bottle_size: string;
  price: number;
  qty: number;
  tax_rate: number;
  line_total: number;
  /** The waiter order this line came from (FEAT-W). The till sends it back on
   * save, so a cancel can take exactly that order's lines off. Never printed. */
  order_ref?: string | null;
  /** A waiter's note on this line (on QR order lines). */
  note?: string | null;
}

export interface TableSession {
  id: string;
  table_id: string;
  table_no: string;
  customer_name: string;
  customer_phone: string;
  status: string;
  opened_at: string | null;
  items: SessionLine[];
  subtotal: number;
  tax: number;
  grand_total: number;
  /** Server version of the bill (migration 017); a save must name it. */
  version?: number;
  /** #71: per item id, how many the kitchen has served - locked on the bill. */
  served?: Record<string, number>;
  order_nos?: Record<string, string>; // order ref -> its number, to label a table's rounds
}

export interface BillLine {
  item_name: string;
  brand: string;
  bottle_size: string;
  price: number;
  qty: number;
  tax_rate: number;
  line_total: number;
}

export interface Bill {
  id: string;
  bill_no: string;
  type: "FOOD" | "ALCOHOL" | "CAFE";
  source: string | null;
  customer_name: string;
  customer_phone: string;
  subtotal: number;
  discount: number;
  tax: number;
  /** Rounds the payable to whole rupees (migration 014); 0 on older bills. */
  round_off: number;
  grand_total: number;
  /** AC Hall and Packing charges on a food bill (migration 023); 0 or absent otherwise. */
  ac_charge?: number;
  packing_charge?: number;
  payment_method: string;
  status: string;
  created_at: string | null;
  website_order_no: string | null;
  items: BillLine[];
  /** Only from getBill, for the tax invoice: the table it was settled from, and who billed it. */
  table_no?: string | null;
  cashier?: string | null;
  /** Set when the bill has been cancelled. The bill still exists and is still
      shown — it simply no longer counts towards takings. See billing.voidBill
      and db/migrations/004_bill_voids.sql. */
  voided?: boolean;
  /** #70: the bill's month is saved as its report; it can no longer be cancelled. */
  month_closed?: boolean;
  void_reason?: string | null;
  voided_by?: string | null;
  voided_at?: string | null;
}

export interface OrderSummary {
  id: string;
  bill_no: string;
  type: string;
  customer_name: string;
  created_at: string;
  grand_total: number;
  payment_method: string;
  status: string;
  /** Set when the bill has been cancelled. The bill still exists and is still
      shown — it simply no longer counts towards takings. See billing.voidBill
      and db/migrations/004_bill_voids.sql. */
  voided?: boolean;
  void_reason?: string | null;
  voided_by?: string | null;
  voided_at?: string | null;
}

export type QrStatus = "NEW" | "ACCEPTED" | "PREPARING" | "READY" | "SERVED" | "CANCELLED" | "REJECTED";

export interface QrOrder {
  id: string;
  order_no: string;
  public_ref: string;
  /** #75: when a manager is called for it (created + ORDER_ESCALATE_MIN). */
  escalated_at?: string;
  table_id: string;
  table_label: string;
  customer_name: string;
  note: string | null;
  status: QrStatus;
  /** The order's status with the kitchen's progress folded in (what the guest
   * sees). Optional so an older server still renders. */
  effective_status?: QrStatus;
  kitchen_ticket_id: string | null;
  kitchen_status: string | null;
  subtotal: number;
  tax: number;
  grand_total: number;
  pushed_to_bill: number;
  table_session_id: string | null;
  created_at: string | null;
  /** Last change; for a served order, when it was served. */
  updated_at?: string | null;
  items: SessionLine[];
  /** FEAT-W: who placed it. Optional so an older server still renders. */
  origin?: "guest" | "waiter";
  waiter_username?: string | null;
  reject_reason?: string | null;
  resubmitted_from?: string | null;
  /** 25 Dec 2026: the waiter edited it while it was still pending. */
  edited_at?: string | null;
}

/** A waiter's request to edit or delete an accepted order, waiting for billing (queries.qrAdminOrders). */
export interface ChangeRequest {
  id: string;
  kind: "edit" | "delete";
  order_ref: string;
  order_no: string;
  table_no: string;
  waiter: string | null;
  reason: string | null;
  requested_at: string | null;
  added: Array<{ name: string; qty: number; note: string }>;
  removed: Array<{ name: string; qty: number }>;
  /** The order's total after the edit; null for a delete. */
  new_total: number | null;
}

export type WebsiteStatus =
  | "PENDING_PAYMENT"
  | "CONFIRMED"
  | "PREPARING"
  | "READY"
  | "COMPLETED"
  | "CANCELLED"
  | "PAYMENT_FAILED";

export interface WebsiteOrder {
  id: string;
  ref: string;
  status: WebsiteStatus;
  payment_status: string;
  customer_name: string;
  customer_phone: string;
  fulfillment: { type: string; pickup_at: string | null; notes: string };
  items: Array<{ item_name: string; kind: string; qty: number; unit_price_paise: number; line_total_paise: number }>;
  total_paise: number;
  advance_paise: number;
  balance_paise: number;
  paid_paise: number;
  settled_bill_nos: string[];
  bill_status: "billed" | "unbilled";
  kitchen_ticket_id: string | null;
  kitchen_status: string | null;
  created_at: string | null;
  confirmed_at: string | null;
}

/** CANCELLED: reception cancelled the order after accepting it (migration 006).
 * Never in the kitchen's open list; it only appears in history. */
export type TicketStatus = "QUEUED" | "PREPARING" | "READY" | "DONE" | "CANCELLED";

export interface KitchenTicket {
  id: string;
  source: "qr" | "website" | "counter";
  source_id: string;
  ref: string;
  /** The day's KOT number, "K-0042" (#39); null on tickets from before it existed. */
  kot_no?: string | null;
  table_label: string | null;
  customer_name: string;
  items: Array<{ name: string; kind: string; qty: number; note: string }>;
  status: TicketStatus;
  note: string;
  accepted_by: string;
  /** The waiter who took the order; null for guest and website orders. */
  ordered_by?: string | null;
  created_at: string | null;
  ready_at: string | null;
  done_at: string | null;
  /** 25 Dec 2026: when billing last approved a waiter's edit, what it changed, and whether a cook has tapped Seen since. */
  edited_at?: string | null;
  edit_changes?: TicketEditChanges | null;
  edit_seen?: boolean;
}
export interface TicketEditChanges {
  added?: Array<{ itemId?: string; name: string; qty: number; note?: string }>;
  removed?: Array<{ itemId?: string; name: string; qty: number }>;
}

export interface Staff {
  /** The API returns `id` on the way OUT but expects `uid` on the way IN
      (staffAdmin.publicUser vs the handler bodies). Read id, send uid. */
  id: string;
  username: string;
  full_name: string;
  phone: string;
  role: Role;
  status: string;
  created_at?: string | null;
}

export interface AuditEntry {
  id: number | string;
  actor_id: string;
  actor_username: string;
  actor_role: string;
  action: string;
  entity_type: string;
  entity_id: string;
  details: unknown;
  created_at: string;
}

export interface DashboardStats {
  food_sales_today: number;
  alcohol_sales_today: number;
  cafe_sales_today: number;
  total_sales_today: number;
  food_bills_today: number;
  alcohol_bills_today: number;
  cafe_bills_today: number;
  total_bills_today: number;
  trend: Array<{ date?: string; day?: string; total?: number; sales?: number }>;
  payment_mix: Array<{ method: string; total: number; count?: number }>;
  top_items: Array<{ name: string; qty: number; total?: number; revenue?: number }>;
  hourly_flow: Array<{ hour: number; total?: number; sales?: number; count?: number }>;
  recent_orders: OrderSummary[];
  menu_summary: Record<string, number>;
}

export interface QrAdminTable {
  id: string;
  table_no: string;
  seats: number;
  status: string;
  qr_token: string;
  open_orders: number;
  new_orders: number;
  menu_url: string;
  /** The open bill's running total; null when the table is free (#23). */
  bill: number | null;
}

/* ── waiter tablet (FEAT-W) ─────────────────────────────────────────────── */

/** What the waiter sees: labels only, from the order and its kitchen ticket. */
export type WaiterStatus = "PENDING" | "ACCEPTED" | "PREPARING" | "READY" | "COMPLETED" | "REJECTED" | "CANCELLED";

export interface WaiterTable {
  id: string;
  table_no: string;
  seats: number;
  state: "free" | "pending" | "occupied";
  my_orders: Array<{ ref: string; order_no: string; display_status: WaiterStatus }>;
}

export interface WaiterMenuItem {
  id: string;
  kind: "food" | "alcohol";
  name: string;
  price: number;
  tax_rate: number;
  brand: string | null;
  bottle_size: string | null;
  image_url: string | null;
  available: boolean;
}

export interface WaiterOrder {
  ref: string;
  order_no: string;
  table_id: string;
  table_no: string;
  status: QrStatus;
  kitchen_status: string | null;
  display_status: WaiterStatus;
  items: Array<{ id: string; name: string; kind: string; qty: number; price: number; tax_rate: number; line_total: number; note: string | null }>;
  note: string | null;
  subtotal: number;
  tax: number;
  grand_total: number;
  reject_reason: string | null;
  resubmitted_from: string | null;
  resubmitted_from_no: string | null;
  created_at: string | null;
  deduplicated?: boolean;
  /** 25 Dec 2026: edited while pending; a request waiting for billing; billing's last decision on one. */
  edited?: boolean;
  pending_request?: { id: string; kind: "edit" | "delete"; requested_at: string | null } | null;
  last_decision?: { kind: "edit" | "delete"; status: "APPROVED" | "REJECTED"; note: string | null; at: string | null } | null;
}

export interface WaiterActivity {
  from: string;
  to: string;
  waiters: Array<{ uid: string; username: string; full_name: string; orders: number; accepted: number; rejected: number; cancelled: number; pending: number }>;
  entries: Array<{ id: number; actor_username: string | null; action: string; entity_id: string | null; details: Record<string, unknown> | null; created_at: string }>;
}

/** reports.gstReport: taxable value and tax per GST rate over a date range. */
export interface GstReport {
  from: string;
  to: string;
  bills: number;
  /** FOOD_CAFE rows carry CGST/SGST halves; ALCOHOL rows one tax figure (cgst/sgst null). */
  rows: Array<{ group: "FOOD_CAFE" | "ALCOHOL"; rate: number; taxable: number; cgst: number | null; sgst: number | null; tax: number }>;
  totals: { taxable: number; cgst: number; sgst: number; tax: number };
}

/** reports.dayEnd: the Z report for one restaurant day. */
export interface DayEndReport {
  date: string;
  /** ac_charge / packing_charge: AC Hall and Packing charges on food bills (25 Dec 2026). */
  totals: { bills: number; gross: number; discount: number; tax: number; round_off: number; net: number; ac_charge?: number; packing_charge?: number };
  by_payment: Array<{ key: string; bills: number; net: number }>;
  by_type: Array<{ key: string; bills: number; net: number }>;
  voided: { count: number; amount: number; bills: Array<{ bill_no: string; type: string; grand_total: number; reason: string; voided_by: string | null; voided_at: string }> };
}

/** reports.monthReport (owner): one month, built on the day-end and GST figures. */
export interface MonthReport {
  month: string;
  totals: DayEndReport["totals"] & { cgst: number; sgst: number };
  by_payment: DayEndReport["by_payment"];
  gst: GstReport["rows"];
  by_day: Array<{ date: string; bills: number; net: number; tax: number }>;
  top_items: Array<{ name: string; qty: number; amount: number }>;
  bills: Array<{ bill_no: string; created_at: string; grand_total: number; payment_method: string | null; source: string; table_no: string | null }>;
  /** #70-b: more bills than the server's cap; `bills` is the first part. */
  bills_capped?: boolean;
  /** #76: bills settled to the owner's account — not in sales; their value. */
  cancelled?: { bills: number; value: number }; // B17
  owner_account?: { bills: number; value: number };
  owner_bills?: OwnerAccountBill[];
}

/** #76: one bill settled to the owner's account (reports.ownerAccount). */
export interface OwnerAccountBill {
  id: string;
  bill_no: string;
  date: string;
  created_at: string;
  items: Array<{ itemName: string; qty: number; lineTotal: number }>;
  value: number;
  settled_by: string;
  note: string | null;
  cancelled: { reason: string; by: string; at: string } | null; // L1: still listed, not counted
}

/** reports.monthlyArchives (owner): the closed months saved as PDFs, and the database size. */
export interface MonthlyArchives {
  months: Array<{ month: string; created_at: string }>;
  storage: { used_mb: number; limit_mb: number | null; warn: boolean };
}

/* ── #80 owner dashboard ────────────────────────────────────────────────── */

export type DashRange = "today" | "7d" | "30d" | "month";
export interface DashKpis { net: number; bills: number; avg: number; discount: number; voids: number; voided: number }
export interface OwnerDash {
  range: DashRange;
  from: string;
  to: string;
  kpis: { now: DashKpis; prev: DashKpis; week_ago: DashKpis | null };
  /** #76: not charged, not in sales. */
  owner_account?: { bills: number; value: number };
  by_hour: Array<{ hour: number; net: number }>;
  by_type: Array<{ key: string; bills: number; net: number }>;
  by_payment: Array<{ key: string; bills: number; net: number }>;
  tables: Array<{ table_no: string | null; source?: string | null; bills: number; net: number }>; // B14: no table = counter/cafe/website
  /** Owner only: the server leaves these out for admin and manager. */
  trend?: Array<{ date: string; net: number }>;
  top_items?: Array<{ name: string; qty: number; amount: number }>;
  slow_items?: Array<{ name: string; qty: number }>;
}
