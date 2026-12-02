#!/usr/bin/env node
/**
 * Seed ASSETS_DIR (EFS on AWS, a named volume in compose) with the dish photos
 * bundled in the image, ONLY when it holds no photos yet. Uploads made from the
 * menu editor live there too, so an existing directory is never overwritten.
 *
 *   ASSETS_DIR        target (required)
 *   ASSETS_SEED_DIR   source, default /app/pos/aws/hosting/assets
 */
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { POS_ROOT, die, log } from "./dbconfig.mjs";

export function seedAssets(target = process.env.ASSETS_DIR, source = process.env.ASSETS_SEED_DIR || join(POS_ROOT, "pos/aws/hosting/assets")) {
  if (!target) die("ASSETS_DIR is not set");
  if (!existsSync(source)) die(`bundled assets not found at ${source}`);
  mkdirSync(target, { recursive: true });
  const present = readdirSync(target).filter((f) => f !== "lost+found" && !f.startsWith("."));
  if (present.length) {
    log(`assets: ${target} already has ${present.length} entries; left untouched`);
    return false;
  }
  cpSync(source, target, { recursive: true, errorOnExist: false, force: false });
  writeFileSync(join(target, ".seeded-from-image"), `${new Date().toISOString()}\n`);
  log(`assets: seeded ${target} from ${source}`);
  return true;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) seedAssets();
