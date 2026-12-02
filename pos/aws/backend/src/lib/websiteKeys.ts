/**
 * The website's X-API-Key check, in constant time.
 *
 * A Set lookup compared the offered key with the configured ones by ordinary
 * string equality. Both sides are hashed to equal-length SHA-256 digests and
 * compared with timingSafeEqual against EVERY configured key (no early exit),
 * so the response time says nothing about how much of a key was right.
 */
import crypto from "crypto";

const digest = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest();

export function websiteKeyOk(offered: unknown, configured: string = process.env.WEBSITE_API_KEYS || ""): boolean {
  const keys = String(configured).split(",").map((k) => k.trim()).filter(Boolean);
  const key = typeof offered === "string" ? offered : "";
  if (!key || !keys.length) return false;
  const got = digest(key);
  let ok = false;
  for (const k of keys) ok = crypto.timingSafeEqual(got, digest(k)) || ok;
  return ok;
}
