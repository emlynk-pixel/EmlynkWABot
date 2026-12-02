import { useState, useEffect } from "react";
import { isAdmin as hasAdminRole, useAuth } from "../auth/AuthProvider";
import { assignableRoleOptions, canManageUser, canRenameUser, isOwner, resolveRoleLabel } from "../auth/roles";
import { OwnerBadge } from "../components/OwnerBadge";
import { Icon } from "../components/Icon";
import { listUsers, updateUserName, updateUserRole, type RoleOption, type UserSummary } from "../api/admin";
import { updateOwnName } from "../api/auth";
import { EditNameDialog } from "../components/EditNameDialog";
import { ApiError } from "../api/client";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { inputClass } from "../components/ui";
import { EmptyState, ErrorState, LoadingState } from "../components/States";

const dateFormat = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Colombo",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
});

// embedded: shown as a Settings tab (Settings owns the page title).
export function AdminRolesPage({ embedded = false }: { embedded?: boolean } = {}) {
    const { user, token, refreshUser } = useAuth();
    const isAdmin = hasAdminRole(user);

    const [admins, setAdmins] = useState<UserSummary[]>([]);
    const [roles, setRoles] = useState<RoleOption[] | undefined>(undefined);
    const [loading, setLoading] = useState(false);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [updatingId, setUpdatingId] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [actionSuccess, setActionSuccess] = useState<string | null>(null);
    const [pendingRoleChange, setPendingRoleChange] = useState<{ user: UserSummary; newRole: string } | null>(null);
    // The account whose name is being changed (only the name; see canRenameUser).
    const [renaming, setRenaming] = useState<UserSummary | null>(null);
    // The roles this user may give (built-in hierarchy plus custom roles; the server enforces it).
    const assignable = assignableRoleOptions(user, roles);
    const labelOf = (key: string) => resolveRoleLabel(key, roles);

    // Your own name goes through your profile (and refreshes the signed-in user); another user's through user management.
    async function saveName(account: UserSummary, name: string) {
        if (account.userId === user?.userId) {
            await updateOwnName(token as string, name);
            await refreshUser();
        } else {
            await updateUserName(token as string, account.userId, name);
        }
        setActionError(null);
        setActionSuccess("Name updated.");
        loadAdmins();
    }

    async function loadAdmins() {
        if (!isAdmin) return;
        setFetchError(null);
        try {
            const data = await listUsers(token as string);
            setAdmins(data.users);
            setRoles(data.roles);
        } catch (err) {
            setFetchError(err instanceof ApiError ? err.message : "Failed to load users.");
        } finally {
            setLoading(false);
        }
    }

    useEffect(() => {
        if (isAdmin) {
            setLoading(true);
            loadAdmins();
        }
    }, [isAdmin]);

    async function confirmRoleChange() {
        if (!pendingRoleChange) return;
        const { user: targetUser, newRole } = pendingRoleChange;

        setUpdatingId(targetUser.userId);
        setActionError(null);
        setActionSuccess(null);
        try {
            await updateUserRole(token as string, targetUser.userId, newRole);
            setActionSuccess("Role updated successfully.");
            setPendingRoleChange(null);
            loadAdmins();
        } catch (err) {
            setActionError(err instanceof ApiError ? err.message : "Failed to update role.");
        } finally {
            setUpdatingId(null);
        }
    }

    if (!isAdmin) {
        return (
            <div className="mx-auto max-w-4xl p-6">
                <div className="rounded-lg border border-critical-border bg-critical-bg p-6 text-center text-critical">
                    <Icon name="lock" className="mx-auto size-8 text-critical mb-2" />
                    <h2 className="text-headline-sm font-semibold">Access Restricted</h2>
                    <p className="mt-1 text-body-sm text-ink-muted">
                        Only users with the <strong>Owner</strong> or <strong>Admin</strong> role can change user roles.
                    </p>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <header className="flex flex-wrap items-end justify-between gap-4">
                <div>
                    {embedded
                        ? <h2 className="text-headline-md text-ink">Change Roles</h2>
                        : <h1 id="page-title" className="text-headline-lg text-ink">Change Roles</h1>}
                    <p className="mt-1 text-body-md text-ink-subtle">
                        Manage the names and roles of console users. A change applies to their very next request.
                        {!isOwner(user) && " Admin roles can be changed by an Owner only; the Owner's name by the Owner only."}
                    </p>
                </div>
            </header>

            {actionError && (
                <div className="rounded-lg border border-critical-border bg-critical-bg px-4 py-3 text-body-sm text-critical" role="alert">
                    <Icon name="error" className="mr-2 inline-block size-4 align-text-bottom" />
                    {actionError}
                </div>
            )}
            
            {actionSuccess && (
                <div className="rounded-lg border border-verified-border bg-verified-bg px-4 py-3 text-body-sm text-verified" role="alert">
                    <Icon name="check_circle" className="mr-2 inline-block size-4 align-text-bottom" />
                    {actionSuccess}
                </div>
            )}

            <section aria-labelledby="admins-title">
                <h2 id="admins-title" className="sr-only">Registered Admins</h2>

                <div className="overflow-hidden rounded-xl border border-border bg-surface">
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-body-sm text-ink">
                            <thead className="bg-surface-raised text-label-sm text-ink-subtle">
                                <tr>
                                    <th scope="col" className="px-4 py-3 font-semibold">Name & Email</th>
                                    <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                                    <th scope="col" className="px-4 py-3 font-semibold">Joined On</th>
                                    <th scope="col" className="px-4 py-3 font-semibold">Role</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-border">
                                {fetchError && (
                                    <tr>
                                        <td colSpan={4}>
                                            <ErrorState message={fetchError} onRetry={() => { setLoading(true); void loadAdmins(); }} />
                                        </td>
                                    </tr>
                                )}
                                {loading && (
                                    <tr>
                                        <td colSpan={4}>
                                            <LoadingState label="Loading accounts…" />
                                        </td>
                                    </tr>
                                )}
                                {!loading && !fetchError && admins.length === 0 && (
                                    <tr>
                                        <td colSpan={4} className="p-4">
                                            <EmptyState title="No accounts found" />
                                        </td>
                                    </tr>
                                )}
                                {!loading && !fetchError && admins.map((account) => {
                                    const manageable = canManageUser(user, account, roles);
                                    // An account this user can't change shows its own role only. One holding a role
                                    // that is not given any more (a retired Manager, changeable by the Owner) shows it
                                    // as the current value, never as a choice.
                                    const options = manageable ? assignable : [];
                                    const showCurrent = !options.some((opt) => opt.key === account.role);
                                    return (
                                    <tr key={account.userId} className="hover:bg-surface-hover">
                                        <td className="px-4 py-3 align-top">
                                            <div className="flex items-center gap-1 font-medium">
                                                <span>{account.name}{account.role === "OWNER" && <OwnerBadge />}</span>
                                                {canRenameUser(user, account) && (
                                                    <button type="button" aria-label={`Edit name of ${account.name}`} title="Edit name" onClick={() => setRenaming(account)} className="inline-flex size-6 items-center justify-center rounded-md text-ink-muted hover:bg-canvas hover:text-ink">
                                                        <Icon name="edit" className="size-4" />
                                                    </button>
                                                )}
                                            </div>
                                            <div className="text-ink-subtle">{account.email}</div>
                                        </td>
                                        <td className="px-4 py-3 align-top">
                                            <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-label-sm ${account.status === "ACTIVE" ? "bg-verified-bg text-verified" : "bg-border text-ink-muted"}`}>
                                                {account.status}
                                            </span>
                                        </td>
                                        <td className="px-4 py-3 align-top whitespace-nowrap text-ink-subtle">
                                            {dateFormat.format(new Date(account.createdDate))}
                                        </td>
                                        <td className="px-4 py-3 align-top">
                                            <select
                                                aria-label={`Change role for ${account.name}`}
                                                className={inputClass(false, { extra: "w-auto" })}
                                                value={account.role}
                                                disabled={updatingId === account.userId || !manageable}
                                                onChange={(e) => {
                                                    const nextRole = e.target.value;
                                                    if (nextRole !== account.role) {
                                                        setPendingRoleChange({ user: account, newRole: nextRole });
                                                    }
                                                }}
                                            >
                                                {showCurrent && <option value={account.role} disabled={manageable}>{labelOf(account.role)}</option>}
                                                {options.map((opt) => <option key={opt.key} value={opt.key}>{opt.label}</option>)}
                                            </select>
                                        </td>
                                    </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                </div>
            </section>

            {renaming && (
                <EditNameDialog
                    title={renaming.userId === user?.userId ? "Edit your name" : `Edit name of ${renaming.name}`}
                    currentName={renaming.name}
                    onSave={(name) => saveName(renaming, name)}
                    onClose={() => setRenaming(null)}
                />
            )}

            {pendingRoleChange && (
                <ConfirmDialog
                    open={Boolean(pendingRoleChange)}
                    title="Confirm Role Change"
                    message={
                        <span>
                            Are you sure you want to change <strong>{pendingRoleChange.user.name}</strong>’s role from{" "}
                            <strong>{labelOf(pendingRoleChange.user.role)}</strong> to{" "}
                            <strong>{labelOf(pendingRoleChange.newRole)}</strong>?
                        </span>
                    }
                    confirmLabel="Confirm Change"
                    cancelLabel="Cancel"
                    variant="normal"
                    loading={updatingId === pendingRoleChange.user.userId}
                    onCancel={() => setPendingRoleChange(null)}
                    onConfirm={confirmRoleChange}
                />
            )}
        </div>
    );
}
