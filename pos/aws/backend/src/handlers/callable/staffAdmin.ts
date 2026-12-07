/**
 * Staff account management — Lambda port of
 * firebase/functions/src/callable/staffAdmin.ts. All guardrails preserved:
 *   - username regex ^[a-z0-9_.]{3,32}$
 *   - password >= 8 chars (MIN_PASSWORD_LENGTH; existing passwords keep working)
 *   - role must be a valid 6-role value
 *   - the last ACTIVE admin can never be demoted/deactivated
 *   - you cannot deactivate your own account
 * Role changes are mirrored into the Cognito `custom:role` claim;
 * deactivation also disables the Cognito user, same as Firebase
 * Auth().updateUser({disabled:true}) did.
 */
import { dispatch } from "../../lib/callable";
import { HttpError, assertAdmin, assertRole } from "../../lib/authz";
import { VALID_ROLES, Role, normalizeRole } from "../../lib/config";
import { generatePasswordHash } from "../../lib/werkzeugHash";
import {
  getUserByUid, usernameTaken, countActiveAdmins, createUserProfile, updateUserProfile,
  listUserProfiles, writeCredential, updateCredential, revokeSessions, writeAudit, UserProfile,
} from "../../lib/repo";
import { createAuthUser, setStaffPassword, setRoleClaim, setDisabled, deleteAuthUser } from "../../lib/cognitoAuth";
import { withTransaction } from "../../lib/db";
import { accessChanged } from "../../lib/broadcastClient";

const USERNAME_RE = /^[a-z0-9_.]{3,32}$/;

/* 8, not 6. On the restaurant LAN a 6-character password sat behind a
   per-address lockout nobody outside could reach; served from a cloud host
   the sign-in page is on the internet, where many addresses can share the
   guessing. Applies to new passwords and resets; existing ones keep working. */
export const MIN_PASSWORD_LENGTH = 8;

const publicUser = (u: UserProfile) => ({ id: u.uid, username: u.username, full_name: u.fullName, phone: u.phone, role: u.role, status: u.status });
function validRole(r: string): r is Role { return (VALID_ROLES as readonly string[]).includes(r); }

export const handler = dispatch({
  async listStaff(_body, event) {
    // The owner reads the list (Staff, view-only); every write stays admin-only.
    assertRole(event as any, ["admin", "owner"]);
    const profiles = await listUserProfiles();
    return { staff: profiles.map(publicUser) };
  },

  async createStaff(body, event) {
    const caller = assertAdmin(event as any);
    const username = String(body?.username ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    const fullName = String(body?.full_name ?? "").trim();
    const phone = String(body?.phone ?? "").trim();
    const role = normalizeRole(body?.role ?? "billing");

    if (!USERNAME_RE.test(username)) throw new HttpError(422, "invalid-argument", "Username must be 3-32 characters: lowercase letters, numbers, dot or underscore only");
    if (!fullName) throw new HttpError(422, "invalid-argument", "Full name is required");
    if (password.length < MIN_PASSWORD_LENGTH) throw new HttpError(422, "invalid-argument", `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    if (!validRole(role)) throw new HttpError(422, "invalid-argument", "Invalid role");
    if (await usernameTaken(username)) throw new HttpError(409, "already-exists", "A staff account with this username already exists");

    // Cognito account first (source of the uid), then the Postgres profile,
    // then the legacy-hash row (ETL/rollback artifact only, never read at
    // runtime after cutover) — if any step after Cognito creation fails, the
    // orphaned Cognito user is harmless (no Postgres profile references it
    // yet) and can be cleaned up by re-running with the same username once
    // the underlying issue is fixed.
    const { uid } = await createAuthUser({ username, displayName: fullName });
    await setStaffPassword(username, password);
    await setRoleClaim(username, role);
    const profile: UserProfile = { uid, username, usernameLower: username, fullName, phone, role, status: "active" };
    await createUserProfile(profile);
    await writeCredential(uid, generatePasswordHash(password), username);
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username, actorRole: caller.role, action: "staff.create", entityType: "user", entityId: uid, details: { username, role } });
    return publicUser(profile);
  },

  async updateStaff(body, event) {
    const caller = assertAdmin(event as any);
    const uid = String(body?.uid ?? "");
    if (!uid) throw new HttpError(422, "invalid-argument", "uid is required");
    const existing = await getUserByUid(uid);
    if (!existing) throw new HttpError(404, "not-found", "Staff member not found");

    const fullName = String(body?.full_name != null ? body.full_name : existing.fullName).trim();
    const phone = String(body?.phone != null ? body.phone : existing.phone ?? "").trim();
    const role = normalizeRole(body?.role ?? existing.role ?? "billing");
    const status = String(body?.status ?? existing.status ?? "active").trim().toLowerCase();
    const password = body?.password != null ? String(body.password) : undefined;

    if (!fullName) throw new HttpError(422, "invalid-argument", "Full name is required");
    if (!validRole(role)) throw new HttpError(422, "invalid-argument", "Invalid role");
    if (status !== "active" && status !== "inactive") throw new HttpError(422, "invalid-argument", "Invalid status");
    // The same guard deactivateStaff has. Without it, "edit my own account,
    // status: inactive" was a side door around it.
    if (uid === caller.uid && status !== "active") throw new HttpError(409, "failed-precondition", "You cannot remove your own account");

    const demotingLastAdmin = existing.role === "admin" && (role !== "admin" || status !== "active");
    if (demotingLastAdmin && (await countActiveAdmins(uid)) === 0) {
      throw new HttpError(409, "failed-precondition", "At least one active admin account must remain");
    }
    const wantsPasswordReset = password !== undefined && password !== "";
    if (wantsPasswordReset && password!.length < MIN_PASSWORD_LENGTH) throw new HttpError(422, "invalid-argument", `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);

    const patch: Partial<Omit<UserProfile, "uid" | "createdAt">> = { fullName, phone, role: role as Role, status: status as "active" | "inactive" };
    await updateUserProfile(uid, patch);
    if (wantsPasswordReset) {
      await updateCredential(uid, { passwordHash: generatePasswordHash(password as string) });
      await setStaffPassword(existing.username, password as string);
      // A reset exists to lock someone out — usually because a device walked
      // off. Leaving their existing 12-hour tokens alive would defeat it.
      // (Deactivation needs no equivalent: authenticate() re-reads `status`
      // on every request, so it already bites immediately.)
      await revokeSessions(uid);
    }
    await setRoleClaim(existing.username, role as Role);
    await setDisabled(existing.username, status !== "active");
    if (role !== existing.role || status !== existing.status || wantsPasswordReset) accessChanged(); // #45
    await writeAudit({
      actorUid: caller.uid, actorUsername: caller.username, actorRole: caller.role, action: "staff.update",
      entityType: "user", entityId: uid,
      details: { username: existing.username, role: { from: existing.role, to: role }, status: { from: existing.status, to: status }, password_reset: wantsPasswordReset },
    });
    return publicUser({ ...existing, ...patch });
  },

  async deactivateStaff(body, event) {
    const caller = assertAdmin(event as any);
    const uid = String(body?.uid ?? "");
    if (!uid) throw new HttpError(422, "invalid-argument", "uid is required");
    if (uid === caller.uid) throw new HttpError(409, "failed-precondition", "You cannot remove your own account");
    const existing = await getUserByUid(uid);
    if (!existing) throw new HttpError(404, "not-found", "Staff member not found");
    if (existing.role === "admin" && (await countActiveAdmins(uid)) === 0) {
      throw new HttpError(409, "failed-precondition", "At least one active admin account must remain");
    }
    await updateUserProfile(uid, { status: "inactive" });
    await setDisabled(existing.username, true);
    accessChanged(); // #45
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username, actorRole: caller.role, action: "staff.deactivate", entityType: "user", entityId: uid, details: { username: existing.username } });
    return { message: "Staff account deactivated" };
  },

  /** #7: only an account with no history goes. Every table that records who
   * did something (bills, orders, sessions, audit...) points at users, so the
   * database itself refuses the delete when there is any. */
  async deleteStaff(body, event) {
    const caller = assertAdmin(event as any);
    const uid = String(body?.uid ?? "");
    if (!uid) throw new HttpError(422, "invalid-argument", "uid is required");
    if (uid === caller.uid) throw new HttpError(409, "failed-precondition", "You cannot remove your own account");
    const existing = await getUserByUid(uid);
    if (!existing) throw new HttpError(404, "not-found", "Staff member not found");
    if (existing.role === "admin" && existing.status === "active" && (await countActiveAdmins(uid)) === 0) {
      throw new HttpError(409, "failed-precondition", "At least one active admin account must remain");
    }
    const history = new HttpError(409, "failed-precondition", "This account has history (bills, orders or audit entries). Deactivate it instead.");
    await withTransaction(async (client) => {
      // #55: the one record of who did something with no foreign key to users.
      if ((await client.query("SELECT 1 FROM bill_voids WHERE voided_by_uid=$1 LIMIT 1", [uid])).rowCount) throw history;
      await client.query("DELETE FROM ws_connections WHERE uid=$1", [uid]);
      await client.query("DELETE FROM users WHERE uid=$1", [uid]); // credentials cascade
    }).catch((e) => {
      throw e?.code === "23503" ? history : e;
    });
    await deleteAuthUser(existing.username);
    accessChanged(); // #45
    await writeAudit({ actorUid: caller.uid, actorUsername: caller.username, actorRole: caller.role, action: "staff.delete", entityType: "user", entityId: uid, details: { username: existing.username } });
    return { message: "Staff account deleted" };
  },
});
