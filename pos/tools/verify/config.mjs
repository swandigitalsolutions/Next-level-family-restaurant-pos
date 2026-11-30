/**
 * Shared settings for the verification tools. Nothing machine-specific is
 * written here: every address, password and path comes from the environment
 * or from the git-ignored dev-logins.json next to this file.
 *
 * These tools create orders, bills and staff accounts. They refuse to run
 * against anything but this computer unless POS_ALLOW_REMOTE=1 is set, and
 * must never be pointed at the restaurant's live system.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, "../../..");
export const BACKEND = join(REPO, "pos/aws/backend");
/** `pg` from the backend's own dependencies, so the tools need no install of their own. */
export const requireBackend = createRequire(join(BACKEND, "package.json"));

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;
export function assertLocal(url, what) {
  const host = new URL(url).hostname;
  if (!LOCAL.test(host) && process.env.POS_ALLOW_REMOTE !== "1") {
    throw new Error(`${what} points at ${host}. These tools write test data; set POS_ALLOW_REMOTE=1 only for a disposable test server.`);
  }
  return url;
}

export const BASE = assertLocal(process.env.POS_BASE_URL || "http://127.0.0.1:8080", "POS_BASE_URL");

/** A connection string from the environment, checked to be local. */
export function dbUrl(name, required = true) {
  const v = process.env[name];
  if (!v) {
    if (required) throw new Error(`Set ${name} (see pos/tools/verify/README.md).`);
    return null;
  }
  return assertLocal(v.replace(/^postgres(ql)?:/, "http:"), name) && v;
}

/**
 * Passwords of the local test accounts, by username: from POS_DEV_LOGINS
 * (JSON), else from dev-logins.json. Copy dev-logins.example.json to start.
 */
let logins = null;
export function devLogins() {
  if (logins) return logins;
  if (process.env.POS_DEV_LOGINS) logins = JSON.parse(process.env.POS_DEV_LOGINS);
  else {
    const file = process.env.POS_DEV_LOGINS_FILE || join(HERE, "dev-logins.json");
    if (!existsSync(file)) throw new Error(`No test logins: create ${file} from dev-logins.example.json, or set POS_DEV_LOGINS.`);
    logins = JSON.parse(readFileSync(file, "utf8"));
  }
  return logins;
}
export function passwordFor(user) {
  const p = devLogins()[user];
  if (!p) throw new Error(`No password for test account "${user}" in the test logins.`);
  return p;
}
