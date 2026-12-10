/**
 * Staff accounts. Admin only — this is where the owner hands out access.
 *
 * The role picker is the heart of the screen, and it is written for a
 * restaurant owner rather than an administrator: each role is a card that
 * says, in plain words, what that person will and will not be able to do. The
 * consequence of the choice has to be obvious without a manual.
 *
 * Accounts with any history are deactivated, never deleted, because settled
 * bills record who created them and that trail must not break. One made by
 * mistake and never used can be deleted (#7; the server decides which).
 */
import { useEffect, useRef, useState } from "react";
import { useQuery, useAction } from "../lib/useQuery";
import { callable } from "../lib/api";
import { useSession } from "../lib/session";
import { isReadOnly } from "../lib/nav";
import { Button, Card, EmptyState, ErrorNote, Field, Input, Pill, Sheet, Spinner, Toast } from "../components/ui";
import type { Role, Staff } from "../lib/types";
import "./Staff.css";

const ROLE_CARDS: Array<{ role: Role; title: string; can: string; cannot: string }> = [
  {
    role: "admin",
    title: "Admin",
    can: "Everything, including staff accounts and the audit log.",
    cannot: "Nothing is hidden from this role.",
  },
  {
    role: "manager",
    title: "Manager",
    can: "All tills, the menu, tables and reports.",
    cannot: "Cannot manage staff accounts or read the audit log.",
  },
  {
    role: "owner",
    title: "Owner",
    can: "Look at the dashboard and the audit log.",
    cannot: "Cannot bill, settle, or change anything at all.",
  },
  {
    role: "billing",
    title: "Reception / billing",
    can: "Food and bar tills, tables, and the QR orders board.",
    cannot: "Cannot edit the menu, manage tables, or see the kitchen screen.",
  },
  {
    role: "kitchen",
    title: "Kitchen",
    can: "The kitchen screen only.",
    cannot: "Never sees prices, bills, or any money at all.",
  },
  {
    role: "cafe_billing",
    title: "Cafe billing",
    can: "Cafe billing only.",
    cannot: "Cannot touch restaurant billing or the menu.",
  },
  {
    role: "waiter",
    title: "Waiter",
    can: "Takes table orders on the waiter tablet and follows their own orders.",
    cannot: "Cannot bill, accept or reject orders, see other waiters' orders, or open any other screen.",
  },
];

interface Draft {
  /** Sent to the API as `uid`; comes back from it as `id`. */
  uid?: string;
  username: string;
  full_name: string;
  phone: string;
  role: Role;
  password: string;
}

export function StaffScreen() {
  const { user, role } = useSession();
  // The owner sees who works here; only an admin changes anything (server: assertAdmin).
  const readOnly = isReadOnly(role);
  const { data, error, initial, reload } = useQuery<Staff[] | { staff: Staff[] }>("staffAdmin", "listStaff");
  const action = useAction();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [resetting, setResetting] = useState<{ staff: Staff; password: string } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Staff | null>(null);
  const [deactivating, setDeactivating] = useState<Staff | null>(null);

  const staff: Staff[] = Array.isArray(data) ? data : (data?.staff ?? []);

  function flash(message: string) {
    setToast(message);
    setTimeout(() => setToast(null), 2600);
  }

  /* A refusal belongs where the person is looking. The sheet covers the page,
     so an error written on the page (a username already taken, a password
     too short) was invisible: Save seemed to do nothing. Open and close each
     sheet with a clean slate, and show its errors inside it. */
  const sheetOpen = draft !== null || resetting !== null || deleting !== null || deactivating !== null;
  // On a phone the admin has scrolled down to the roles and Save; the
  // refusal sits at the top of the sheet, so bring it into view.
  const sheetError = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (action.error && sheetOpen) sheetError.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [action.error, sheetOpen]);
  function openDraft(next: Draft | null) {
    action.clearError();
    setDraft(next);
  }
  function openReset(next: { staff: Staff; password: string } | null) {
    action.clearError();
    setResetting(next);
  }

  async function save() {
    if (!draft) return;
    const payload: Record<string, unknown> = {
      uid: draft.uid,
      username: draft.username.trim().toLowerCase(),
      full_name: draft.full_name.trim(),
      phone: draft.phone.trim(),
      role: draft.role,
    };
    if (draft.password) payload.password = draft.password;

    const out = await action.run(() =>
      draft.uid ? callable("staffAdmin", "updateStaff", payload) : callable("staffAdmin", "createStaff", payload),
    );
    if (out) {
      flash(draft.uid ? "Saved" : `${draft.full_name || draft.username} can now sign in`);
      setDraft(null);
      reload();
    }
  }

  async function resetPassword() {
    if (!resetting) return;
    const out = await action.run(() =>
      callable("staffAdmin", "updateStaff", { uid: resetting.staff.id, password: resetting.password }),
    );
    if (out) {
      flash(`New password set for ${resetting.staff.username}`);
      setResetting(null);
    }
  }

  function openDelete(next: Staff | null) {
    action.clearError();
    setDeleting(next);
  }
  async function remove() {
    if (!deleting) return;
    const out = await action.run(() => callable("staffAdmin", "deleteStaff", { uid: deleting.id }));
    if (out) {
      flash(`${deleting.username} was deleted`);
      setDeleting(null);
      reload();
    }
  }

  function openDeactivate(next: Staff | null) {
    action.clearError();
    setDeactivating(next);
  }
  async function deactivate() {
    if (!deactivating) return;
    // Toast only on success — a failed deactivation must not tell the owner
    // that someone who still has access "can no longer sign in".
    const out = await action.run(() => callable("staffAdmin", "deactivateStaff", { uid: deactivating.id }));
    if (out) {
      flash(`${deactivating.username} can no longer sign in`);
      setDeactivating(null);
      reload();
    }
  }
  async function reactivate(member: Staff) {
    const out = await action.run(() => callable("staffAdmin", "updateStaff", { uid: member.id, status: "active" }));
    if (out) flash(`${member.username} can sign in again`);
    reload();
  }

  return (
    <div className="stf">
      <header className="board-head">
        <h1>Staff</h1>
        <p>Who can sign in, and what each person is allowed to do.</p>
      </header>

      {!readOnly && (
        <Button variant="primary" onClick={() => openDraft({ username: "", full_name: "", phone: "", role: "billing", password: "" })}>
          + Add a staff member
        </Button>
      )}

      {action.error && !sheetOpen && <ErrorNote message={action.error} />}
      {error && <ErrorNote message={error} onRetry={reload} />}

      {initial ? (
        <Spinner label="Loading staff" />
      ) : staff.length === 0 ? (
        <EmptyState title="No staff accounts yet" hint="Add your first account to let someone sign in." />
      ) : (
        <ul className="stf-list">
          {staff.map((member) => {
            const active = (member.status || "active") === "active";
            const isSelf = member.id === user?.id;
            return (
              <li key={member.id}>
                <Card className={active ? "stf-card" : "stf-card is-off"}>
                  <div className="stf-card-main">
                    <strong>{member.full_name || member.username}</strong>
                    <span className="stf-username">@{member.username}</span>
                    <div className="stf-tags">
                      <Pill tone={member.role === "admin" ? "new" : "neutral"}>
                        {ROLE_CARDS.find((r) => r.role === member.role)?.title ?? member.role}
                      </Pill>
                      {active ? readOnly && <Pill tone="done">Active</Pill> : <Pill tone="danger">Deactivated</Pill>}
                      {isSelf && <Pill tone="warn">You</Pill>}
                    </div>
                  </div>
                  {!readOnly && <div className="stf-card-actions">
                    <Button
                      onClick={() =>
                        openDraft({
                          uid: member.id,
                          username: member.username,
                          full_name: member.full_name ?? "",
                          phone: member.phone ?? "",
                          role: member.role,
                          password: "",
                        })
                      }
                    >
                      Edit
                    </Button>
                    <Button onClick={() => openReset({ staff: member, password: "" })}>Password</Button>
                    <Button
                      variant={active ? "danger" : "secondary"}
                      onClick={() => (active ? openDeactivate(member) : reactivate(member))}
                      disabled={action.busy || (isSelf && active)}
                      title={isSelf && active ? "You cannot deactivate your own account" : undefined}
                    >
                      {active ? "Deactivate" : "Reactivate"}
                    </Button>
                    {!isSelf && <Button variant="danger" onClick={() => openDelete(member)} disabled={action.busy}>Delete</Button>}
                  </div>}
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <Sheet
        open={draft !== null}
        onClose={() => openDraft(null)}
        title={draft?.uid ? "Edit staff member" : "New staff member"}
        subtitle="Changing someone's role takes effect on their very next tap — they do not need to sign in again."
        footer={
          <>
            <Button onClick={() => openDraft(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={save}
              disabled={action.busy || !draft?.username.trim() || (!draft?.uid && !draft?.password)}
            >
              Save
            </Button>
          </>
        }
      >
        {draft && (
          <>
            <div ref={sheetError}>{action.error && <ErrorNote message={action.error} />}</div>
            <Field label="Full name">
              <Input value={draft.full_name} onChange={(e) => setDraft({ ...draft, full_name: e.target.value })} />
            </Field>
            <Field label="Username" hint="What they type to sign in.">
              <Input
                value={draft.username}
                onChange={(e) => setDraft({ ...draft, username: e.target.value })}
                autoCapitalize="none"
                disabled={!!draft.uid}
              />
            </Field>
            <Field label="Phone (optional)">
              <Input value={draft.phone} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} inputMode="tel" />
            </Field>
            {!draft.uid && (
              <Field label="Password" hint="At least 8 characters. Tell them this password directly; they can keep using it.">
                <Input value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} />
              </Field>
            )}

            <span className="ui-field-label">What can this person do?</span>
            <div className="stf-roles">
              {ROLE_CARDS.map((card) => (
                <label key={card.role} className={draft.role === card.role ? "stf-role is-selected" : "stf-role"}>
                  <input
                    type="radio"
                    name="role"
                    checked={draft.role === card.role}
                    onChange={() => setDraft({ ...draft, role: card.role })}
                  />
                  <strong>{card.title}</strong>
                  <span className="stf-can">{card.can}</span>
                  <span className="stf-cannot">{card.cannot}</span>
                </label>
              ))}
            </div>
          </>
        )}
      </Sheet>

      <Sheet
        open={resetting !== null}
        onClose={() => openReset(null)}
        title={`New password for ${resetting?.staff.username ?? ""}`}
        subtitle="Tell them the new password directly. Nobody is emailed."
        footer={
          <>
            <Button onClick={() => openReset(null)}>Cancel</Button>
            <Button variant="primary" onClick={resetPassword} disabled={action.busy || !resetting?.password}>
              Set password
            </Button>
          </>
        }
      >
        {resetting && (
          <>
            <div ref={sheetError}>{action.error && <ErrorNote message={action.error} />}</div>
            <Field label="New password" hint="At least 8 characters.">
              <Input value={resetting.password} onChange={(e) => setResetting({ ...resetting, password: e.target.value })} />
            </Field>
          </>
        )}
      </Sheet>

      <Sheet
        open={deleting !== null}
        onClose={() => openDelete(null)}
        title={`Delete ${deleting?.full_name || deleting?.username || ""}?`}
        footer={
          <>
            <Button onClick={() => openDelete(null)}>Cancel</Button>
            <Button variant="danger" onClick={remove} disabled={action.busy}>Delete account</Button>
          </>
        }
      >
        <div ref={sheetError}>{action.error && <ErrorNote message={action.error} />}</div>
        <p>Only an account with no bills, orders or audit entries can be deleted. Anyone who has worked a shift is deactivated instead, so the records keep their name.</p>
      </Sheet>

      <Sheet
        open={deactivating !== null}
        onClose={() => openDeactivate(null)}
        title={`Deactivate ${deactivating?.full_name || deactivating?.username || ""}?`}
        footer={
          <>
            <Button onClick={() => openDeactivate(null)}>Cancel</Button>
            <Button variant="danger" onClick={deactivate} disabled={action.busy}>Deactivate account</Button>
          </>
        }
      >
        <div ref={sheetError}>{action.error && <ErrorNote message={action.error} />}</div>
        <p>They can't sign in; their history is kept. You can reactivate later.</p>
      </Sheet>

      {toast && <Toast message={toast} />}
    </div>
  );
}
