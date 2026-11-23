/**
 * Sign-in protection: account-based lockout plus a per-address ceiling.
 *
 * It replaces a single counter per IP address. Six wrong passwords from one
 * address locked EVERY account at that address for five minutes, so one
 * cashier mistyping — or anyone on the same Wi-Fi — kept the owner and every
 * other till from signing in. In a cloud deployment the whole restaurant
 * shares one public address. Three counters now, each over a 15-minute window:
 *
 *   person   username + address   6 failures -> that person, on that address,
 *                                  waits 5 minutes (then one guess per 5 min)
 *   account  username, any address 20 failures -> the account waits 15 minutes
 *                                  (a brute force spread over many addresses)
 *   address  address, any username 30 failures -> the address waits 15 minutes
 *                                  (password spraying). One person cannot reach
 *                                  it alone: their own lock stops them at 6.
 *
 * No account enumeration:
 *   - keys hash the username as TYPED; an unknown username is counted and
 *     locked exactly like a real one;
 *   - every lock gives the same 429 and the same sentence, whichever counter
 *     tripped;
 *   - a locked attempt is refused before the password is checked, so a
 *     correct password during a lock is not an oracle either.
 *
 * Race-free: an attempt is reserved (counted) inside one transaction with the
 * three rows locked, BEFORE the password is checked. Twenty simultaneous
 * guesses therefore get exactly six tries, not twenty. A correct password then
 * gives its reservation back.
 *
 * Storage: the existing auth_throttle table. `ip_hash` holds the prefixed key
 * ("person:", "account:", "address:" + sha256); `locked_at` holds the time of
 * the most recent counted attempt (epoch ms). Raw usernames and addresses are
 * never stored.
 */
import crypto from "crypto";
import { withTransaction } from "./db";
import type { PoolClient } from "pg";

const MIN = 60_000;

export interface GuardRule {
  name: "person" | "account" | "address";
  /** Counted failures that start a lock. */
  max: number;
  /** Failures older than this (since the last one) no longer count. */
  windowMs: number;
  /** How long a lock lasts after the last counted attempt. */
  lockMs: number;
}

export const LOGIN_GUARD_RULES: readonly GuardRule[] = [
  { name: "person", max: 6, windowMs: 15 * MIN, lockMs: 5 * MIN },
  { name: "account", max: 20, windowMs: 15 * MIN, lockMs: 15 * MIN },
  { name: "address", max: 30, windowMs: 15 * MIN, lockMs: 15 * MIN },
];

export const LOCKED_MESSAGE = "Too many failed attempts. Please try again in a few minutes.";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/** The address to throttle: the first X-Forwarded-For hop the caller passed
 * in (the server removes any the client wrote itself), else the socket address. */
export function callerIp(headers: Record<string, string | undefined>, sourceIp: string | undefined): string {
  const fwd = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || sourceIp || "unknown";
}

function normalUsername(username: string): string {
  return String(username ?? "").trim().toLowerCase().slice(0, 128);
}

export function guardKeys(ip: string, username: string): Record<GuardRule["name"], string> {
  const u = normalUsername(username);
  return {
    person: "person:" + sha(`${ip}\n${u}`),
    account: "account:" + sha(u),
    address: "address:" + sha(ip),
  };
}

export interface Reservation {
  ok: boolean;
  keys: Record<GuardRule["name"], string>;
  /** Which counter refused (for the server log only; never sent to the caller). */
  lockedBy?: GuardRule["name"];
}

interface Row { count: number; last: number }

async function lockRows(client: PoolClient, keys: string[]): Promise<Map<string, Row>> {
  // Create missing rows, then lock all of them in a fixed order (no deadlock).
  await client.query(
    "INSERT INTO auth_throttle (ip_hash, count, locked_at) SELECT k, 0, 0 FROM unnest($1::text[]) AS k ON CONFLICT (ip_hash) DO NOTHING",
    [keys],
  );
  const res = await client.query(
    "SELECT ip_hash, count, locked_at FROM auth_throttle WHERE ip_hash = ANY($1::text[]) ORDER BY ip_hash FOR UPDATE",
    [keys],
  );
  return new Map(res.rows.map((r: any) => [r.ip_hash, { count: Number(r.count) || 0, last: Number(r.locked_at) || 0 }]));
}

/** Count still in the window, or 0 once the window has passed. */
const live = (row: Row, rule: GuardRule, now: number) => (now - row.last > rule.windowMs ? 0 : row.count);

/**
 * Reserve one sign-in attempt. Refused (nothing counted) while any counter is
 * locked; otherwise every counter goes up by one before the password is
 * checked.
 */
export async function reserveLoginAttempt(ip: string, username: string, now = Date.now()): Promise<Reservation> {
  const keys = guardKeys(ip, username);
  return withTransaction(async (client) => {
    const rows = await lockRows(client, Object.values(keys).sort());
    for (const rule of LOGIN_GUARD_RULES) {
      const row = rows.get(keys[rule.name]) ?? { count: 0, last: 0 };
      if (live(row, rule, now) >= rule.max && now - row.last < rule.lockMs) {
        return { ok: false, keys, lockedBy: rule.name };
      }
    }
    for (const rule of LOGIN_GUARD_RULES) {
      const row = rows.get(keys[rule.name]) ?? { count: 0, last: 0 };
      await client.query("UPDATE auth_throttle SET count=$2, locked_at=$3 WHERE ip_hash=$1", [keys[rule.name], live(row, rule, now) + 1, now]);
    }
    return { ok: true, keys };
  });
}

/**
 * The password was right (or the attempt was not a guess, e.g. a correct
 * password on a deactivated account): give the attempt back. Only the
 * person's own counter starts again. The account and address counters just
 * lose this one attempt: the owner signing in must not wipe out the progress
 * of someone guessing the owner's password from elsewhere, and a colleague
 * signing in must not wipe out someone else's spraying.
 */
export async function releaseLoginAttempt(keys: Reservation["keys"]): Promise<void> {
  await withTransaction(async (client) => {
    await client.query("DELETE FROM auth_throttle WHERE ip_hash = $1", [keys.person]);
    await client.query("UPDATE auth_throttle SET count = GREATEST(count - 1, 0) WHERE ip_hash = ANY($1::text[])", [[keys.account, keys.address]]);
  });
}
