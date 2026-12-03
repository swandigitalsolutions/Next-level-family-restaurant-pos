import { HttpError } from "./authz";

/** Invisible characters that can disguise text on screen: zero-width spaces
 * and joiners, direction marks, bidi embeddings/overrides/isolates, the word
 * joiner and the BOM (security L1). Written as escapes so it stays reviewable;
 * the web's lib/waiterCart uses the same class.
 * For .replace() ONLY: it is a /g regex, so .test() would carry lastIndex
 * from one call to the next and alternate between true and false. */
export const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Free text from a till or tablet (a note, a reason): invisible characters
 * removed, control characters out, whitespace collapsed, trimmed, at most
 * `max` characters (422 beyond). Empty is null. Stored and shown as text,
 * never as markup. */
export function cleanText(raw: unknown, max: number, what: string): string | null {
  if (raw === undefined || raw === null) return null;
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(INVISIBLE_CHARS, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length > max) throw new HttpError(422, "invalid-argument", `${what} can be at most ${max} characters.`);
  return s;
}
