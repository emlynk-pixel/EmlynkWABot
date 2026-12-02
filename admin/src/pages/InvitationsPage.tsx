import { useCallback, useEffect, useState, type FormEvent } from "react";
import { canInviteUsers, useAuth } from "../auth/AuthProvider";
import { assignableRoleOptions, ROLES, canManageUser, resolveRoleLabel, type Role } from "../auth/roles";
import { OwnerBadge } from "../components/OwnerBadge";
import { Icon } from "../components/Icon";
import { LoadingState } from "../components/States";
import { deactivateUser, inviteUser, listUsers, type RoleOption, type UserSummary } from "../api/admin";
import { ApiError } from "../api/client";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { FormField, fieldA11y } from "../components/Form";
import { inputClass } from "../components/ui";
import { MAX_EMAIL_LENGTH, MAX_NAME_LENGTH, emailError, nameError } from "../components/validation";

const dateFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Colombo", day: "2-digit", month: "short", year: "numeric" });

const ROLE_HELP: Record<Role, string> = {
    OWNER: "Everything an Admin does, plus managing Admin accounts.",
    ADMIN: "Everything, including Settings, Work Allocation, verification and managing the users below Admin.",
    TEAM_LEAD: "Candidates (all of them), Need Attention, Work Allocation, Jobs, Agents, Clients and the Daily Report. No Settings, user management or Admin-only actions.",
    ANALYST: "Reviews documents and works on candidates; no police-date corrections.",
    REGISTRATION_DESK: "Registers and looks up candidates only.",
    JOB_HANDLER: "Manages Jobs, Agents and Clients; views candidates without changing them.",
};

// Supabase invitation links expire (24 hours by default): older invitations need resending.
const INVITATION_LINK_LIFETIME_MS = 24 * 60 * 60 * 1000;
const invitationExpired = (invitedAt: string) => Date.now() - new Date(invitedAt).getTime() > INVITATION_LINK_LIFETIME_MS;

const STATUS_BADGE: Record<string, { label: string; icon: "schedule" | "check_circle" | "cancel"; className: string }> = {
    INVITED: { label: "Invitation sent", icon: "schedule", className: "bg-review-bg text-review border-review-border" },
    ACTIVE: { label: "Active", icon: "check_circle", className: "bg-verified-bg text-verified border-verified-border" },
    INACTIVE: { label: "Inactive", icon: "cancel", className: "bg-pending-bg text-pending border-pending-border" },
};

// Invite User. OWNER invites Admins and below, ADMIN the roles below Admin; both see
// the users, and re-send / deactivate only the accounts they may manage (an ADMIN:
// below Admin). The server enforces all of it. Supabase Auth sends the invitation email and
// owns the password; the role chosen here is stored by the backend in the
// application account, never in the invitation itself.
// embedded: shown as a Settings tab (Settings owns the page title).
export function InvitationsPage({ embedded = false }: { embedded?: boolean } = {}) {
    const { user, token } = useAuth();
    const allowed = canInviteUsers(user);

    const [users, setUsers] = useState<UserSummary[]>([]);
    const [rolesList, setRolesList] = useState<RoleOption[] | undefined>(undefined);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const roles = assignableRoleOptions(user, rolesList);
    const roleName = (key: string) => resolveRoleLabel(key, rolesList);
    const defaultRole = roles.find((r) => r.key === ROLES.ANALYST)?.key ?? roles[0]?.key ?? ROLES.JOB_HANDLER;

    const [name, setName] = useState("");
    const [email, setEmail] = useState("");
    const [role, setRole] = useState<string>(defaultRole);
    const [submitting, setSubmitting] = useState(false);
    const [formSuccess, setFormSuccess] = useState<string | null>(null);
    const [formError, setFormError] = useState<string | null>(null);
    const [fieldErrors, setFieldErrors] = useState<{ name?: string | null; email?: string | null }>({});
    const [actionError, setActionError] = useState<string | null>(null);
    const [busyId, setBusyId] = useState<string | null>(null);
    const [pendingDeactivate, setPendingDeactivate] = useState<UserSummary | null>(null);

    const load = useCallback(async () => {
        if (!allowed || !token) return;
        setFetchError(null);
        try {
            const data = await listUsers(token);
            setUsers(data.users);
            setRolesList(data.roles);
        } catch (err) {
            setFetchError(err instanceof ApiError ? err.message : "Failed to load users.");
        } finally {
            setLoading(false);
        }
    }, [allowed, token]);

    useEffect(() => {
        load();
    }, [load]);

    async function sendInvite(payload: { name: string; email: string; role: string }) {
        const result = await inviteUser(token ?? "", payload);
        setFormSuccess(result.outcome === "REACTIVATED"
            ? `${result.user.email} already had an account; it is active again as ${roleName(result.user.role)}.`
            : `Invitation sent to ${result.user.email}. They set their password from the link in the email.`);
        await load();
    }

    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        setFormError(null);
        setFormSuccess(null);
        const errors = { name: nameError(name), email: emailError(email, { required: "Enter the person's email address." }) };
        setFieldErrors(errors);
        if (errors.name || errors.email) {
            document.getElementById(errors.name ? "invite-name" : "invite-email")?.focus();
            return;
        }
        setSubmitting(true);
        try {
            await sendInvite({ name: name.trim(), email: email.trim(), role });
            setName("");
            setEmail("");
            setRole(defaultRole);
        } catch (err) {
            setFormError(err instanceof ApiError ? err.message : "Failed to send the invitation. Please try again.");
        } finally {
            setSubmitting(false);
        }
    }

    async function resend(target: UserSummary) {
        setBusyId(target.userId);
        setActionError(null);
        setFormSuccess(null);
        try {
            await sendInvite({ name: target.name, email: target.email, role: target.role });
        } catch (err) {
            setActionError(err instanceof ApiError ? err.message : "Failed to send the invitation.");
        } finally {
            setBusyId(null);
        }
    }

    function deactivate(target: UserSummary) {
        setPendingDeactivate(target);
    }

    async function confirmDeactivate() {
        if (!pendingDeactivate) return;
        const target = pendingDeactivate;
        setBusyId(target.userId);
        setActionError(null);
        try {
            await deactivateUser(token ?? "", target.userId);
            setPendingDeactivate(null);
            await load();
        } catch (err) {
            setActionError(err instanceof ApiError ? err.message : "Failed to deactivate the user.");
        } finally {
            setBusyId(null);
        }
    }

    if (!allowed) {
        return (
            <div className="mx-auto max-w-4xl p-6">
                <div className="rounded-lg border border-critical-border bg-critical-bg p-6 text-center text-critical">
                    <Icon name="lock" className="mx-auto mb-2 size-8 text-critical" />
                    <h2 className="text-headline-sm font-semibold">Access Restricted</h2>
                    <p className="mt-1 text-body-sm text-ink-muted">Only users with the <strong>Owner</strong> or <strong>Admin</strong> role can invite users.</p>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <div>
                {embedded
                    ? <h2 className="text-headline-md text-ink">Invite User</h2>
                    : <h1 className="text-headline-lg text-ink">Invite User</h1>}
                <p className="mt-1 text-body-sm text-ink-muted">
                    Invite staff by email. They receive a sign-in invitation, choose their own password, and can use the console once they finish setting up.
                </p>
            </div>

            <div className="rounded-xl border border-border bg-surface p-6 shadow-sm">
                <div className="mb-5 flex items-center gap-2 border-b border-border pb-4">
                    <Icon name="person_add" className="size-5 text-primary" />
                    <h2 className="text-headline-sm font-semibold text-ink">Invite a new user</h2>
                </div>

                {formSuccess && (
                    <div className="mb-5 flex items-start gap-3 rounded-lg border border-verified-border bg-verified-bg p-4 text-body-sm text-verified" role="status">
                        <Icon name="check_circle" className="size-5 shrink-0" />
                        <p>{formSuccess}</p>
                    </div>
                )}
                {formError && (
                    <div className="mb-5 flex items-start gap-3 rounded-lg border border-critical-border bg-critical-bg p-4 text-body-sm text-critical" role="alert">
                        <Icon name="error" className="size-5 shrink-0" />
                        <div>
                            <p className="font-medium">Cannot send the invitation</p>
                            <p className="text-ink-soft">{formError}</p>
                        </div>
                    </div>
                )}

                <form onSubmit={handleSubmit} className="space-y-5" noValidate>
                    <div className="grid grid-cols-1 items-start gap-5 md:grid-cols-3">
                        <FormField id="invite-name" label="Full Name" required error={fieldErrors.name}>
                            <input
                                {...fieldA11y("invite-name", fieldErrors.name)}
                                type="text"
                                value={name}
                                onChange={(e) => {
                                    setName(e.target.value);
                                    if (fieldErrors.name) setFieldErrors((current) => ({ ...current, name: nameError(e.target.value) }));
                                }}
                                placeholder="e.g. Chaminda Silva"
                                maxLength={MAX_NAME_LENGTH}
                                className={inputClass(Boolean(fieldErrors.name))}
                            />
                        </FormField>
                        <FormField id="invite-email" label="Email Address" required help="The invitation is sent here; it becomes the person's sign-in email." error={fieldErrors.email}>
                            <input
                                {...fieldA11y("invite-email", fieldErrors.email)}
                                type="email"
                                value={email}
                                onChange={(e) => {
                                    setEmail(e.target.value);
                                    if (fieldErrors.email) setFieldErrors((current) => ({ ...current, email: emailError(e.target.value, { required: "Enter the person's email address." }) }));
                                }}
                                placeholder="e.g. chaminda@example.com"
                                maxLength={MAX_EMAIL_LENGTH}
                                className={inputClass(Boolean(fieldErrors.email))}
                            />
                        </FormField>
                        <FormField id="invite-role" label="Role" required help={ROLE_HELP[role as Role] ?? "Custom role: permissions are configured in Settings > Access & Notifications."}>
                            <select id="invite-role" value={role} onChange={(e) => setRole(e.target.value)} className={inputClass()}>
                                {roles.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
                            </select>
                        </FormField>
                    </div>
                    <div className="flex justify-end border-t border-border pt-4">
                        <button
                            type="submit"
                            disabled={submitting}
                            className="flex h-8 items-center gap-2 rounded-lg bg-primary px-2.5 text-label-md font-medium text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60"
                        >
                            <Icon name={submitting ? "progress_activity" : "send"} className={`size-4 ${submitting ? "animate-spin" : ""}`} />
                            <span>{submitting ? "Sending…" : "Send Invitation"}</span>
                        </button>
                    </div>
                </form>
            </div>

            {/* The users and their re-send / deactivate actions: ADMIN only. */}
            {allowed && <div className="rounded-lg border border-border bg-surface p-6 shadow-sm">
                <div className="mb-4 flex items-center justify-between border-b border-border pb-4">
                    <div>
                        <h2 className="text-headline-sm font-semibold text-ink">Users</h2>
                        <p className="text-body-sm text-ink-muted">Everyone invited to the console and their status.</p>
                    </div>
                    <button type="button" onClick={() => load()} className="flex h-8 items-center gap-1 rounded-lg border border-border-strong bg-surface px-3 text-label-sm text-ink hover:bg-canvas">
                        <Icon name="refresh" className="size-4" />
                        <span>Refresh</span>
                    </button>
                </div>

                {fetchError && <div role="alert" className="mb-4 rounded-lg border border-critical-border bg-critical-bg p-3 text-body-sm text-critical">{fetchError}</div>}
                {actionError && <div role="alert" className="mb-4 rounded-lg border border-critical-border bg-critical-bg p-3 text-body-sm text-critical">{actionError}</div>}

                {loading ? (
                    <LoadingState label="Loading users…" />
                ) : (
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-body-sm">
                            <thead className="border-b border-border text-label-md text-ink">
                                <tr>
                                    <th className="px-4 py-3">User</th>
                                    <th className="px-4 py-3">Role</th>
                                    <th className="px-4 py-3">Status</th>
                                    <th className="px-4 py-3">Added</th>
                                    <th className="px-4 py-3 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                                {users.map((entry) => {
                                    const badge = STATUS_BADGE[entry.status] ?? STATUS_BADGE.INACTIVE;
                                    // Never your own account or an Owner's; an Admin: never an Admin's.
                                    const manageable = canManageUser(user, entry, rolesList);
                                    return (
                                        <tr key={entry.userId}>
                                            <td className="px-4 py-3">
                                                <p className="font-medium text-ink">{entry.name}{entry.role === ROLES.OWNER && <OwnerBadge />}</p>
                                                <p className="text-label-sm text-ink-subtle">{entry.email}</p>
                                            </td>
                                            <td className="px-4 py-3">{roleName(entry.role)}</td>
                                            <td className="px-4 py-3">
                                                <span className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-label-sm font-medium ${badge.className}`}>
                                                    <Icon name={badge.icon} className="size-3.5" />
                                                    {badge.label}
                                                </span>
                                                {entry.status === "INVITED" && entry.invitedAt && (
                                                    <p className="mt-1 text-label-sm text-ink-subtle">
                                                        Sent {dateFormat.format(new Date(entry.invitedAt))}
                                                        {invitationExpired(entry.invitedAt) && <span className="text-review"> · link expired, resend</span>}
                                                    </p>
                                                )}
                                            </td>
                                            <td className="px-4 py-3 text-label-sm text-ink-subtle">{dateFormat.format(new Date(entry.createdDate))}</td>
                                            <td className="space-x-3 px-4 py-3 text-right">
                                                {entry.status !== "ACTIVE" && manageable && roles.some((opt) => opt.key === entry.role) && (
                                                    <button type="button" onClick={() => resend(entry)} disabled={busyId === entry.userId} className="text-label-sm text-primary hover:underline disabled:opacity-50">
                                                        {entry.status === "INVITED" ? "Resend invitation" : "Re-invite"}
                                                    </button>
                                                )}
                                                {entry.status !== "INACTIVE" && manageable && (
                                                    <button type="button" onClick={() => deactivate(entry)} disabled={busyId === entry.userId} className="text-label-sm text-critical hover:underline disabled:opacity-50">
                                                        {entry.status === "INVITED" ? "Revoke invitation" : "Deactivate"}
                                                    </button>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>}

            {pendingDeactivate && (
                <ConfirmDialog
                    open={Boolean(pendingDeactivate)}
                    title={pendingDeactivate.status === "INVITED" ? "Revoke Invitation" : "Deactivate User"}
                    message={
                        pendingDeactivate.status === "INVITED" ? (
                            <span>
                                Are you sure you want to revoke the invitation for <strong>{pendingDeactivate.name}</strong> ({pendingDeactivate.email})? They will no longer be able to use the admin console.
                            </span>
                        ) : (
                            <span>
                                Are you sure you want to deactivate <strong>{pendingDeactivate.name}</strong>? They will no longer be able to use the admin console.
                            </span>
                        )
                    }
                    confirmLabel={pendingDeactivate.status === "INVITED" ? "Revoke invitation" : "Deactivate"}
                    cancelLabel="Cancel"
                    variant="warning"
                    loading={busyId === pendingDeactivate.userId}
                    onCancel={() => setPendingDeactivate(null)}
                    onConfirm={confirmDeactivate}
                />
            )}
        </div>
    );
}
