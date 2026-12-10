/**
 * Events are not stored. An order placed while a screen was offline has to be
 * found in the database when it comes back, and ring exactly once.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { RealtimeClient, RESYNC_EVENT, type RealtimeEvent } from "./realtime";
import type { PendingOrder, ServerChannel } from "./pendingOrders";
import { alarmEngine } from "../alarm/soundEngine";

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  url: string;

  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
  }
  close() {
    this.closed = true;
  }
  push(payload: object) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const T0 = Date.parse("2026-11-23T12:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const qr = (ref: string, seconds: number): PendingOrder => ({ key: `qr_order.created:${ref}`, createdAt: at(seconds) });
const ticket = (id: string, seconds: number): PendingOrder => ({ key: `ticket.created:${id}`, createdAt: at(seconds) });

let ring: ReturnType<typeof vi.spyOn>;
let waiting: Record<ServerChannel, PendingOrder[]>;
let fetchPending: ReturnType<typeof vi.fn>;
let live: RealtimeClient;
let events: RealtimeEvent[];

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const greet = async (channels: ServerChannel[], seconds = 0) => {
  FakeSocket.last!.onopen?.();
  FakeSocket.last!.push({ type: "connected", channels, serverTime: at(seconds) });
  await flush();
};
const dropAndReturn = async (channels: ServerChannel[], seconds: number) => {
  FakeSocket.last!.onclose?.({ code: 1006 });
  window.dispatchEvent(new Event("online"));
  await greet(channels, seconds);
};
const resyncs = () => events.filter((e) => e.type === RESYNC_EVENT);

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket as unknown as typeof WebSocket);
  vi.stubGlobal("location", { protocol: "http:", host: "pos.local" } as Location);
  ring = vi.spyOn(alarmEngine, "ring").mockImplementation(() => {});
  ring.mockClear();
  waiting = { live_orders: [], kitchen: [], website_orders: [], waiter: [], escalation: [] };
  fetchPending = vi.fn(async (channel: ServerChannel) => waiting[channel]);
  live = new RealtimeClient(fetchPending as never);
  events = [];
  live.onEvent((event) => events.push(event));
  live.connect("session-token");
});

afterEach(() => {
  live.disconnect();
  vi.unstubAllGlobals();
});

describe("missed orders", () => {
  test("orders already waiting at sign-in do not ring", async () => {
    waiting.live_orders = [qr("old", -60)];
    await greet(["live_orders"]);
    expect(ring).not.toHaveBeenCalled();
    expect(resyncs()).toHaveLength(1);
  });

  test("a QR order placed during the outage rings reception and refreshes the board", async () => {
    await greet(["live_orders"]);
    waiting.live_orders = [qr("missed", 10)];
    await dropAndReturn(["live_orders"], 20);
    expect(ring).toHaveBeenCalledTimes(1);
    expect(ring).toHaveBeenCalledWith("qr");
    expect(resyncs().at(-1)!.missed).toEqual({ qr: 1 });
  });

  test("a ticket accepted during the outage rings the kitchen", async () => {
    await greet(["kitchen"]);
    waiting.kitchen = [ticket("kt_9", 10)];
    await dropAndReturn(["kitchen"], 20);
    expect(ring).toHaveBeenCalledWith("kitchen");
    expect(resyncs().at(-1)!.missed).toEqual({ kitchen: 1 });
  });

  test("many orders missed at once ring one alarm and are all counted", async () => {
    await greet(["live_orders"]);
    waiting.live_orders = Array.from({ length: 25 }, (_, i) => qr(`burst-${i}`, 10 + i));
    await dropAndReturn(["live_orders"], 60);
    expect(ring).toHaveBeenCalledTimes(1);
    expect(resyncs().at(-1)!.missed).toEqual({ qr: 25 });
  });

  test("each channel rings its own alarm on a manager's screen", async () => {
    await greet(["live_orders", "kitchen"]);
    waiting.live_orders = [qr("q1", 10)];
    waiting.kitchen = [ticket("t1", 11)];
    await dropAndReturn(["live_orders", "kitchen"], 20);
    expect(ring).toHaveBeenCalledWith("qr");
    expect(ring).toHaveBeenCalledWith("kitchen");
    expect(ring).toHaveBeenCalledTimes(2);
  });

  test("#75/B9 a manager back online: a missed escalation rings, a missed ticket does not", async () => {
    const mgr = async (seconds: number) => {
      FakeSocket.last!.onopen?.();
      FakeSocket.last!.push({ type: "connected", channels: ["escalation", "kitchen"], alarms: ["escalation"], serverTime: at(seconds) });
      await flush();
    };
    await mgr(0);
    waiting.escalation = [{ key: "qr_order.escalated:q1", createdAt: at(10) }];
    waiting.kitchen = [ticket("t1", 11)];
    FakeSocket.last!.onclose?.({ code: 1006 });
    window.dispatchEvent(new Event("online"));
    await mgr(20);
    expect(ring).toHaveBeenCalledTimes(1);
    expect(ring).toHaveBeenCalledWith("qr");
  });

  test("an order someone else already handled does not ring, but the board refreshes", async () => {
    await greet(["live_orders"]);
    await dropAndReturn(["live_orders"], 20);
    expect(ring).not.toHaveBeenCalled();
    expect(resyncs()).toHaveLength(2);
  });
});

describe("no duplicate alerts", () => {
  test("repeated reconnects never ring again for the same order", async () => {
    await greet(["kitchen"]);
    waiting.kitchen = [ticket("kt_1", 10)];
    for (let i = 0; i < 5; i++) await dropAndReturn(["kitchen"], 20 + i);
    expect(ring).toHaveBeenCalledTimes(1);
  });

  test("an order heard live does not ring again in the catch-up read", async () => {
    await greet(["live_orders"]);
    FakeSocket.last!.push({ channel: "live_orders", type: "qr_order.created", ref: "heard" });
    expect(ring).toHaveBeenCalledTimes(1);
    waiting.live_orders = [qr("heard", 5)];
    await dropAndReturn(["live_orders"], 20);
    expect(ring).toHaveBeenCalledTimes(1);
  });

  test("an order found in the read that then arrives live rings once", async () => {
    await greet(["live_orders"]);
    waiting.live_orders = [qr("both", 10)];
    await dropAndReturn(["live_orders"], 20);
    FakeSocket.last!.push({ channel: "live_orders", type: "qr_order.created", ref: "both" });
    expect(ring).toHaveBeenCalledTimes(1);
  });

  test("a replaced socket cannot deliver events or trigger a reconnect", async () => {
    await greet(["live_orders"]);
    const old = FakeSocket.last!;
    const oldMessage = old.onmessage;
    const oldClose = old.onclose;
    old.onclose?.({ code: 1006 });
    window.dispatchEvent(new Event("online"));
    const current = FakeSocket.last!;
    expect(current).not.toBe(old);
    current.onopen?.();
    oldMessage?.({ data: JSON.stringify({ channel: "live_orders", type: "qr_order.created", ref: "ghost" }) });
    oldClose?.({ code: 1006 });
    expect(ring).not.toHaveBeenCalled();
    expect(live.getState()).toBe("connected");
    expect(FakeSocket.last).toBe(current);
  });
});

describe("restarts and repeated failures", () => {
  test("a failed read (server still starting) is retried and the order still rings", async () => {
    await greet(["kitchen"]);
    vi.useFakeTimers();
    try {
      fetchPending.mockRejectedValueOnce(new Error("503"));
      waiting.kitchen = [ticket("kt_late", 10)];
      FakeSocket.last!.onclose?.({ code: 1006 });
      window.dispatchEvent(new Event("online"));
      FakeSocket.last!.onopen?.();
      FakeSocket.last!.push({ type: "connected", channels: ["kitchen"], serverTime: at(20) });
      await vi.advanceTimersByTimeAsync(0);
      expect(ring).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(ring).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a screen whose very first read failed still rings for what came after it joined", async () => {
    fetchPending.mockRejectedValueOnce(new Error("offline"));
    await greet(["live_orders"]);
    waiting.live_orders = [qr("old", -30), qr("after-join", 10)];
    await dropAndReturn(["live_orders"], 20);
    expect(ring).toHaveBeenCalledTimes(1);
    expect(resyncs().at(-1)!.missed).toEqual({ qr: 1 });
  });

  test("a reconnect during a slow read triggers one more read, never two at once", async () => {
    await greet(["kitchen"]);
    let release!: (orders: PendingOrder[]) => void;
    fetchPending.mockImplementationOnce(() => new Promise<PendingOrder[]>((resolve) => (release = resolve)));
    const before = fetchPending.mock.calls.length;
    await dropAndReturn(["kitchen"], 20);
    waiting.kitchen = [ticket("kt_during", 25)];
    await dropAndReturn(["kitchen"], 30);
    expect(fetchPending.mock.calls.length).toBe(before + 1);
    release([]);
    await flush();
    expect(fetchPending.mock.calls.length).toBe(before + 2);
    expect(ring).toHaveBeenCalledTimes(1);
  });

  test("sockets that open and drop without a greeting keep backing off", () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
    try {
      for (let i = 0; i < 4; i++) {
        FakeSocket.last!.onopen?.();
        FakeSocket.last!.onclose?.({ code: 1006 });
        vi.advanceTimersByTime(16_000);
      }
      const fifth = FakeSocket.last!;
      fifth.onopen?.();
      fifth.onclose?.({ code: 1006 });
      vi.advanceTimersByTime(7_900);
      expect(FakeSocket.last).toBe(fifth); // still waiting: the delay is now 8 s
      vi.advanceTimersByTime(200);
      expect(FakeSocket.last).not.toBe(fifth);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  test("a greeting resets the back-off", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      for (let i = 0; i < 4; i++) {
        FakeSocket.last!.onopen?.();
        FakeSocket.last!.onclose?.({ code: 1006 });
        vi.advanceTimersByTime(16_000);
      }
      FakeSocket.last!.onopen?.();
      FakeSocket.last!.push({ type: "connected", channels: [], serverTime: at(0) });
      await vi.advanceTimersByTimeAsync(0);
      const greeted = FakeSocket.last!;
      greeted.onclose?.({ code: 1006 });
      vi.advanceTimersByTime(600);
      expect(FakeSocket.last).not.toBe(greeted);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  test("a read that finishes after sign-out does nothing", async () => {
    await greet(["kitchen"]);
    let release!: (orders: PendingOrder[]) => void;
    fetchPending.mockImplementationOnce(() => new Promise<PendingOrder[]>((resolve) => (release = resolve)));
    await dropAndReturn(["kitchen"], 20);
    const count = resyncs().length;
    live.disconnect();
    release([ticket("kt_gone", 10)]);
    await flush();
    expect(ring).not.toHaveBeenCalled();
    expect(resyncs()).toHaveLength(count);
  });

  test("a different sign-in on the tablet starts clean", async () => {
    await greet(["kitchen"]);
    waiting.kitchen = [ticket("kt_before", 10)];
    live.disconnect();
    live.connect("next-person");
    await greet(["kitchen"], 30);
    expect(ring).not.toHaveBeenCalled();
  });

  test("the same session reopening its socket still catches up", async () => {
    await greet(["kitchen"]);
    live.disconnect();
    waiting.kitchen = [ticket("kt_gap", 10)];
    live.connect("session-token");
    await greet(["kitchen"], 20);
    expect(ring).toHaveBeenCalledTimes(1);
  });

  test("a board listener that throws cannot stop the others refreshing", async () => {
    const after = vi.fn();
    live.onEvent(() => {
      throw new Error("board failed");
    });
    live.onEvent(after);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    await greet(["kitchen"]);
    quiet.mockRestore();
    expect(after).toHaveBeenCalledTimes(1);
  });
});

/* FEAT-W: the waiter tablet's channel is caught up on reconnect like the
   others, and the tablet refreshes - but nothing on it ever rings. */
describe("the waiter channel", () => {
  test("a waiter's own order updates never ring, live or after an outage", async () => {
    await greet(["waiter"]);
    FakeSocket.last!.push({ channel: "waiter", type: "waiter_order.accepted", ref: "r1", serverTime: at(5) });
    await flush();
    waiting.waiter = [{ key: "waiter_order.accepted:r2", createdAt: at(10) }];
    await dropAndReturn(["waiter"], 20);
    expect(fetchPending).toHaveBeenCalledWith("waiter");
    expect(ring).not.toHaveBeenCalled();
    expect(resyncs().length).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.type === "waiter_order.accepted")).toBe(true);
  });
});

/* FW-02: reception kept ringing every 20 s after the only NEW order was
   cancelled by its waiter or rejected on another till. When a quiet status
   frame arrives on a channel that is still ringing, the client re-reads what
   is waiting there and stops the alarm once nothing is. */
describe("a ringing alarm with nothing left to answer", () => {
  test("stops when a status frame leaves no NEW order on the channel", async () => {
    await greet(["live_orders"]);
    const ringing = vi.spyOn(alarmEngine, "isRinging").mockReturnValue(true);
    const ack = vi.spyOn(alarmEngine, "acknowledge").mockImplementation(() => {});
    waiting.live_orders = [];
    FakeSocket.last!.push({ channel: "live_orders", type: "qr_order.status", ref: "r1", status: "CANCELLED", serverTime: at(5) });
    await flush();
    expect(ack).toHaveBeenCalledWith("qr");
    ringing.mockRestore(); ack.mockRestore();
  });

  test("keeps ringing while another NEW order is still waiting", async () => {
    await greet(["live_orders"]);
    const ringing = vi.spyOn(alarmEngine, "isRinging").mockReturnValue(true);
    const ack = vi.spyOn(alarmEngine, "acknowledge").mockImplementation(() => {});
    waiting.live_orders = [qr("still-new", 3)];
    FakeSocket.last!.push({ channel: "live_orders", type: "qr_order.status", ref: "r1", status: "REJECTED", serverTime: at(5) });
    await flush();
    expect(ack).not.toHaveBeenCalled();
    ringing.mockRestore(); ack.mockRestore();
  });

  test("does not ask the server at all when that alarm is not ringing", async () => {
    await greet(["live_orders"]);
    const ringing = vi.spyOn(alarmEngine, "isRinging").mockReturnValue(false);
    fetchPending.mockClear();
    FakeSocket.last!.push({ channel: "live_orders", type: "qr_order.status", ref: "r1", status: "ACCEPTED", serverTime: at(5) });
    await flush();
    expect(fetchPending).not.toHaveBeenCalled();
    ringing.mockRestore();
  });
});
