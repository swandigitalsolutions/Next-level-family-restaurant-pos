/**
 * Attribution for the menu photos taken from Wikimedia Commons.
 *
 * CC BY and CC BY-SA require visible credit (author, licence with a link,
 * source, and a note of any changes); CC BY-SA also requires an adapted photo
 * to be shared under the same licence. The guest QR menu links to a page that
 * renders this list (GET /api/credits/photos). Photos cropped from the
 * restaurant's own printed menu card need no credit and are not listed.
 *
 * The data, keyed by dish, is data/menu-credits.json; it is also sent to the
 * separate website with each dish (handlers/http/websiteMenu.ts).
 */
import menuCredits from "../data/menu-credits.json";

export interface PhotoCredit {
  dishes: string[];
  author: string;
  license: string;
  licenseUrl: string | null;
  sourceUrl: string;
}

export const PHOTO_CREDIT_NOTICE =
  "These menu photos come from Wikimedia Commons. Each was cropped, resized and converted to WebP " +
  "for the menu. Photos under a CC BY-SA licence are shared, in that adapted form, under the same licence.";

/** The licence deed for a Creative Commons licence name such as "CC BY-SA 4.0". */
export function licenseUrlFor(license: string): string | null {
  const name = license.trim();
  if (/^CC0\b/i.test(name)) return "https://creativecommons.org/publicdomain/zero/1.0/";
  const m = /^CC (BY(?:-SA)?) (\d\.\d)$/i.exec(name);
  if (m) return `https://creativecommons.org/licenses/${m[1].toLowerCase()}/${m[2]}/`;
  return null; // public domain: no licence to link; the source page says why
}

/** One entry per photo; dishes that share a photo (Full/Half) are grouped. */
export function photoCredits(): PhotoCredit[] {
  const bySource = new Map<string, PhotoCredit>();
  const all = menuCredits as Record<string, { author: string; license: string; sourceUrl: string }>;
  for (const [dish, c] of Object.entries(all)) {
    const entry = bySource.get(c.sourceUrl);
    if (entry) entry.dishes.push(dish);
    else bySource.set(c.sourceUrl, { dishes: [dish], author: c.author, license: c.license, licenseUrl: licenseUrlFor(c.license), sourceUrl: c.sourceUrl });
  }
  return [...bySource.values()].sort((a, b) => a.dishes[0].localeCompare(b.dishes[0]));
}
