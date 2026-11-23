/**
 * The QR guest's session: proof that an order belongs to the phone asking.
 *
 * A table's QR code is printed and permanent, so it cannot be what authorises
 * reading orders: anyone who photographed it — an earlier guest, a passer-by
 * — could list every order at that table today, with names and notes. The
 * code now only says WHICH table; reading an order also needs the session
 * this server issued to the phone that placed it.
 *
 *   value      "<nonce>.<sig>": 24 random bytes, and an HMAC-SHA256 over the
 *              table id and the nonce, both base64url. Unguessable, cannot be
 *              forged without the server's key, and only valid for the table
 *              it was issued at.
 *   key        derived from JWT_SECRET for this one purpose, so a guest
 *              session can never be confused with a staff token.
 *   stored     only sha256(value), on each order (qr_orders.guest_session_hash,
 *              migration 007). A copy of the database does not reveal it.
 *   lifetime   the guest's phone keeps it per table; the server only ever lists
 *              today's orders for it.
 */
import crypto from "crypto";

const PREFIX = "qr-guest-session-v1";
const VALUE_RE = /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/;

function key(): Buffer {
  const secret = process.env.JWT_SECRET;
  // The server refuses to start without one (server/security.ts). Fail closed.
  if (!secret || secret.length < 32) throw new Error("JWT_SECRET is not configured");
  return crypto.createHmac("sha256", secret).update(PREFIX).digest();
}

function sign(tableId: string, nonce: string): string {
  return crypto.createHmac("sha256", key()).update(`${tableId}\n${nonce}`).digest("base64url");
}

/** A new session for a phone at this table. */
export function issueGuestSession(tableId: string): string {
  const nonce = crypto.randomBytes(24).toString("base64url");
  return `${nonce}.${sign(tableId, nonce)}`;
}

/** True only for a session this server issued for this table. */
export function verifyGuestSession(value: unknown, tableId: string): value is string {
  if (typeof value !== "string" || !VALUE_RE.test(value)) return false;
  const [nonce, sig] = value.split(".");
  const want = Buffer.from(sign(tableId, nonce));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** What is stored and compared: never the session itself. */
export function guestSessionHash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** The session a request carries, from its header. */
export function guestSessionFrom(headers: Record<string, string | undefined> | undefined): string | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "x-guest-session" && typeof v === "string") return v.trim();
  }
  return null;
}
