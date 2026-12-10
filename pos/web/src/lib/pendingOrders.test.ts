/** The catch-up read asks only for what is still waiting, per channel. */
import { describe, test, expect, beforeEach, vi } from "vitest";

const callable = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("./api", () => ({ callable: (...args: unknown[]) => callable.fn(...args) }));

import { fetchPendingOrders } from "./pendingOrders";

beforeEach(() => callable.fn.mockReset());

describe("what counts as waiting", () => {
  test("reception: NEW QR orders from any date, keyed like the live event", async () => {
    callable.fn.mockResolvedValue({ orders: [{ public_ref: "abc", created_at: "2026-11-23T12:00:00.000Z" }] });
    await expect(fetchPendingOrders("live_orders")).resolves.toEqual([
      { key: "qr_order.created:abc", createdAt: "2026-11-23T12:00:00.000Z" },
    ]);
    expect(callable.fn).toHaveBeenCalledWith("queries", "qrAdminOrders", { status: "NEW", scope: "all" });
  });

  test("#75 manager: orders escalated to them, keyed like the escalation event, at the time they escalated", async () => {
    callable.fn.mockResolvedValue({ orders: [{ public_ref: "abc", created_at: "2026-11-23T12:00:00.000Z", escalated_at: "2026-11-23T12:05:00.000Z" }] });
    await expect(fetchPendingOrders("escalation")).resolves.toEqual([
      { key: "qr_order.escalated:abc", createdAt: "2026-11-23T12:05:00.000Z" },
    ]);
    expect(callable.fn).toHaveBeenCalledWith("queries", "qrAdminOrders", { status: "NEW", scope: "all" });
  });

  test("kitchen: only QUEUED tickets, because a cook has already started the rest", async () => {
    callable.fn.mockResolvedValue({
      tickets: [
        { id: "kt_1", status: "QUEUED", created_at: "2026-11-23T12:00:00.000Z" },
        { id: "kt_2", status: "PREPARING", created_at: "2026-11-23T12:00:00.000Z" },
        { id: "kt_3", status: "READY", created_at: "2026-11-23T12:00:00.000Z" },
      ],
    });
    const out = await fetchPendingOrders("kitchen");
    expect(out.map((o) => o.key)).toEqual(["ticket.created:kt_1"]);
  });

  test("website: no request while the feature is switched off", async () => {
    await expect(fetchPendingOrders("website_orders")).resolves.toEqual([]);
    expect(callable.fn).not.toHaveBeenCalled();
  });
});
