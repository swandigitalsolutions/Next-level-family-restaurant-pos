/**
 * The realtime client: holds the WebSocket to the in-restaurant server and
 * turns the events it pushes into alarms and screen refreshes.
 *
 * This is the browser half of the two-stage alarm:
 *
 *   qr_order.created   -> reception rings   (the guest just ordered)
 *   order.confirmed    -> reception rings   (a website pre-order was paid)
 *   ticket.created     -> kitchen rings     (reception accepted it)
 *
 * The server decides who is subscribed to what (see wsHub.ts), so a kitchen
 * tablet never even receives the first two. This file only decides what a
 * received event sounds like.
 *
 * Events are not stored, so one sent while a screen is offline never arrives.
 * After every connect the client therefore reads what is waiting from the
 * server, rings once for anything it has not seen, and tells the boards to
 * refresh. The read happens after the hub's greeting: by then this socket is
 * subscribed, so an order is either in the read or arrives as a live event.
 */
import { alarmEngine, type AlarmChannel } from "../alarm/soundEngine";
import { AUTH_LOST_EVENT } from "./api";
import { FEATURES } from "./features";
import { alarmKey, fetchPendingOrders, type PendingFetcher, type ServerChannel } from "./pendingOrders";

export type { ServerChannel } from "./pendingOrders";

/** Sent to the boards after a catch-up read. `missed` counts orders per alarm. */
export const RESYNC_EVENT = "connection.resynced";

export interface RealtimeEvent {
  channel: ServerChannel | "sync";
  type: string;
  serverTime?: string;
  [key: string]: unknown;
}

export type ConnectionState = "connecting" | "connected" | "offline";

/**
 * Which incoming events are worth waking someone for. Everything else is a
 * state change that should refresh a board quietly — a ticket moving to
 * PREPARING must not make a noise, or the kitchen would ring all service.
 */
const ALARM_FOR: Record<string, AlarmChannel> = {
  "qr_order.created": "qr",
  "qr_order.escalated": "qr", // #75: waited too long at billing; the manager is called
  ...(FEATURES.websiteOrders ? { "order.confirmed": "website" as const } : {}), // #74
  "ticket.created": "kitchen",
  // 25 Dec 2026: a waiter edited a pending order, or asks to change an accepted one.
  // Each carries its own ref (the edit's time / the request id), so each rings once.
  "qr_order.edited": "qr",
  "qr_order.change_requested": "qr",
  "ticket.edited": "kitchen", // billing approved the edit; ref is the request id
};

/** A stable identity for an event, so a reconnect replay does not re-ring. */
function eventKey(event: RealtimeEvent): string {
  const id =
    (event.ref as string) ??
    (event.id as string) ??
    ((event.ticket as { id?: string } | undefined)?.id ?? "");
  return alarmKey(event.type, id);
}

const ALARM_FOR_CHANNEL: Record<ServerChannel, AlarmChannel | null> = {
  live_orders: "qr",
  escalation: "qr",
  website_orders: FEATURES.websiteOrders ? "website" : null, // #74
  kitchen: "kitchen",
  // The waiter tablet is told about its own orders; nothing there rings.
  waiter: null,
};

/** #79: the sound channels a role's server feeds ring on; none = no Order sounds. */
export const alarmChannels = (server: readonly string[] = []): AlarmChannel[] =>
  [...new Set(server.map((c) => ALARM_FOR_CHANNEL[c as ServerChannel]).filter((c): c is AlarmChannel => !!c))];

/** Far more than a tab can have waiting; stops a tablet left on for weeks growing. */
const MAX_SEEN = 20_000;
const SYNC_RETRY_MAX_MS = 15_000;

type EventListener = (event: RealtimeEvent) => void;
type StateListener = (state: ConnectionState) => void;

/** Frames the hub sends for the connection itself, not for the screens. */
const HOUSEKEEPING = new Set(["connected", "heartbeat"]);

/**
 * The hub sends a heartbeat every 30s (server/wsHub.ts). Silence for two and
 * a half of them means the link is dead even though the socket never closed,
 * which is exactly what a Wi-Fi drop looks like from inside the browser.
 */
export const STALE_AFTER_MS = 75_000;
const WATCHDOG_EVERY_MS = 10_000;

export class RealtimeClient {
  private socket: WebSocket | null = null;
  private token: string | null = null;
  private state: ConnectionState = "offline";
  private eventListeners = new Set<EventListener>();
  private stateListeners = new Set<StateListener>();
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUs = false;
  /** When the last frame of any kind arrived on the current socket. */
  private lastFrameAt = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private listeningToNetwork = false;

  /**
   * Events already seen. On reconnect the boards re-fetch their state, and a
   * server that replays anything must not set every alarm off again — a
   * kitchen tablet that drops wifi for ten seconds would otherwise come back
   * and scream about twelve orders the cooks are already working on.
   */
  private seen = new Set<string>();

  /** Channels the server says this socket receives. */
  private channels: ServerChannel[] = [];
  /** The feeds the server lets ring (#75/B9); null until a greeting says. */
  private alarms: Set<string> | null = null;
  private mayRing = (channel: string | undefined) => !this.alarms || (!!channel && this.alarms.has(channel));
  /** Server time this session first joined each channel. Older orders never ring. */
  private watchingSince = new Map<ServerChannel, number>();
  private syncRunning = false;
  private syncWanted = false;
  private syncFailures = 0;
  private syncRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped on disconnect, so a read that outlives its session is ignored. */
  private syncEpoch = 0;

  private readonly fetchPending: PendingFetcher;

  constructor(fetchPending: PendingFetcher = fetchPendingOrders) {
    this.fetchPending = fetchPending;
  }

  connect(token: string): void {
    // A different sign-in on this tablet starts clean. The same token coming
    // back keeps its history, so anything missed in between still rings.
    if (token !== this.token) {
      this.seen.clear();
      this.watchingSince.clear();
    }
    this.token = token;
    this.closedByUs = false;
    this.watchNetwork(true);
    this.open();
  }

  /* A till that loses Wi-Fi kept saying "connected", and kept not ringing,
     because a socket on a dead network is never told it closed. Three ways to
     find out sooner: the device says it went offline; the device says it is
     back (reconnect now, not at the end of a 15s backoff); or the heartbeat
     stops arriving. */
  private watchNetwork(on: boolean): void {
    if (on && !this.watchdog) {
      this.watchdog = setInterval(this.checkAlive, WATCHDOG_EVERY_MS);
    } else if (!on && this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    if (typeof window === "undefined" || on === this.listeningToNetwork) return;
    this.listeningToNetwork = on;
    if (on) {
      window.addEventListener("offline", this.onDeviceOffline);
      window.addEventListener("online", this.onDeviceOnline);
    } else {
      window.removeEventListener("offline", this.onDeviceOffline);
      window.removeEventListener("online", this.onDeviceOnline);
    }
  }

  private checkAlive = (): void => {
    if (this.state === "connected" && Date.now() - this.lastFrameAt > STALE_AFTER_MS) this.abandon();
  };

  private onDeviceOffline = (): void => {
    if (!this.closedByUs) this.abandon();
  };

  private onDeviceOnline = (): void => {
    if (this.closedByUs || !this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.retry = 0;
    this.open();
  };

  /** Drop the current socket without waiting for a close event that a dead
   * network may never deliver, show offline, and start reconnecting. */
  private abandon(): void {
    const dead = this.socket;
    this.socket = null;
    if (dead) {
      dead.onopen = dead.onmessage = dead.onclose = dead.onerror = null;
      try {
        dead.close();
      } catch {
        /* already closing */
      }
    }
    this.scheduleReconnect();
  }

  private open(): void {
    if (!this.token) return;
    this.setState(this.retry === 0 ? "connecting" : "connecting");

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${location.host}/ws?token=${encodeURIComponent(this.token)}`;

    // Never two live sockets: each would deliver every event.
    const previous = this.socket;
    if (previous) {
      previous.onopen = previous.onmessage = previous.onclose = previous.onerror = null;
      try {
        previous.close();
      } catch {
        /* already closing */
      }
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.socket = null;
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      // The back-off resets on the hub's greeting, not here. With the database
      // down a socket opens and is closed at once, and resetting on open would
      // have every screen retrying twice a second for the whole outage.
      this.lastFrameAt = Date.now();
      this.setState("connected");
    };

    socket.onmessage = (raw) => {
      if (this.socket !== socket) return;
      this.lastFrameAt = Date.now();
      let event: RealtimeEvent;
      try {
        event = JSON.parse(raw.data);
      } catch {
        return;
      }
      // The hub's greeting and its heartbeat keep the link honest; no screen
      // should refresh, and nothing should ring, for either.
      if (event.type === "connected") this.onGreeting(event);
      if (HOUSEKEEPING.has(event.type)) return;

      const key = eventKey(event);
      const isNew = !this.seen.has(key);
      if (isNew) this.remember(key);

      // B9: the server says which feeds may ring (a manager's kitchen feed only refreshes).
      const channel = this.mayRing(event.channel) ? ALARM_FOR[event.type] : undefined;
      if (channel && isNew) alarmEngine.ring(channel);
      // A quiet status change (a cancel, a reject, an accept on another till)
      // may have left nothing to answer on a channel that is still ringing.
      else if (!channel && event.channel && event.channel !== "sync") void this.quietIfNothingWaits(event.channel);

      for (const listener of this.eventListeners) listener(event);
    };

    socket.onclose = (ev) => {
      if (this.socket !== socket) return;
      // 4401/4403 mean the session is no longer valid; retrying would just
      // hammer the server with a token that will never work again.
      if (this.closedByUs || ev.code === 4401 || ev.code === 4403) {
        this.setState("offline");
        // #45: deactivated or moved to another role: off this screen now, as on a 401.
        if (!this.closedByUs) window.dispatchEvent(new Event(AUTH_LOST_EVENT));
        return;
      }
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        /* already closing */
      }
    };
  }

  private remember(key: string): void {
    this.seen.delete(key); // re-inserted as newest, so what is still waiting is kept
    this.seen.add(key);
    if (this.seen.size > MAX_SEEN) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  /** The hub has subscribed this socket: safe to read what was missed. */
  private onGreeting(event: RealtimeEvent): void {
    this.retry = 0;
    const channels = Array.isArray(event.channels) ? (event.channels as ServerChannel[]) : [];
    const parsed = Date.parse(String(event.serverTime ?? ""));
    const serverNow = Number.isNaN(parsed) ? Date.now() : parsed;
    for (const channel of channels) {
      if (!this.watchingSince.has(channel)) this.watchingSince.set(channel, serverNow);
    }
    this.channels = channels;
    this.alarms = Array.isArray(event.alarms) ? new Set(event.alarms as string[]) : null;
    this.requestSync();
  }

  /** Reconnects that land during a read are folded into one more read. */
  private requestSync(): void {
    this.syncWanted = true;
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
    if (!this.syncRunning) void this.runSync();
  }

  private async runSync(): Promise<void> {
    const epoch = this.syncEpoch;
    this.syncRunning = true;
    try {
      while (this.syncWanted && epoch === this.syncEpoch) {
        this.syncWanted = false;
        const channels = [...this.channels];
        const results = await Promise.allSettled(
          channels.map((channel) => Promise.resolve().then(() => this.fetchPending(channel))),
        );
        if (epoch !== this.syncEpoch) return;

        const missed: Partial<Record<AlarmChannel, number>> = {};
        let anyRead = channels.length === 0;
        let anyFailed = false;
        results.forEach((result, i) => {
          if (result.status === "rejected") {
            anyFailed = true;
            return;
          }
          anyRead = true;
          const channel = channels[i];
          const since = this.watchingSince.get(channel) ?? Number.POSITIVE_INFINITY;
          let count = 0;
          for (const order of result.value) {
            const created = order.createdAt ? Date.parse(order.createdAt) : Number.NaN;
            if (!this.seen.has(order.key) && created >= since) count += 1;
            this.remember(order.key);
          }
          const alarm = this.mayRing(channel) ? ALARM_FOR_CHANNEL[channel] : null;
          if (count > 0 && alarm) {
            missed[alarm] = count;
            alarmEngine.ring(alarm); // one alarm however many orders were missed
          }
        });

        if (anyRead) this.notifyResync(missed);
        if (anyFailed) this.scheduleSyncRetry();
        else this.syncFailures = 0;
      }
    } finally {
      if (epoch === this.syncEpoch) this.syncRunning = false;
    }
  }

  private notifyResync(missed: Partial<Record<AlarmChannel, number>>): void {
    const event: RealtimeEvent = { channel: "sync", type: RESYNC_EVENT, missed };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch (err) {
        console.error("realtime listener failed", err);
      }
    }
  }

  /** The socket is back but the database may not be yet (a server restart). */
  private scheduleSyncRetry(): void {
    if (this.syncRetryTimer) return;
    const delay = Math.min(SYNC_RETRY_MAX_MS, 1000 * 2 ** this.syncFailures) * (0.75 + Math.random() * 0.5);
    this.syncFailures += 1;
    this.syncRetryTimer = setTimeout(() => {
      this.syncRetryTimer = null;
      // Offline: the next greeting starts a fresh read.
      if (this.state === "connected") this.requestSync();
    }, delay);
  }

  private scheduleReconnect(): void {
    this.setState("offline");
    if (this.reconnectTimer) return;
    // Back off to 15s, with jitter so a dozen terminals coming back after a
    // router reboot do not all reconnect on the same tick.
    const delay = Math.min(15000, 500 * 2 ** this.retry) * (0.75 + Math.random() * 0.5);
    this.retry += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  disconnect(): void {
    this.closedByUs = true;
    this.watchNetwork(false);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.syncEpoch += 1;
    this.syncRunning = false;
    this.syncWanted = false;
    this.syncFailures = 0;
    if (this.syncRetryTimer) clearTimeout(this.syncRetryTimer);
    this.syncRetryTimer = null;
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.setState("offline");
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /**
   * FW-02: stop a ringing alarm once nothing is waiting on its channel. The
   * repeat loop rang every 20 s until a local tap, so a cancel by the waiter or
   * a reject on another till left reception ringing for an empty board. Asks
   * the server only while that alarm is actually ringing.
   */
  private async quietIfNothingWaits(channel: ServerChannel): Promise<void> {
    const alarm = ALARM_FOR_CHANNEL[channel];
    if (!alarm || !alarmEngine.isRinging(alarm)) return;
    try {
      const waiting = await this.fetchPending(channel);
      if (waiting.length === 0) alarmEngine.acknowledge(alarm);
    } catch {
      /* Unreachable server: keep ringing; the next frame or resync tries again. */
    }
  }

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  getState(): ConnectionState {
    return this.state;
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) listener(next);
  }
}

export const realtime = new RealtimeClient();
