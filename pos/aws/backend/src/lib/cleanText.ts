import { HttpError } from "./authz";

/** Free text from a till or tablet (a note, a reason): control characters
 * out, whitespace collapsed, trimmed, at most `max` characters (422 beyond).
 * Empty is null. Stored and shown as text, never as markup. */
export function cleanText(raw: unknown, max: number, what: string): string | null {
  if (raw === undefined || raw === null) return null;
  // eslint-disable-next-line no-control-regex
  const s = String(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length > max) throw new HttpError(422, "invalid-argument", `${what} can be at most ${max} characters.`);
  return s;
}
