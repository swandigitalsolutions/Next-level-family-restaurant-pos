/**
 * Cross-task realtime fan-out over Postgres LISTEN/NOTIFY.
 *
 * The in-process hub (./wsHub.ts) only reaches sockets connected to THIS
 * process. On a single Pi that is every socket. Behind a load balancer with two
 * or more server tasks it is not: a kitchen screen connected to task B would
 * never ring for an order accepted on task A.
 *
 * With REALTIME_FANOUT=pg each broadcast is still delivered locally first (so a
 * database blip never silences the screens on the same task), and is also
 * published with pg_notify on one dedicated channel. Every task holds one
 * dedicated LISTEN connection and hands notifications from OTHER tasks to its
 * own hub. A task ignores its own notifications (instance id), so nothing is
 * delivered twice.
 *
 * The hub still decides who hears what: a notification only says "channel X,
 * payload P", and RealtimeHub.publish applies the same role -> channel rules it
 * always has. Nothing about who is subscribed crosses the database.
 *
 * NOTIFY payloads are limited to 8000 bytes. A message that does not fit is
 * split into chunks that are sent in ONE statement (so in one transaction:
 * Postgres delivers them together, at commit, or not at all) and reassembled
 * by the receiver.
 *
 * Delivery is at-most-once across tasks: a notification raised while a task's
 * LISTEN connection is down is not replayed. That is the same guarantee the
 * WebSocket itself gives, and the web app already re-reads its boards when it
 * reconnects; the reconnect here is automatic with backoff.
 *
 * Off by default (REALTIME_FANOUT unset): the Pi and VPS run exactly as before.
 */
import { randomUUID } from "node:crypto";
import { Client, type Notification, type Pool, type PoolConfig } from "pg";
import type { BroadcastChannel } from "../lib/broadcastClient";

export const DEFAULT_FANOUT_CHANNEL = "pos_realtime";
/** Postgres refuses a NOTIFY payload of 8000 bytes or more; keep headroom. */
export const MAX_NOTIFY_BYTES = 7_800;
/** Base64 characters per chunk (ASCII, so characters == bytes), plus a small header. */
const CHUNK_CHARS = 7_000;

const KNOWN_CHANNELS: ReadonlySet<string> = new Set<BroadcastChannel>(["kitchen", "live_orders", "website_orders", "waiter", "escalation"]);
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** REALTIME_FANOUT: unset/"off"/"local" -> null (in-process only); "pg" -> Postgres fan-out. Anything else is a config error. */
export function fanoutModeFromEnv(env: NodeJS.ProcessEnv = process.env): "pg" | null {
  const v = String(env.REALTIME_FANOUT ?? "").trim().toLowerCase();
  if (!v || v === "off" || v === "local" || v === "none") return null;
  if (v === "pg") return "pg";
  throw new Error(`REALTIME_FANOUT must be "pg" or unset, got "${env.REALTIME_FANOUT}"`);
}

/** The NOTIFY channel; must be a plain identifier because LISTEN cannot take a parameter. */
export function fanoutChannelFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const v = String(env.REALTIME_PG_CHANNEL ?? "").trim() || DEFAULT_FANOUT_CHANNEL;
  if (!IDENT.test(v)) throw new Error(`REALTIME_PG_CHANNEL must match ${IDENT}, got "${v}"`);
  return v;
}

type Deliver = (channel: BroadcastChannel, payload: unknown) => void;
interface Log {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
}

export interface PgFanoutOptions {
  getPool: () => Promise<Pool>;
  /** Local delivery for messages that came from another task. */
  deliver: Deliver;
  channel?: string;
  log?: Log;
  /** Fixed id (tests); a random UUID otherwise. */
  instanceId?: string;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** How often the LISTEN connection is probed, so a half-open TCP connection is noticed. */
  keepaliveMs?: number;
  /** How long an incomplete chunked message is kept before it is dropped. */
  partialTtlMs?: number;
}

/* Wire format, version 1:
     whole:  {"v":1,"i":<instance>,"c":<channel>,"p":<payload>}
     chunk:  {"v":1,"i":<instance>,"m":<message id>,"n":<index>,"t":<total>,"d":<base64 slice of {"c","p"}>} */
interface Wire {
  v: number;
  i: string;
  c?: string;
  p?: unknown;
  m?: string;
  n?: number;
  t?: number;
  d?: string;
}

export interface FanoutStats {
  mode: "pg";
  instanceId: string;
  listening: boolean;
  published: number;
  received: number;
  ignoredOwn: number;
  dropped: number;
  reconnects: number;
}

const silent: Log = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Encode one broadcast into the NOTIFY payloads that carry it. Exported for tests. */
export function encodeNotifications(instanceId: string, channel: string, payload: unknown, messageId = randomUUID()): string[] {
  const whole = JSON.stringify({ v: 1, i: instanceId, c: channel, p: payload });
  if (Buffer.byteLength(whole, "utf8") <= MAX_NOTIFY_BYTES) return [whole];
  const data = Buffer.from(JSON.stringify({ c: channel, p: payload }), "utf8").toString("base64");
  const total = Math.ceil(data.length / CHUNK_CHARS);
  const out: string[] = [];
  for (let n = 0; n < total; n++) {
    out.push(JSON.stringify({ v: 1, i: instanceId, m: messageId, n, t: total, d: data.slice(n * CHUNK_CHARS, (n + 1) * CHUNK_CHARS) }));
  }
  return out;
}

export class PgFanout {
  readonly instanceId: string;
  readonly channel: string;
  private readonly opts: Required<Omit<PgFanoutOptions, "instanceId" | "channel">>;
  private client: Client | null = null;
  private stopped = false;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private keepalive: NodeJS.Timeout | null = null;
  private readyWaiters: Array<() => void> = [];
  private partials = new Map<string, { parts: string[]; got: number; at: number }>();
  private counters = { published: 0, received: 0, ignoredOwn: 0, dropped: 0, reconnects: 0 };

  constructor(opts: PgFanoutOptions) {
    this.instanceId = opts.instanceId ?? randomUUID();
    this.channel = opts.channel ?? DEFAULT_FANOUT_CHANNEL;
    if (!IDENT.test(this.channel)) throw new Error(`invalid fan-out channel "${this.channel}"`);
    this.opts = {
      getPool: opts.getPool,
      deliver: opts.deliver,
      log: opts.log ?? silent,
      reconnectMinMs: opts.reconnectMinMs ?? 500,
      reconnectMaxMs: opts.reconnectMaxMs ?? 15_000,
      keepaliveMs: opts.keepaliveMs ?? 20_000,
      partialTtlMs: opts.partialTtlMs ?? 30_000,
    };
  }

  /** Begin listening (non-blocking); reconnects on its own until stop(). */
  start(): void {
    this.stopped = false;
    void this.connect();
  }

  /** Resolves once the LISTEN connection is up (tests, startup logging). */
  ready(timeoutMs = 30_000): Promise<void> {
    if (this.client) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("fan-out LISTEN connection not ready")), timeoutMs);
      this.readyWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  get listening(): boolean {
    return this.client !== null;
  }

  stats(): FanoutStats {
    return { mode: "pg", instanceId: this.instanceId, listening: this.listening, ...this.counters };
  }

  /** Send one broadcast to every other task. Throws on a database error; the caller logs it. */
  async publish(channel: BroadcastChannel, payload: unknown): Promise<void> {
    const notes = encodeNotifications(this.instanceId, channel, payload);
    const pool = await this.opts.getPool();
    if (notes.length === 1) {
      await pool.query("SELECT pg_notify($1, $2)", [this.channel, notes[0]]);
    } else {
      // One statement = one transaction: the chunks are delivered together at commit, in order.
      await pool.query("SELECT pg_notify($1, x) FROM unnest($2::text[]) WITH ORDINALITY AS u(x, n) ORDER BY n", [this.channel, notes]);
    }
    this.counters.published += 1;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.dropClient();
  }

  /* ── connection ────────────────────────────────────────────────────────── */

  private async connect(): Promise<void> {
    if (this.stopped || this.client) return;
    let client: Client | null = null;
    try {
      const pool = await this.opts.getPool();
      // A dedicated connection with the pool's own settings (host, credentials,
      // TLS), NOT a client checked out of the pool: a held pool client would
      // make pool.end() — which db.ts runs when credentials rotate — wait forever.
      const base = (pool as unknown as { options: PoolConfig }).options;
      // pg-pool keeps `password` non-enumerable, so a spread alone would drop it.
      client = new Client({ ...base, password: base.password, keepAlive: true, application_name: "pos-realtime-listen" });
      const lost = (err?: unknown) => this.onLost(client as Client, err);
      client.on("error", lost);
      client.on("end", () => lost());
      client.on("notification", (msg: Notification) => this.onNotification(msg));
      await client.connect();
      await client.query(`LISTEN ${this.channel}`);
      if (this.stopped) {
        await client.end().catch(() => undefined);
        return;
      }
      this.client = client;
      if (this.attempt > 0) this.counters.reconnects += 1;
      this.attempt = 0;
      this.opts.log.info({ channel: this.channel, instanceId: this.instanceId }, "realtime fan-out listening");
      this.keepalive = setInterval(() => {
        const c = this.client;
        if (!c) return;
        c.query("SELECT 1").catch((e) => this.onLost(c, e));
      }, this.opts.keepaliveMs);
      this.keepalive.unref?.();
      for (const w of this.readyWaiters.splice(0)) w();
    } catch (e) {
      this.opts.log.warn({ err: e, attempt: this.attempt }, "realtime fan-out: LISTEN connection failed, retrying");
      if (client) client.end().catch(() => undefined);
      this.scheduleReconnect();
    }
  }

  private onLost(client: Client, err?: unknown): void {
    if (this.client !== client) return; // an old or never-established connection
    this.opts.log.warn({ err }, "realtime fan-out: LISTEN connection lost, reconnecting");
    this.dropClient();
    this.scheduleReconnect();
  }

  private dropClient(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    const c = this.client;
    this.client = null;
    if (c) c.end().catch(() => undefined);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectMinMs * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  /* ── receiving ─────────────────────────────────────────────────────────── */

  private onNotification(msg: Notification): void {
    if (msg.channel !== this.channel || !msg.payload) return;
    let w: Wire;
    try {
      w = JSON.parse(msg.payload);
    } catch {
      this.counters.dropped += 1;
      return;
    }
    if (!w || w.v !== 1 || typeof w.i !== "string") {
      this.counters.dropped += 1;
      return;
    }
    if (w.i === this.instanceId) {
      this.counters.ignoredOwn += 1; // already delivered locally by the sink
      return;
    }
    if (typeof w.m === "string") {
      this.onChunk(w);
      return;
    }
    this.hand(w.c, w.p);
  }

  private onChunk(w: Wire): void {
    const now = Date.now();
    for (const [k, v] of this.partials) {
      if (now - v.at > this.opts.partialTtlMs) {
        this.partials.delete(k);
        this.counters.dropped += 1;
      }
    }
    const total = Number(w.t);
    const n = Number(w.n);
    if (!Number.isInteger(total) || total < 1 || total > 1_000 || !Number.isInteger(n) || n < 0 || n >= total || typeof w.d !== "string") {
      this.counters.dropped += 1;
      return;
    }
    const key = `${w.i}:${w.m}`;
    let entry = this.partials.get(key);
    if (!entry) {
      if (this.partials.size >= 1_000) {
        this.counters.dropped += 1;
        return;
      }
      entry = { parts: new Array(total).fill(undefined), got: 0, at: now };
      this.partials.set(key, entry);
    }
    if (entry.parts.length !== total || entry.parts[n] !== undefined) return; // malformed or a repeat
    entry.parts[n] = w.d;
    entry.got += 1;
    if (entry.got < total) return;
    this.partials.delete(key);
    try {
      const whole = JSON.parse(Buffer.from(entry.parts.join(""), "base64").toString("utf8"));
      this.hand(whole?.c, whole?.p);
    } catch {
      this.counters.dropped += 1;
    }
  }

  private hand(channel: unknown, payload: unknown): void {
    if (typeof channel !== "string" || !KNOWN_CHANNELS.has(channel)) {
      this.counters.dropped += 1;
      return;
    }
    this.counters.received += 1;
    try {
      this.opts.deliver(channel as BroadcastChannel, payload);
    } catch (e) {
      this.opts.log.error({ err: e }, "realtime fan-out: local delivery failed");
    }
  }
}
