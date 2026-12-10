/**
 * What is waiting for someone right now, read from the server.
 *
 * WebSocket events are not stored: an event sent while a screen is offline is
 * simply gone. PostgreSQL is the record, so after every (re)connect the
 * realtime client asks it what is still waiting on each channel it is
 * subscribed to.
 */
import { callable } from "./api";
import { FEATURES } from "./features";
import type { KitchenTicket, QrOrder, WebsiteOrder } from "./types";

export type ServerChannel = "live_orders" | "website_orders" | "kitchen" | "waiter" | "escalation";

export interface PendingOrder {
  /** Same identity as the live event for this order, so it rings only once. */
  key: string;
  createdAt: string | null;
}

export type PendingFetcher = (channel: ServerChannel) => Promise<PendingOrder[]>;

export const alarmKey = (type: string, id: string): string => `${type}:${id}`;

export const fetchPendingOrders: PendingFetcher = async (channel) => {
  // A waiter's own orders never ring; the tablet refetches them on resync.
  if (channel === "waiter") return [];
  if (channel === "live_orders") {
    // scope "all": an order placed before midnight is still waiting after it.
    const out = await callable<{ orders: QrOrder[] }>("queries", "qrAdminOrders", { status: "NEW", scope: "all" });
    return out.orders.map((o) => ({ key: alarmKey("qr_order.created", o.public_ref), createdAt: o.created_at }));
  }
  if (channel === "escalation") {
    // #75: the server returns a manager only the orders escalated to them.
    const out = await callable<{ orders: QrOrder[] }>("queries", "qrAdminOrders", { status: "NEW", scope: "all" });
    return out.orders.map((o) => ({ key: alarmKey("qr_order.escalated", o.public_ref), createdAt: o.escalated_at ?? o.created_at }));
  }
  if (channel === "kitchen") {
    const out = await callable<{ tickets: KitchenTicket[] }>("queries", "listKitchenTickets", { scope: "open" });
    return out.tickets
      .filter((t) => t.status === "QUEUED")
      .map((t) => ({ key: alarmKey("ticket.created", t.id), createdAt: t.created_at }));
  }
  if (!FEATURES.websiteOrders) return [];
  const out = await callable<{ orders: WebsiteOrder[] }>("queries", "listWebsiteOrders", { status: "CONFIRMED" });
  return out.orders.map((o) => ({ key: alarmKey("order.confirmed", o.ref), createdAt: o.created_at }));
};
