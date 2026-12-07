/** Restaurant-day arguments shared by the report-style reads. */
import { HttpError } from "./authz";
import { dateKey } from "./money";
import { RESTAURANT_TZ } from "./config";

/** A date that is given must be a real calendar day: 2026-13-45 reached
 * Postgres as ::date and came back a 500. Missing means null. */
export function realDay(raw: unknown, name: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = String(raw);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  if (!m || new Date(t).toISOString().slice(0, 10) !== s) throw new HttpError(422, "invalid-argument", `${name} must be a real date, YYYY-MM-DD`);
  return s;
}

export const today = () => dateKey(new Date(), RESTAURANT_TZ);

/** body.from..body.to (default today), capped so one request cannot scan
 * years of history (security L2). */
export function dayRange(body: any, maxDays: number): { from: string; to: string } {
  const from = realDay(body?.from, "from") ?? today();
  const to = realDay(body?.to, "to") ?? from;
  if (to < from) throw new HttpError(422, "invalid-argument", "to must not be before from");
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 > maxDays) throw new HttpError(422, "invalid-argument", `Choose at most ${maxDays} days`);
  return { from, to };
}
