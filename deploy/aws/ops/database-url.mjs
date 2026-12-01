#!/usr/bin/env node
/**
 * Print the server's DATABASE_URL (as pos_app) built from the parts ECS injects:
 * DB_HOST, DB_PORT, DB_NAME and the pos_app secret (POS_APP_SECRET JSON or
 * POS_APP_PASSWORD). Used only by entrypoint.sh, whose $(...) captures it; it
 * is never logged. TLS is verify-full against DB_CA_BUNDLE for a non-local host.
 */
import { appPassword, die, urlFor } from "./dbconfig.mjs";

const host = process.env.DB_HOST;
if (!host) die("DB_HOST is not set");
const t = { host, port: Number(process.env.DB_PORT || 5432), database: process.env.DB_NAME || "posdb" };
let user = "pos_app";
try {
  user = (process.env.POS_APP_SECRET && JSON.parse(process.env.POS_APP_SECRET).username) || user;
} catch {
  /* appPassword() reports a malformed secret */
}
process.stdout.write(urlFor(t, user, appPassword()));
