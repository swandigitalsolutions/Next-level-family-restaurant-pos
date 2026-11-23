/**
 * loginWithPassword — Lambda port of
 * firebase/functions/src/callable/loginWithPassword.ts.
 *
 * UX stays identical (username + password, one call, get a usable session
 * back) but the mechanism changes: Cognito is now the credential store, so
 * this handler calls `AdminInitiateAuth` directly instead of verifying a
 * Werkzeug hash and minting a custom token. The legacy hash in
 * `user_credentials` is kept only for ETL/rollback verification — see
 * aws/db/scripts/migrate-from-firestore.mjs — and is never read here.
 *
 * This is the one callable route exposed WITHOUT a Cognito authorizer (see
 * api-stack.ts) since the caller has no token yet.
 */
import { findUserByUsername } from "../../lib/repo";
import { callerIp, reserveLoginAttempt, releaseLoginAttempt, LOCKED_MESSAGE } from "../../lib/loginGuard";
import { signInWithPassword } from "../../lib/cognitoAuth";
import { ok, err, withErrors } from "../../lib/http";

/* Not used by the self-hosted server (src/server/auth.ts is), kept for the
   AWS track. Same protection as the server: account-based lockout with a
   per-address ceiling (lib/loginGuard). It used to answer "deactivated"
   BEFORE checking the password, which told a stranger the account existed;
   a deactivated user is disabled in Cognito too, so it now gets the same
   "Invalid username or password" as anyone with a wrong password. */
export const handler = withErrors(async (event: any) => {
  const body = event.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body) : {};
  const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const sourceIp = event.requestContext?.http?.sourceIp;

  const username = String(body?.username ?? "").trim().toLowerCase();
  const password = String(body?.password ?? "");
  if (!username || !password) return err("Username and password are required", 400, "invalid-argument");

  const reservation = await reserveLoginAttempt(callerIp(headers as any, sourceIp), username);
  if (!reservation.ok) return err(LOCKED_MESSAGE, 429, "resource-exhausted");

  const profile = await findUserByUsername(username);
  const tokens = profile ? await signInWithPassword(username, password) : null;
  if (!profile || !tokens || (profile.status || "active") !== "active") {
    return err("Invalid username or password", 401, "unauthenticated");
  }
  await releaseLoginAttempt(reservation.keys);

  return ok({
    token: tokens.idToken,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresIn: tokens.expiresIn,
    user: { id: profile.uid, username: profile.username, full_name: profile.fullName, role: profile.role },
  });
});
