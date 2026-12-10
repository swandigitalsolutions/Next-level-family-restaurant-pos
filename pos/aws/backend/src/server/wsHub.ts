/**
 * In-process WebSocket hub — the self-hosted replacement for the API Gateway
 * WebSocket API plus the `ws_connections` table.
 *
 * On AWS, a broadcast had to be persisted and fanned out across many Lambda
 * containers, so connections lived in Postgres. Here the whole POS is one Node
 * process on one Raspberry Pi, so connections live in memory: no table, no
 * round-trip, and a dead connection is noticed directly rather than lazily
 * pruned on a 410.
 *
 * WHO HEARS WHAT — this is the alarm chain the restaurant actually runs on:
 *
 *   guest places a QR / website order
 *        -> broadcast("live_orders" | "website_orders")
 *        -> RECEPTION terminals ring          (roles: billing, manager, admin)
 *
 *   reception presses "Accept to Kitchen"
 *        -> broadcast("kitchen", ticket.created)
 *        -> KITCHEN screen rings             (roles: kitchen, manager, admin)
 *
 * A cook is never subscribed to `live_orders`, so the kitchen cannot ring for
 * an order nobody has accepted yet — the separation is enforced here on the
 * server, not by the browser choosing to ignore a message.
 *
 * MORE THAN ONE SERVER (AWS: two ECS tasks behind a load balancer): with
 * REALTIME_FANOUT=pg, ./pgFanout.ts also sends every broadcast to the other
 * tasks over Postgres LISTEN/NOTIFY and calls publish() here with what they
 * send. The role -> channel rules below still apply on every task.
 */
import type { WebSocket } from "ws";
import type { Role } from "../lib/config";
import type { BroadcastChannel } from "../lib/broadcastClient";

/** Which realtime channels each role is allowed to receive. */
const CHANNELS_BY_ROLE: Record<Role, BroadcastChannel[]> = {
  // #75: floor orders are not admin's job; admin is back office.
  admin: [],
  // #75: a QR order reaches the manager only once it has waited
  // ORDER_ESCALATE_MIN unaccepted (escalation). The kitchen feed keeps their
  // Kitchen board live but never rings for them (alarmsForRole).
  manager: ["escalation", "kitchen"],
  billing: ["live_orders", "website_orders"],
  kitchen: ["kitchen"],
  // The cafe till has no order feed — walk-up trade only, no tickets.
  cafe_billing: [],
  // Strictly view-only. The owner watches the dashboard; they are not an
  // operator and must never be pulled into an operational alarm.
  owner: [],
  // The waiter tablet hears only its own orders: every frame on this channel
  // names one uid and goes to that user's sockets alone (publish below).
  // Never live_orders or kitchen.
  waiter: ["waiter"],
};

export function channelsForRole(role: Role): BroadcastChannel[] {
  return CHANNELS_BY_ROLE[role] ?? [];
}

/** B9: the feeds that may ring. The manager is rung for an escalated order only. */
export const alarmsForRole = (role: Role): BroadcastChannel[] =>
  channelsForRole(role).filter((c) => c !== "waiter" && !(role === "manager" && c === "kitchen"));

interface Client {
  socket: WebSocket;
  uid: string;
  role: Role;
  /** `iat` of the token the socket opened with, for the sign-out cutoff. */
  iat: number;
  channels: Set<BroadcastChannel>;
  alive: boolean;
}

/** Is this socket still entitled to what it was given? See revalidate(). */
export type SocketCheck = (uid: string, role: Role, iat: number) => Promise<boolean>;

export class RealtimeHub {
  private clients = new Set<Client>();
  private heartbeat: NodeJS.Timeout | null = null;

  /** Register an authenticated socket. Returns an unsubscribe function. */
  add(socket: WebSocket, uid: string, role: Role, iat = 0): () => void {
    const client: Client = { socket, uid, role, iat, channels: new Set(channelsForRole(role)), alive: true };
    this.clients.add(client);

    socket.on("pong", () => {
      client.alive = true;
    });
    const drop = () => this.clients.delete(client);
    socket.on("close", drop);
    socket.on("error", drop);

    this.send(client, {
      type: "connected",
      role,
      channels: [...client.channels],
      alarms: alarmsForRole(role),
      serverTime: new Date().toISOString(),
    });

    return drop;
  }

  /** The sink installed into lib/broadcastClient. */
  publish = (channel: BroadcastChannel, payload: unknown): void => {
    /* Per-user channel: the frame goes only to the sockets of the uid it
       names, without that uid, and carries {type, ref} only. A frame naming
       no one reaches no one. Every task applies this to fan-out deliveries
       too, so it holds across replicas. */
    if (channel === "waiter") {
      const { to, type, ref } = (payload ?? {}) as { to?: unknown; type?: unknown; ref?: unknown };
      // The frames for every waiter: "some table / the menu changed, refetch".
      // They carry nothing else; the tablet asks the server again.
      if (type === "tables.changed" || type === "menu.changed") {
        const all = JSON.stringify({ channel, type, serverTime: new Date().toISOString() });
        for (const client of this.clients) if (client.channels.has(channel)) this.sendRaw(client, all);
        return;
      }
      if (typeof to !== "string" || !to) return;
      const frame = JSON.stringify({ channel, type, ref, serverTime: new Date().toISOString() });
      for (const client of this.clients) {
        if (client.uid === to && client.channels.has(channel)) this.sendRaw(client, frame);
      }
      return;
    }
    const frame = JSON.stringify({ channel, ...(payload as object), serverTime: new Date().toISOString() });
    for (const client of this.clients) {
      if (!client.channels.has(channel)) continue;
      this.sendRaw(client, frame);
    }
    // #75: a QR order's later changes (accepted, rejected, cancelled) also go to
    // the escalation feed, so a manager's board and alarm follow it. Never the
    // fresh order itself: that is billing's for the first minutes.
    if (channel === "live_orders" && (payload as { type?: string })?.type !== "qr_order.created") {
      const mirror = JSON.stringify({ ...(payload as object), channel: "escalation", serverTime: new Date().toISOString() });
      for (const client of this.clients) if (client.channels.has("escalation")) this.sendRaw(client, mirror);
    }
  };

  private send(client: Client, payload: unknown): void {
    this.sendRaw(client, JSON.stringify(payload));
  }

  private sendRaw(client: Client, frame: string): void {
    // readyState 1 === OPEN. Writing to a closing socket throws synchronously
    // in ws, and one dead terminal must never break the fan-out to the others.
    try {
      if (client.socket.readyState === 1) client.socket.send(frame);
    } catch {
      this.clients.delete(client);
    }
  }

  /**
   * Ping every client periodically and drop any that missed the last round.
   * A tablet that loses wifi does not send a TCP FIN, so without this the hub
   * would keep "broadcasting" an alarm to a screen nobody can hear.
   */
  startHeartbeat(intervalMs = 30_000): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        if (!client.alive) {
          try {
            client.socket.terminate();
          } catch {
            /* already gone */
          }
          this.clients.delete(client);
          continue;
        }
        client.alive = false;
        try {
          client.socket.ping();
        } catch {
          this.clients.delete(client);
          continue;
        }
        /* The ping above lets the SERVER notice a dead till. The till cannot
           see protocol pings (browsers answer them silently), so it had no way
           to notice a dead server: on a Wi-Fi drop the socket stays "open",
           the screen says connected, and order alarms simply stop arriving.
           This frame is what the till's watchdog listens for (web/src/lib/
           realtime.ts); a few dozen bytes per till per interval. */
        this.send(client, { type: "heartbeat", serverTime: new Date().toISOString() });
      }
    }, intervalMs);
    this.heartbeat.unref?.();
  }

  /**
   * Close every socket whose owner has since been signed out, deactivated or
   * moved to another role. HTTP re-checks this on every request; a socket is
   * checked once at the handshake, so without a sweep a cashier who was
   * signed out, or a till login demoted to kitchen, keeps hearing
   * `live_orders` for as long as the tab stays open.
   */
  async revalidate(check: SocketCheck): Promise<void> {
    for (const client of [...this.clients]) {
      let ok = false;
      try {
        ok = await check(client.uid, client.role, client.iat);
      } catch {
        continue; // a database blip is not a reason to drop every terminal
      }
      if (ok) continue;
      this.clients.delete(client);
      try {
        client.socket.close(4401, "session ended");
      } catch {
        /* already gone */
      }
    }
  }

  stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** Observability for the /api/health endpoint. */
  stats(): { total: number; byChannel: Record<string, number> } {
    const byChannel: Record<string, number> = { live_orders: 0, website_orders: 0, kitchen: 0, waiter: 0 };
    for (const c of this.clients) for (const ch of c.channels) byChannel[ch] = (byChannel[ch] ?? 0) + 1;
    return { total: this.clients.size, byChannel };
  }

  closeAll(): void {
    for (const c of this.clients) {
      try {
        c.socket.close();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
  }
}
