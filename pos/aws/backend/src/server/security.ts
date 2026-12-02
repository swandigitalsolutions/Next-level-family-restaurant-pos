/**
 * The HTTP hardening the Lambda deployment got from API Gateway, CloudFront
 * and WAF, which a bare Fastify on the Pi does not get for free:
 *
 *   - which proxy hops to believe for the client address (login lockout)
 *   - per-address rate limits on the public and login routes
 *   - security headers on every response
 *   - error bodies that never carry a database message or stack
 *   - refusing to start with a configuration that cannot be safe
 *
 * No dependencies: a restaurant runs one process on one box, so an in-memory
 * counter is exactly as good as a shared store and has nothing to go down.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { dbTransportProblem } from "../lib/dbTls";

/* ── which proxies to trust ──────────────────────────────────────────────── */

/**
 * `trustProxy: true` believes EVERY X-Forwarded-For hop, including the ones
 * the client wrote itself, so any caller could pick its own address and walk
 * straight past the login lockout. Trust only the loopback by default: that
 * is where cloudflared (and any nginx) on the Pi connects from. The address
 * Cloudflare appends is then the one used; anything the client prepended is
 * ignored, and a till on the LAN connecting directly cannot spoof at all.
 *
 * TRUST_PROXY: "false", or a comma list of addresses/CIDRs/keywords
 * (loopback, linklocal, uniquelocal) for a proxy on another box. "true" is
 * deliberately not honoured — it is the spoofable setting this replaces.
 *
 * TRUST_PROXY_HOPS (default 1): how many proxies in a row stand in front of
 * this process. On AWS the chain is viewer -> CloudFront -> ALB -> container:
 * the TCP peer is the ALB (in the VPC, matched by TRUST_PROXY) and the hop
 * before it is a CloudFront edge, which no address list can name. Trusting
 * only the VPC made that EDGE the client address, shared by every viewer it
 * serves, so one guesser could lock all staff out of sign-in. With hops=2 the
 * address CloudFront appended is used. The extra hops are believed ONLY when
 * the TCP peer itself is in TRUST_PROXY, so a caller reaching the container
 * directly still cannot name its own address. (Fastify's own numeric hop
 * count no longer validates the peer and is deliberately not used.)
 */
export const MAX_TRUST_PROXY_HOPS = 5;

export type TrustProxy = boolean | string | ((address: string, hop: number) => boolean);

export function trustProxyHops(raw = process.env.TRUST_PROXY_HOPS): number | null {
  const v = String(raw ?? "").trim();
  if (!v) return 1;
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= MAX_TRUST_PROXY_HOPS ? n : null;
}

const TRUST_KEYWORDS: Record<string, string[]> = {
  loopback: ["127.0.0.0/8", "::1/128"],
  linklocal: ["169.254.0.0/16", "fe80::/10"],
  uniquelocal: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

/** The TRUST_PROXY list as a matcher for the TCP peer. Throws on a bad entry. */
function peerMatcher(list: string): (address: string) => boolean {
  const blocks = new BlockList();
  for (const raw of list.split(",").map((s) => s.trim()).filter(Boolean)) {
    for (const entry of TRUST_KEYWORDS[raw.toLowerCase()] ?? [raw]) {
      const [addr, bits] = entry.split("/");
      const family = isIPv6(addr) ? "ipv6" : isIPv4(addr) ? "ipv4" : null;
      if (!family) throw new Error(`TRUST_PROXY: "${raw}" is not an address, CIDR or keyword`);
      if (bits === undefined) blocks.addAddress(addr, family);
      else blocks.addSubnet(addr, Number(bits), family);
    }
  }
  return (address: string) => {
    const a = String(address || "").replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
    if (isIPv4(a)) return blocks.check(a, "ipv4");
    if (isIPv6(a)) return blocks.check(a, "ipv6");
    return false;
  };
}

export function trustProxySetting(raw = process.env.TRUST_PROXY, hopsRaw = process.env.TRUST_PROXY_HOPS): TrustProxy {
  const v = String(raw ?? "").trim();
  if (v === "false") return false;
  const list = !v || v === "true" ? "loopback" : v;
  // An invalid hop count is reported by configProblems (the server refuses to
  // start); until then, fail closed to the single-hop behaviour.
  const hops = trustProxyHops(hopsRaw) ?? 1;
  if (hops === 1) return list;
  const peerTrusted = peerMatcher(list);
  return (address: string, hop: number) => (hop === 0 ? peerTrusted(address) : hop < hops);
}

/* ── rate limiting ───────────────────────────────────────────────────────── */

/*
 * Limits used to be per client address only: 30 QR orders and 60 sign-ins a
 * minute per address. In the cloud every till and every guest on the
 * restaurant's Wi-Fi arrives from ONE public address, so the whole restaurant
 * shared those buckets (measured: the 31st QR order of a minute and the 61st
 * sign-in were refused). Now each route has two layers:
 *
 *   ceiling  per address, checked before the body is read — high enough for
 *            a whole restaurant behind one address, still stops a flood;
 *   fine     per the thing being protected, checked once the (2 MB-capped)
 *            body is parsed:
 *              sign-in   per username per address (brute force is ALSO
 *                        stopped by the account lockout, lib/loginGuard)
 *              QR order  per table code, from any address — one table cannot
 *                        flood reception's alarm, even from many phones
 *              QR reads  per guest session, else per table code / order ref
 *
 * Every number is an environment setting. In-memory, one process (the POS
 * runs as one instance); the counter map is capped so invented usernames or
 * tokens cannot grow it without bound — at the cap, fine-grained counting
 * pauses but the per-address ceilings still apply.
 */
export interface RateRule {
  /** Short name for the log line and the bucket key. */
  name: string;
  method: string;
  /** Matches the percent-decoded request path, query string removed (see ratePath). */
  path: RegExp;
  /** Requests allowed per window, per key. */
  max: number;
  windowMs: number;
  /** "ip": per client address, before the body is read. "fine": per `key`, after. */
  stage: "ip" | "fine";
  /** For fine rules: the bucket, or null to skip (e.g. no username given). */
  key?: (req: FastifyRequest, body: any) => string | null;
}

const envInt = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};

function parsedBody(req: FastifyRequest): any {
  if (typeof req.body !== "string" || !req.body) return null;
  try {
    return JSON.parse(req.body);
  } catch {
    return null;
  }
}

/**
 * The request path as the router sees it: Fastify routes on the percent-DECODED
 * path (POST /api/qr/%6frders is the QR order handler), so the rate rules must
 * match and key on the decoded path too, or any encoded spelling skips them
 * (SEC-04-H2). A malformed escape stays raw (Fastify answers it 400 anyway).
 * Decoding %2F as well can only make a rule match more often, never less.
 */
export function ratePath(url: string): string {
  const raw = url.split("?")[0];
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Second path segment after /api/qr/: the table code or order reference. */
const qrPathKey = (path: string) => path.replace(/^\/api\/qr\/?/, "").split("/").slice(0, 2).join("/");

export function defaultRateRules(): RateRule[] {
  const M = 60_000;
  return [
    { name: "login-ip", stage: "ip", method: "POST", path: /^\/api\/auth\/login$/, max: envInt("RATE_LOGIN_PER_MIN", 300), windowMs: M },
    {
      name: "login-user", stage: "fine", method: "POST", path: /^\/api\/auth\/login$/, max: envInt("RATE_LOGIN_USER_PER_MIN", 20), windowMs: M,
      key: (req, body) => {
        const u = String(body?.username ?? "").trim().toLowerCase().slice(0, 128);
        return u ? `${req.ip}|${u}` : null;
      },
    },
    // Every order rings the reception alarm; this is the one public write.
    { name: "qr-order-ip", stage: "ip", method: "POST", path: /^\/api\/qr\/orders\/?$/, max: envInt("RATE_QR_ORDER_PER_MIN", 300), windowMs: M },
    {
      name: "qr-order-table", stage: "fine", method: "POST", path: /^\/api\/qr\/orders\/?$/, max: envInt("RATE_QR_ORDER_TABLE_PER_MIN", 10), windowMs: M,
      key: (_req, body) => {
        const t = String(body?.token ?? "").trim().slice(0, 128);
        return t || "(no table code)";
      },
    },
    { name: "qr-read-ip", stage: "ip", method: "GET", path: /^\/api\/qr\//, max: envInt("RATE_QR_READ_PER_MIN", 6000), windowMs: M },
    {
      name: "qr-read-key", stage: "fine", method: "GET", path: /^\/api\/qr\//, max: envInt("RATE_QR_READ_KEY_PER_MIN", 120), windowMs: M,
      key: (req) => {
        const s = req.headers["x-guest-session"];
        return typeof s === "string" && s ? "s:" + s.slice(0, 120) : "p:" + qrPathKey(ratePath(req.url));
      },
    },
    { name: "website", stage: "ip", method: "*", path: /^\/api\/website\//, max: envInt("RATE_WEBSITE_PER_MIN", 600), windowMs: M },
    // A waiter order rings reception like a guest one. Counted per signed-in
    // waiter (every tablet shares the restaurant's address), placing and
    // resubmitting together (security R11). Reads are not counted.
    {
      name: "waiter-order-user", stage: "fine", method: "POST", path: /^\/api\/callable\/waiter\/(createOrder|resubmitOrder)\/?$/,
      max: envInt("RATE_WAITER_ORDER_PER_MIN", 30), windowMs: M,
      key: (req) => {
        const uid = (req as FastifyRequest & { caller?: { uid?: string } }).caller?.uid;
        return uid ? "u:" + uid : null;
      },
    },
  ];
}

export function installRateLimits(app: FastifyInstance, rules: RateRule[] = defaultRateRules(), maxKeys = 200_000): void {
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Forget windows that have closed, so a scan from many addresses cannot grow
  // the map without bound.
  const sweep = () => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  };
  const timer = setInterval(sweep, 60_000);
  timer.unref?.();
  app.addHook("onClose", async () => clearInterval(timer));

  const refuse = (req: FastifyRequest, reply: FastifyReply, rule: RateRule, resetAt: number) => {
    const retry = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
    req.log.warn({ rule: rule.name, ip: req.ip }, "rate limit hit");
    return reply
      .code(429)
      .header("retry-after", String(retry))
      .send({ error: { code: "resource-exhausted", message: "Too many requests. Please wait a moment and try again." } });
  };

  /** Counts one hit; returns the bucket when it is over its limit. */
  const over = (rule: RateRule, bucket: string, mayCreate: boolean) => {
    const key = `${rule.name}|${bucket}`;
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.resetAt <= now) {
      if (!mayCreate) return null;
      e = { count: 0, resetAt: now + rule.windowMs };
      hits.set(key, e);
    }
    e.count += 1;
    return e.count > rule.max ? e : null;
  };
  const roomForMore = () => {
    if (hits.size < maxKeys) return true;
    sweep();
    return hits.size < maxKeys;
  };
  const matching = (req: FastifyRequest, stage: RateRule["stage"]) => {
    const path = ratePath(req.url);
    return rules.filter((r) => r.stage === stage && (r.method === "*" || r.method === req.method) && r.path.test(path));
  };

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    for (const rule of matching(req, "ip")) {
      // Address ceilings are always counted, even when the map is full.
      const e = over(rule, req.ip, true);
      if (e) return refuse(req, reply, rule, e.resetAt);
    }
  });

  app.addHook("preHandler", async (req: FastifyRequest, reply: FastifyReply) => {
    const fine = matching(req, "fine");
    if (!fine.length) return;
    const body = parsedBody(req);
    for (const rule of fine) {
      const bucket = rule.key?.(req, body);
      if (!bucket) continue;
      const e = over(rule, bucket, roomForMore());
      if (e) return refuse(req, reply, rule, e.resetAt);
    }
  });
}

/* ── security headers ────────────────────────────────────────────────────── */

/**
 * Everything the app loads is its own (fonts are self-hosted so the till works
 * offline), so the policy can be strict. `img-src` also allows https: because a
 * manager may point a dish at an absolute photo URL. Inline style attributes
 * are allowed because the QR code is drawn as inline SVG markup.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function installSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    // A QR table token lives in the page URL; never hand it to another site.
    reply.header("referrer-policy", "no-referrer");
    reply.header("cross-origin-opener-policy", "same-origin");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
    const type = String(reply.getHeader("content-type") || "");
    if (type.startsWith("text/html")) reply.header("content-security-policy", CSP);
    // Only when the browser really reached us over TLS (the tunnel). The LAN
    // tills speak plain http to a private address and must keep working.
    if (req.protocol === "https") reply.header("strict-transport-security", "max-age=15552000");
    // Nothing under /api is cacheable by a shared cache: it is money and PII.
    if (req.url.startsWith("/api/") && !reply.getHeader("cache-control")) reply.header("cache-control", "no-store");
    return payload;
  });
}

/* ── error bodies ────────────────────────────────────────────────────────── */

/**
 * Fastify's default handler puts `err.message` and `err.code` in the body. For
 * an unhandled throw that is a Postgres message ("permission denied for table
 * website_payments", SQLSTATE 42501) sent to an anonymous caller. 4xx errors
 * Fastify raises itself (bad JSON, body too large) keep their message; a 5xx
 * gets a fixed sentence and the detail goes to the log only.
 */
export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err: any, req, reply) => {
    const status = Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 600 ? Number(err.statusCode) : 500;
    if (status >= 500) {
      req.log.error({ err }, "unhandled error");
      return reply.code(status).send({ error: { code: "internal", message: "Something went wrong. Please try again." } });
    }
    const code = status === 413 ? "payload-too-large" : status === 429 ? "resource-exhausted" : "invalid-argument";
    return reply.code(status).send({ error: { code, message: String(err?.message || "Bad request").slice(0, 200) } });
  });
}

/* ── logging ─────────────────────────────────────────────────────────────── */

/** Replace any `token=` query value, so a bearer credential never lands in a log. */
export function redactUrl(url: string): string {
  return String(url || "").replace(/([?&]token=)[^&#]*/gi, "$1[redacted]");
}

/** Fastify's default request serializer, minus the token in the URL. */
export function logSafeRequest(req: { method?: string; url?: string; hostname?: string; ip?: string; socket?: { remotePort?: number } }) {
  return {
    method: req.method,
    url: redactUrl(String(req.url || "")),
    host: req.hostname,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/* ── startup configuration ───────────────────────────────────────────────── */

/**
 * Problems that make the running server unsafe or silently broken. Returned,
 * not thrown, so the entrypoint can print all of them at once.
 *
 * Without this the server started with no JWT_SECRET and answered every login
 * with a 500 carrying the configuration hint, and started in production with
 * the mock payment provider switched on.
 */
export function configProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const production = env.NODE_ENV === "production";
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    out.push("JWT_SECRET must be set to at least 32 characters (openssl rand -base64 48).");
  }
  const provider = String(env.PAYMENT_PROVIDER || "mock").toLowerCase();
  // Payment settings only matter while website ordering is switched on; with
  // it off, /api/website/orders and the webhook are not even registered.
  const websiteOrders = env.WEBSITE_ORDERS_ENABLED === "true";
  if (!websiteOrders) {
    // nothing to check
  } else if (provider === "razorpay") {
    for (const k of ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"]) {
      if (!env[k]) out.push(`PAYMENT_PROVIDER=razorpay needs ${k}.`);
    }
  } else if (production && env.ALLOW_MOCK_PAYMENTS === "true") {
    out.push(
      "NODE_ENV=production with PAYMENT_PROVIDER=mock and ALLOW_MOCK_PAYMENTS=true: website orders would get fake " +
        "Razorpay orders. Set PAYMENT_PROVIDER=razorpay, or leave ALLOW_MOCK_PAYMENTS unset to keep website ordering off.",
    );
  }
  const keys = String(env.WEBSITE_API_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
  if (production && keys.some((k) => k.length < 24)) {
    out.push("WEBSITE_API_KEYS: every key must be at least 24 characters in production (openssl rand -hex 32).");
  }
  if (trustProxyHops(env.TRUST_PROXY_HOPS) === null) {
    out.push(`TRUST_PROXY_HOPS must be a whole number from 1 to ${MAX_TRUST_PROXY_HOPS} (2 behind CloudFront -> ALB).`);
  }
  try {
    trustProxySetting(env.TRUST_PROXY, env.TRUST_PROXY_HOPS);
  } catch (e) {
    out.push(String((e as Error).message));
  }
  // On ECS the TCP peer is always a load balancer, never loopback: left at the
  // default, every client would share the ALB's address in the rate limits and
  // the sign-in lockout. Fargate sets ECS_CONTAINER_METADATA_URI_V4 itself.
  if ((env.ECS_CONTAINER_METADATA_URI_V4 || env.ECS_CONTAINER_METADATA_URI) && !String(env.TRUST_PROXY ?? "").trim()) {
    out.push("Running on ECS with TRUST_PROXY unset: set TRUST_PROXY to the VPC CIDR and TRUST_PROXY_HOPS=2 (CloudFront -> ALB).");
  }
  // A hosted database (Supabase) reached in plain TCP sends the password and
  // every bill across the internet. The Pi's loopback Postgres is unaffected.
  const transport = production ? dbTransportProblem(env) : null;
  if (transport) out.push(transport);
  return out;
}
