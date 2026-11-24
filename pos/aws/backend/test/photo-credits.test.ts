/**
 * Licence obligations for the menu photos. CC BY / CC BY-SA photos must be
 * credited where guests see them; 14 photos replaced on 25 Sep 2026 were
 * credited only in a QA folder, and 8 dishes still credited the old photos.
 */
import "./_env";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildServer } from "../src/server/index";
import { licenseUrlFor, photoCredits } from "../src/lib/photoCredits";
import menuCredits from "../src/data/menu-credits.json";

const ROOT = join(__dirname, "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const images = JSON.parse(read("db/data/menu-images.json")) as Record<string, string>;
const replacements = JSON.parse(read("hosting/assets/menu/replacement-photo-credits.json")) as Record<
  string, { file: string; page: string; licence: string; author: string }
>;
const creditsMd = read("hosting/assets/menu/CREDITS.md");
const credits = menuCredits as Record<string, { author: string; license: string; sourceUrl: string }>;

/** Dishes whose photo is cropped from the restaurant's own menu card. */
const ownPhotos = new Set(
  [...creditsMd.slice(creditsMd.indexOf("## Photos cropped from the restaurant")).matchAll(/^- (.+)$/gm)].map((m) => m[1].trim().toLowerCase()),
);
const baseName = (dish: string) => dish.replace(/\s*\((Full|Half)\)$/i, "").trim().toLowerCase();

const app = buildServer({ logger: false }).app;
after(() => app.close());

test("every menu photo is either credited or one of the restaurant's own", () => {
  const uncredited = Object.keys(images).filter((dish) => !credits[dish] && !ownPhotos.has(baseName(dish)) && !ownPhotos.has(dish.toLowerCase()));
  assert.deepEqual(uncredited, []);
});

test("replacement photos are credited to their own authors, not the photos they replaced", () => {
  const byFile = new Map(Object.values(replacements).map((r) => [r.file, r]));
  let checked = 0;
  for (const [dish, file] of Object.entries(images)) {
    const r = byFile.get(file);
    if (!r) continue;
    checked += 1;
    assert.deepEqual(credits[dish], { author: r.author, license: r.licence, sourceUrl: r.page }, dish);
  }
  assert.ok(checked >= 14, `expected all replaced photos, checked ${checked}`);
  assert.equal(credits["Chicken Tikka"].author, "Charles Haynes from Hobart, Australia");
  assert.equal(credits["Plain Dosa"].license, "CC BY-SA 4.0");
});

test("every CC BY and CC BY-SA credit links its licence and its source", () => {
  for (const [dish, c] of Object.entries(credits)) {
    assert.match(c.sourceUrl, /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/, dish);
    if (/^CC BY/.test(c.license)) assert.ok(licenseUrlFor(c.license), `${dish}: no licence link for ${c.license}`);
  }
  assert.equal(licenseUrlFor("CC BY-SA 4.0"), "https://creativecommons.org/licenses/by-sa/4.0/");
  assert.equal(licenseUrlFor("CC BY 2.0"), "https://creativecommons.org/licenses/by/2.0/");
  assert.equal(licenseUrlFor("CC0"), "https://creativecommons.org/publicdomain/zero/1.0/");
  assert.equal(licenseUrlFor("Public domain"), null);
});

test("the credits are public, grouped per photo, and state the changes made", async () => {
  const res = await app.inject({ url: "/api/credits/photos" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.match(body.notice, /cropped, resized and converted/);
  assert.match(body.notice, /same licence/);
  assert.equal(body.photos.length, new Set(Object.values(credits).map((c) => c.sourceUrl)).size);
  const tikka = body.photos.find((p: any) => p.dishes.includes("Chicken Tikka"));
  assert.deepEqual(
    { author: tikka.author, license: tikka.license, licenseUrl: tikka.licenseUrl },
    { author: "Charles Haynes from Hobart, Australia", license: "CC BY-SA 2.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/2.0/" },
  );
  const shared = photoCredits().find((p) => p.dishes.length > 1);
  assert.ok(shared, "Full and Half portions share one credit");
});

test("CREDITS.md lists the replacement photos' real authors", () => {
  for (const r of Object.values(replacements)) {
    assert.ok(creditsMd.includes(r.page), `CREDITS.md is missing ${r.file}`);
  }
});
