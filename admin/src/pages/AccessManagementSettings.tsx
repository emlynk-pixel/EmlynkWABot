import { useMemo, useState, type ReactNode } from "react";
import {
    createRole, deleteRole, getAccessOverview, getNotificationSettings, getUserAccess, resetUserOverrides, updateNotificationRecipients, updateRole,
    updateRolePermissions, updateUserOverrides, type AccessCatalogEntry, type AccessOverview, type AccessRole, type NotificationSettings,
    type NotificationType, type OverrideEffect, type UpdateRolePayload, type UserAccess,
} from "../api/accessManagement";
import { listUsers, type UserSummary } from "../api/admin";
import { ApiError } from "../api/client";
import { useAdminResource } from "../api/useAdminResource";
import { useAuth } from "../auth/AuthProvider";
import { ALL_ROLES, ROLES, canManageUser, resolveRoleLabel, roleLabel } from "../auth/roles";
import { ActionDialog, DialogError, dangerButton, dangerSolidButton, primaryButton, secondaryButton } from "../components/Dialog";
import { FormField, fieldA11y } from "../components/Form";
import { humanize } from "../components/format";
import { Icon } from "../components/Icon";
import { Card, EmptyState, ErrorState, LoadingState, SectionHeading } from "../components/States";
import { ToneBadge, type Tone } from "../components/StatusBadge";
import { inputClass, tableCell, tableCellWrap, tableHead, textareaClass } from "../components/ui";

// Settings > Access & Notifications (/settings/access, OWNER and ADMIN with access.manage). Phase 7 builds the
// Roles and User Access views; Phase 10 adds Notifications; Phase 8 Step 5 adds custom role lifecycle and lifts
// the Constraint A "no effect" grant block now that permissions decide access.
//
// Every permission/notification edit is staged locally. "Review changes" lists the staged changes with an
// optional reason; one save carries the settings version the screen was loaded with (expectedVersion).
// Custom role create/edit/delete use dedicated dialogs that also carry expectedVersion.
//
// What the screen disables mirrors the server (src/access/accessManagement.js, src/access/accessRoles.js):
//  - writes off (GET writes.enabled=false): everything read-only, with the reason;
//  - the OWNER role and OWNER users: read-only for everyone; nobody edits their own user or their own role;
//    an ADMIN edits neither the ADMIN role nor an ADMIN user (OWNER only);
//  - system roles can't be renamed, deleted, or have their attributes edited;
//  - access.manage and users.manage (grantable=false): locked;
//  - the grant ceiling: a key the actor neither holds nor covers (4.5) can't be changed.

export const MAX_REASON_LENGTH = 500;
export const MAX_ROLE_LABEL_LENGTH = 60;
const ROLE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,39}$/;
const RESERVED_ROLE_KEYS = new Set<string>([...ALL_ROLES, "MANAGER"]);

type Actor = { userId: string; role: string; permissions?: readonly string[] } | null;

const WRITES_TEXT: Record<string, string> = {
    ACCESS_WRITES_DISABLED: "Changing access is turned off on this server.",
    ACCESS_WRITES_NOT_ENFORCED: "Changing access needs permission enforcement on every route group.",
};
const writesText = (reason: string | null | undefined) => WRITES_TEXT[reason ?? ""] ?? WRITES_TEXT.ACCESS_WRITES_DISABLED;

// The message a failed save shows, by the server's code. `conflict`: the settings changed meanwhile (reload).
export function accessErrorMessage(error: unknown): { message: string; conflict: boolean } {
    if (!(error instanceof ApiError)) return { message: "The changes could not be saved. Please try again.", conflict: false };
    switch (error.code) {
        case "VERSION_CONFLICT":
            return { message: "The access settings were changed by someone else meanwhile. Reload to see the latest settings; your unsaved changes will be discarded.", conflict: true };
        case "GRANT_CEILING":
            return { message: "You can only change permissions you hold yourself. Remove the refused change and try again.", conflict: false };
        case "GRANT_NOT_EFFECTIVE":
            return { message: "This grant cannot be saved on this server right now.", conflict: false };
        case "ROLE_EXISTS":
            return { message: "A role with this key already exists.", conflict: false };
        case "ROLE_KEY_IN_USE":
            return { message: "Users already hold this role key. Choose another key.", conflict: false };
        case "ROLE_LABEL_EXISTS":
            return { message: "Another role already has this name.", conflict: false };
        case "ROLE_KEY_RESERVED":
            return { message: "This role key is reserved for a built-in role.", conflict: false };
        case "ROLE_IS_SYSTEM":
            return { message: "Built-in roles can't be renamed, deleted or have their attributes changed.", conflict: false };
        case "ROLE_PROTECTED":
            return { message: "This role is protected and can't be deleted.", conflict: false };
        case "ROLE_NOT_FOUND":
            return { message: "This role no longer exists. Reload and try again.", conflict: true };
        case "REASSIGNMENT_REQUIRED":
            return { message: "This role has users: choose another role to move them to.", conflict: false };
        case "ROLE_NOT_ASSIGNABLE":
            return { message: "You can't move users to this role.", conflict: false };
        case "OWNER_REQUIRED":
            return { message: "Only an Owner can change an Admin's access or the Admin role.", conflict: false };
        case "OWNER_LOCKED":
            return { message: "The Owner's access can't be changed.", conflict: false };
        case "SELF_CHANGE":
            return { message: "You cannot change your own access.", conflict: false };
        case "NO_ACTIVE_OWNER":
            return { message: "There is no active Owner, so access can't be changed.", conflict: false };
        case "MANDATORY_RECIPIENT":
            return { message: "This notification is mandatory: its standard recipients can't be removed.", conflict: false };
        case "NOTIFICATION_TYPE_FIXED":
            return { message: "The recipients of this notification are fixed and can't be changed.", conflict: false };
        case "NOTIFICATION_TYPE_NOT_FOUND":
            return { message: "This notification type no longer exists. Reload and try again.", conflict: false };
        case "UNKNOWN_ROLE":
            return { message: "One of the roles no longer exists. Reload and try again.", conflict: false };
        case "DUPLICATE_ROLE":
            return { message: "A role was listed twice. Reload and try again.", conflict: false };
        case "ACCESS_WRITES_DISABLED":
        case "ACCESS_WRITES_NOT_ENFORCED":
            return { message: writesText(error.code), conflict: false };
        default:
            // ACCESS_UNAVAILABLE already carries the calm text (api/client.ts errorMessageFor).
            return { message: error.message, conflict: false };
    }
}

// ---------------------------------------------------------------- rules (mirrors of the server)

// The keys the actor holds: null when every key counts as held (OWNER) or the server sent no permissions
// (the server's ceiling then decides alone).
function heldKeys(actor: Actor): Set<string> | null {
    if (!actor || actor.role === ROLES.OWNER || actor.permissions === undefined) return null;
    return new Set(actor.permissions);
}

// Whether `held` holds `key` or a key that covers it (transitive, one-directional; 4.5).
export function canCover(held: Set<string> | null, coverage: Record<string, readonly string[]>, key: string): boolean {
    if (held === null) return true;
    const seen = new Set<string>();
    const queue = [...held];
    while (queue.length) {
        const current = queue.shift() as string;
        if (current === key) return true;
        if (seen.has(current)) continue;
        seen.add(current);
        for (const narrower of coverage[current] ?? []) queue.push(narrower);
    }
    return false;
}

// Why the actor can't edit this role (null: editable).
export function roleEditBlock(actor: Actor, roleKey: string): string | null {
    if (roleKey === ROLES.OWNER) return "The Owner role holds every permission and can't be changed.";
    if (!actor) return "Sign in again to change access.";
    if (actor.role === roleKey) return "This is your own role. Nobody changes their own access.";
    if (roleKey === ROLES.ADMIN && actor.role !== ROLES.OWNER) return "Only an Owner can change the Admin role.";
    return null;
}

// Why the actor can't edit this user's overrides (null: editable). roles.ts canManageUser is the same hierarchy
// the server applies (requireRole.js canManageAccount): never yourself, never the Owner, an ADMIN only below ADMIN.
export function userEditBlock(actor: Actor, target: { userId: string; role: string }, knownRoles: readonly string[]): string | null {
    if (!actor) return "Sign in again to change access.";
    if (target.userId === actor.userId) return "This is your own account. Nobody changes their own access.";
    if (target.role === ROLES.OWNER) return "The Owner's access can't be changed.";
    if (!canManageUser(actor, target)) return "Only an Owner can change an Admin's access.";
    if (!knownRoles.includes(target.role)) return "This user's role can't be given overrides.";
    return null;
}

// ---------------------------------------------------------------- shared pieces

const sortRoles = (roles: AccessRole[]) => [...roles].sort((a, b) => {
    const ia = (ALL_ROLES as readonly string[]).indexOf(a.key);
    const ib = (ALL_ROLES as readonly string[]).indexOf(b.key);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.key.localeCompare(b.key);
});

const roleName = (role: AccessRole | undefined, key: string) => role?.label || roleLabel(key);

type Filter = "all" | "on" | "off" | "changed";

function groupByModule(entries: AccessCatalogEntry[]) {
    const groups = new Map<string, AccessCatalogEntry[]>();
    for (const entry of entries) groups.set(entry.module, [...(groups.get(entry.module) ?? []), entry]);
    return [...groups.entries()];
}

function matchesSearch(entry: AccessCatalogEntry, search: string) {
    const q = search.trim().toLowerCase();
    return !q || entry.label.toLowerCase().includes(q) || entry.key.toLowerCase().includes(q) || entry.module.toLowerCase().includes(q);
}

function PermissionFilters({ search, onSearch, filter, onFilter, filterLabels }: {
    search: string; onSearch: (value: string) => void; filter: Filter; onFilter: (value: Filter) => void; filterLabels: Record<Filter, string>;
}) {
    return (
        <div className="flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 sm:max-w-sm">
                <span className="text-label-md text-ink-muted">Search permissions</span>
                <span className="relative mt-1 block">
                    <Icon name="search" className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-muted" />
                    <input type="search" value={search} onChange={(event) => onSearch(event.target.value)} placeholder="Name, key or module" className={inputClass(false, { padding: "pl-8 pr-3" })} />
                </span>
            </label>
            <label>
                <span className="text-label-md text-ink-muted">Show</span>
                <select aria-label="Show" value={filter} onChange={(event) => onFilter(event.target.value as Filter)} className={inputClass(false, { extra: "mt-1 w-auto" })}>
                    {(Object.keys(filterLabels) as Filter[]).map((value) => <option key={value} value={value}>{filterLabels[value]}</option>)}
                </select>
            </label>
        </div>
    );
}

function Notice({ tone, children }: { tone: "info" | "ok" | "error"; children: ReactNode }) {
    const style = tone === "error" ? "border-critical-border bg-critical-bg text-critical" : tone === "ok" ? "border-verified-border bg-verified-bg text-verified" : "border-review-border bg-review-bg text-review";
    return <div role={tone === "error" ? "alert" : "status"} className={`rounded-lg border px-4 py-3 text-body-sm ${style}`}>{children}</div>;
}

function LockNote({ children }: { children: ReactNode }) {
    return <span className="inline-flex items-center gap-1 text-label-sm text-ink-muted"><Icon name="lock" className="size-3.5" />{children}</span>;
}

// The bar under the matrix while changes are staged.
function StagedBar({ count, onDiscard, onReview }: { count: number; onDiscard: () => void; onReview: () => void }) {
    if (count === 0) return null;
    return (
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-strong bg-surface px-4 py-3 shadow-popover">
            <p className="text-body-sm text-ink">{count === 1 ? "1 unsaved change" : `${count} unsaved changes`}</p>
            <div className="flex gap-2">
                <button type="button" className={secondaryButton} onClick={onDiscard}>Discard</button>
                <button type="button" className={primaryButton} onClick={onReview}>Review changes</button>
            </div>
        </div>
    );
}

export type ReviewRow = { key: string; label: string; before: string; after: string };

// The review-before-save dialog: exactly the staged changes, an optional reason, one save.
function ReviewDialog({ title, target, rows, warning, onSave, onClose, onReload }: {
    title: string; target: string; rows: ReviewRow[]; warning?: string; onSave: (reason: string | null) => Promise<void>; onClose: () => void; onReload: () => void;
}) {
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);
    const tooLong = reason.length > MAX_REASON_LENGTH;

    async function save() {
        if (busy || tooLong) return;
        setBusy(true);
        setError(null);
        try {
            await onSave(reason.trim() ? reason.trim() : null);
        } catch (caught) {
            setError(accessErrorMessage(caught));
            setBusy(false);
        }
    }

    return (
        <ActionDialog title={title} busy={busy} onClose={onClose} size="lg">
            <p className="text-body-sm text-ink-soft">{target}</p>
            <ul aria-label="Changes to save" className="mt-3 divide-y divide-border rounded-lg border border-border">
                {rows.map((row) => (
                    <li key={row.key} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2 text-body-sm">
                        <span className="min-w-0">
                            <span className="text-ink">{row.label}</span>{" "}
                            <span className="text-label-sm text-ink-muted">{row.key}</span>
                        </span>
                        <span className="whitespace-nowrap text-ink-soft">{row.before} {"→"} <strong className="text-ink">{row.after}</strong></span>
                    </li>
                ))}
            </ul>
            {warning && <div className="mt-3"><Notice tone="info"><strong>Warning.</strong> {warning}</Notice></div>}
            <label className="mt-4 block">
                <span className="text-label-md text-ink">Reason (optional)</span>
                <textarea value={reason} onChange={(event) => setReason(event.target.value)} rows={3} aria-invalid={tooLong} className={textareaClass(tooLong)} />
                <span className={`mt-1 block text-label-sm ${tooLong ? "text-critical" : "text-ink-muted"}`}>{reason.length} / {MAX_REASON_LENGTH}</span>
            </label>
            <DialogError message={error?.message ?? null} />
            <div className="mt-5 flex flex-wrap justify-end gap-2">
                {error?.conflict ? (
                    <button type="button" className={primaryButton} onClick={onReload}>Reload</button>
                ) : (
                    <>
                        <button type="button" className={secondaryButton} disabled={busy} onClick={onClose}>Cancel</button>
                        <button type="button" className={primaryButton} disabled={busy || tooLong} onClick={save}>{busy ? "Saving…" : "Save changes"}</button>
                    </>
                )}
            </div>
        </ActionDialog>
    );
}

// ---------------------------------------------------------------- the tab

type View = "roles" | "users" | "notifications";

export function AccessManagementSettings() {
    const overview = useAdminResource<AccessOverview>("access-overview", (token, signal) => getAccessOverview(token, signal));
    const [view, setView] = useState<View>("roles");
    const data = overview.data;
    const tab = (active: boolean) => `h-8 rounded-lg px-3 text-label-md ${active ? "bg-surface text-ink shadow-surface" : "text-ink-muted hover:text-ink"}`;

    return (
        <Card className="p-5">
            <SectionHeading
                title="Access & Notifications"
                description="Who may do what: each role's permissions and each user's own grants and revocations. Every change is reviewed before it is saved, and the server checks it again."
            />
            <div role="tablist" aria-label="Access view" className="mt-4 inline-flex rounded-lg border border-border bg-canvas p-0.5">
                <button type="button" role="tab" aria-selected={view === "roles"} className={tab(view === "roles")} onClick={() => setView("roles")}>Roles</button>
                <button type="button" role="tab" aria-selected={view === "users"} className={tab(view === "users")} onClick={() => setView("users")}>User Access</button>
                <button type="button" role="tab" aria-selected={view === "notifications"} className={tab(view === "notifications")} onClick={() => setView("notifications")}>Notifications</button>
            </div>

            <div className="mt-4 space-y-4">
                {view === "notifications" ? <NotificationsView /> : (
                    <>
                        {overview.status === "loading" && !data && <LoadingState label="Loading access settings…" />}
                        {overview.status === "error" && !data && <ErrorState message={overview.error.message} onRetry={overview.reload} />}
                        {data && (
                            <>
                                {!data.writes.enabled && (
                                    <Notice tone="info">
                                        <strong>Read-only.</strong> {writesText(data.writes.reason)} You can look at roles and users, but nothing can be changed here.
                                    </Notice>
                                )}
                                {view === "roles"
                                    ? <RolesView overview={data} onSaved={overview.reload} />
                                    : <UsersView overview={data} onSaved={overview.reload} />}
                            </>
                        )}
                    </>
                )}
            </div>
        </Card>
    );
}

// ---------------------------------------------------------------- Roles

const granted = (on: boolean) => (on ? "Granted" : "Not granted");

function RolesView({ overview, onSaved }: { overview: AccessOverview; onSaved: () => void }) {
    const { user, token } = useAuth();
    const roles = useMemo(() => sortRoles(overview.roles), [overview.roles]);
    const [roleKey, setRoleKey] = useState<string>(() => roles[0]?.key ?? "");
    const [staged, setStaged] = useState<Record<string, boolean>>({});
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState<Filter>("all");
    const [reviewing, setReviewing] = useState(false);
    const [modal, setModal] = useState<"create" | "edit" | "delete" | null>(null);
    const [saved, setSaved] = useState<string | null>(null);

    const role = roles.find((r) => r.key === roleKey) ?? roles[0];
    if (!role) return <EmptyState title="No roles found" />;

    const held = heldKeys(user);
    const baseline = new Set(role.baseline ?? []);
    const pairs = new Map(role.pairs.map((pair) => [pair.key, pair.granted]));
    const isOwnerRole = role.key === ROLES.OWNER;
    const block = overview.writes.enabled ? roleEditBlock(user, role.key) : null;
    const editable = overview.writes.enabled && block === null;
    const isCustomRole = !role.isSystem && !role.isProtected;
    const current = (key: string) => (isOwnerRole ? true : pairs.get(key) ?? baseline.has(key));
    const value = (key: string) => (key in staged ? staged[key] : current(key));
    // Why this key's switch is locked for an editable role (null: it can be switched).
    const lockOf = (entry: AccessCatalogEntry): string | null => {
        if (!entry.grantable) return "Fixed: can't be granted or removed";
        if (!canCover(held, overview.coverage, entry.key)) return "You don't hold this permission";
        return null;
    };

    function toggle(entry: AccessCatalogEntry, next: boolean) {
        if (!editable || lockOf(entry) !== null) return;
        setSaved(null);
        setStaged((previous) => {
            const copy = { ...previous };
            if (next === current(entry.key)) delete copy[entry.key];
            else copy[entry.key] = next;
            return copy;
        });
    }

    const stagedKeys = overview.catalog.filter((entry) => entry.key in staged);
    const rows: ReviewRow[] = stagedKeys.map((entry) => ({ key: entry.key, label: entry.label, before: granted(current(entry.key)), after: granted(staged[entry.key]) }));
    const visible = overview.catalog.filter((entry) => matchesSearch(entry, search) && (
        filter === "all" || (filter === "on" && value(entry.key)) || (filter === "off" && !value(entry.key)) || (filter === "changed" && entry.key in staged)));

    async function save(reason: string | null) {
        const changes = stagedKeys.map((entry) => ({ key: entry.key, granted: staged[entry.key] }));
        const result = await updateRolePermissions(token as string, role.key, overview.settingsVersion, changes, reason);
        setStaged({});
        setReviewing(false);
        setSaved(result.changed ? `${roleName(role, role.key)}: changes saved.` : "Nothing changed.");
        onSaved();
    }

    function reload() {
        setStaged({});
        setReviewing(false);
        setModal(null);
        onSaved();
    }

    const dirty = stagedKeys.length > 0;
    const userCountLabel = typeof role.userCount === "number" ? (role.userCount === 1 ? "1 user" : `${role.userCount} users`) : null;
    return (
        <section aria-label="Roles" className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="flex flex-wrap items-end gap-3">
                    <label>
                        <span className="text-label-md text-ink-muted">Role</span>
                        <select aria-label="Role" value={role.key} disabled={dirty} onChange={(event) => { setRoleKey(event.target.value); setSaved(null); }} className={inputClass(false, { extra: "mt-1 w-auto" })}>
                            {roles.map((r) => <option key={r.key} value={r.key}>{roleName(r, r.key)}</option>)}
                        </select>
                    </label>
                    {dirty && <p className="pb-1.5 text-label-sm text-ink-muted">Save or discard your changes to pick another role.</p>}
                </div>
                {overview.writes.enabled && (
                    <div className="flex flex-wrap items-center gap-2">
                        {isCustomRole && editable && (
                            <>
                                <button type="button" className={secondaryButton} disabled={dirty} onClick={() => { setSaved(null); setModal("edit"); }}>Edit role</button>
                                <button type="button" className={dangerButton} disabled={dirty} onClick={() => { setSaved(null); setModal("delete"); }}>Delete role</button>
                            </>
                        )}
                        <button type="button" className={primaryButton} disabled={dirty} onClick={() => { setSaved(null); setModal("create"); }}>Create role</button>
                    </div>
                )}
            </div>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-canvas px-3 py-2 text-label-sm text-ink-soft">
                <ToneBadge tone={role.isSystem ? "pending" : "review"}>{role.isSystem ? "System role" : "Custom role"}</ToneBadge>
                <span>{role.candidateScope === "all" ? "Scope: All candidates" : "Scope: Allocated only"}</span>
                <span aria-hidden="true">·</span>
                <span>{role.allocationTarget ? "Allocation target" : "Not an allocation target"}</span>
                <span aria-hidden="true">·</span>
                <span>{role.unallocatesOnRoleChange ? "Unallocates on role change" : "Keeps allocations on role change"}</span>
                {userCountLabel && (
                    <>
                        <span aria-hidden="true">·</span>
                        <span>{userCountLabel}</span>
                    </>
                )}
            </div>
            {saved && <Notice tone="ok">{saved}</Notice>}
            {overview.writes.enabled && block && <Notice tone="info"><Icon name="lock" className="mr-1.5 inline-block size-4 align-text-bottom" />{block}</Notice>}
            <PermissionFilters search={search} onSearch={setSearch} filter={filter} onFilter={setFilter} filterLabels={{ all: "All permissions", on: "Granted", off: "Not granted", changed: "Changed" }} />

            {visible.length === 0 ? <EmptyState title="No permissions match" /> : groupByModule(visible).map(([module, entries]) => (
                <section key={module} aria-label={humanize(module)} className="overflow-x-auto rounded-lg border border-border">
                    <table className="w-full">
                        <caption className="bg-canvas px-4 py-2 text-left text-label-md text-ink">{humanize(module)}</caption>
                        <thead><tr><th scope="col" className={tableHead}>Permission</th><th scope="col" className={tableHead}>Granted</th><th scope="col" className={tableHead}>Note</th></tr></thead>
                        <tbody>
                            {entries.map((entry) => {
                                const lock = editable ? lockOf(entry) : null;
                                const changed = entry.key in staged;
                                return (
                                    <tr key={entry.key} className={changed ? "bg-review-bg" : undefined}>
                                        <td className={tableCellWrap}>
                                            <span className="text-ink">{entry.label}</span>
                                            <span className="block text-label-sm text-ink-muted">{entry.key}</span>
                                        </td>
                                        <td className={tableCell}>
                                            <input type="checkbox" aria-label={entry.label} checked={value(entry.key)} disabled={!editable || lock !== null} onChange={(event) => toggle(entry, event.target.checked)} className="size-4 accent-primary" />
                                        </td>
                                        <td className={tableCellWrap}>
                                            {!entry.grantable ? <LockNote>Fixed</LockNote> : lock ? <LockNote>{lock}</LockNote> : changed ? <span className="text-label-sm text-review">Unsaved</span> : null}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </section>
            ))}

            <StagedBar count={stagedKeys.length} onDiscard={() => setStaged({})} onReview={() => setReviewing(true)} />
            {reviewing && (
                <ReviewDialog
                    title="Review role changes"
                    target={`Role: ${roleName(role, role.key)}`}
                    rows={rows}
                    onSave={save}
                    onClose={() => setReviewing(false)}
                    onReload={reload}
                />
            )}
            {modal === "create" && (
                <CreateRoleDialog
                    overview={overview}
                    held={held}
                    onCreated={(createdKey, createdLabel) => {
                        setModal(null);
                        setStaged({});
                        setRoleKey(createdKey);
                        setSaved(`${createdLabel}: role created.`);
                        onSaved();
                    }}
                    onClose={() => setModal(null)}
                    onReload={reload}
                />
            )}
            {modal === "edit" && isCustomRole && (
                <EditRoleDialog
                    role={role}
                    settingsVersion={overview.settingsVersion}
                    onSaved={(updatedLabel) => {
                        setModal(null);
                        setSaved(`${updatedLabel}: role updated.`);
                        onSaved();
                    }}
                    onClose={() => setModal(null)}
                    onReload={reload}
                />
            )}
            {modal === "delete" && isCustomRole && (
                <DeleteRoleDialog
                    role={role}
                    roles={roles}
                    overview={overview}
                    held={held}
                    onDeleted={(nextKey, message) => {
                        setModal(null);
                        setStaged({});
                        setRoleKey(nextKey);
                        setSaved(message);
                        onSaved();
                    }}
                    onClose={() => setModal(null)}
                    onReload={reload}
                />
            )}
        </section>
    );
}

function CreateRoleDialog({ overview, held, onCreated, onClose, onReload }: {
    overview: AccessOverview;
    held: Set<string> | null;
    onCreated: (roleKey: string, label: string) => void;
    onClose: () => void;
    onReload: () => void;
}) {
    const { token } = useAuth();
    const [key, setKey] = useState("");
    const [label, setLabel] = useState("");
    const [candidateScope, setCandidateScope] = useState<"all" | "allocated">("allocated");
    const [allocationTarget, setAllocationTarget] = useState(false);
    const [unallocatesOnRoleChange, setUnallocatesOnRoleChange] = useState(true);
    const [unallocatesTouched, setUnallocatesTouched] = useState(false);
    const [selectedPermissions, setSelectedPermissions] = useState<string[]>([]);
    const [permSearch, setPermSearch] = useState("");
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);
    const [fieldErrors, setFieldErrors] = useState<{ key?: string | null; label?: string | null }>({});

    const grantableEntries = overview.catalog.filter((entry) => entry.grantable && canCover(held, overview.coverage, entry.key));
    const filteredEntries = grantableEntries.filter((entry) => matchesSearch(entry, permSearch));
    const tooLongReason = reason.length > MAX_REASON_LENGTH;

    function togglePermission(permKey: string, checked: boolean) {
        setSelectedPermissions((prev) => (checked ? (prev.includes(permKey) ? prev : [...prev, permKey]) : prev.filter((k) => k !== permKey)));
    }

    async function submit() {
        if (busy || tooLongReason) return;
        const normalizedKey = key.trim().toUpperCase().replace(/\s+/g, "_");
        const normalizedLabel = label.trim().replace(/\s+/g, " ");
        const errors: { key?: string; label?: string } = {};
        if (!ROLE_KEY_PATTERN.test(normalizedKey)) errors.key = "Use 2 to 40 uppercase letters, digits or underscores, starting with a letter.";
        else if (RESERVED_ROLE_KEYS.has(normalizedKey)) errors.key = "This role key is reserved for a built-in role.";
        if (!normalizedLabel || normalizedLabel.length > MAX_ROLE_LABEL_LENGTH) errors.label = `Enter a role name (1 to ${MAX_ROLE_LABEL_LENGTH} characters).`;
        setFieldErrors(errors);
        if (errors.key || errors.label) return;

        setBusy(true);
        setError(null);
        try {
            const result = await createRole(
                token as string,
                overview.settingsVersion,
                {
                    key: normalizedKey,
                    label: normalizedLabel,
                    candidateScope,
                    allocationTarget,
                    unallocatesOnRoleChange,
                    permissions: selectedPermissions,
                },
                reason.trim() ? reason.trim() : null,
            );
            onCreated(result.role?.key ?? normalizedKey, result.role?.label ?? normalizedLabel);
        } catch (caught) {
            setError(accessErrorMessage(caught));
            setBusy(false);
        }
    }

    return (
        <ActionDialog title="Create custom role" busy={busy} onClose={onClose} size="lg">
            <div className="space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <FormField id="create-role-key" label="Role key" required help="2-40 uppercase letters, numbers or underscores (e.g. SUPERVISOR). Cannot be changed later." error={fieldErrors.key}>
                        <input
                            {...fieldA11y("create-role-key", fieldErrors.key)}
                            type="text"
                            value={key}
                            onChange={(e) => {
                                setKey(e.target.value.toUpperCase());
                                if (fieldErrors.key) setFieldErrors((prev) => ({ ...prev, key: null }));
                            }}
                            placeholder="SUPERVISOR"
                            maxLength={40}
                            className={inputClass(Boolean(fieldErrors.key))}
                        />
                    </FormField>
                    <FormField id="create-role-label" label="Role name" required error={fieldErrors.label}>
                        <input
                            {...fieldA11y("create-role-label", fieldErrors.label)}
                            type="text"
                            value={label}
                            onChange={(e) => {
                                setLabel(e.target.value);
                                if (fieldErrors.label) setFieldErrors((prev) => ({ ...prev, label: null }));
                            }}
                            placeholder="Supervisor"
                            maxLength={MAX_ROLE_LABEL_LENGTH}
                            className={inputClass(Boolean(fieldErrors.label))}
                        />
                    </FormField>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <FormField id="create-role-scope" label="Candidate scope">
                        <select
                            id="create-role-scope"
                            value={candidateScope}
                            onChange={(e) => setCandidateScope(e.target.value as "all" | "allocated")}
                            className={inputClass()}
                        >
                            <option value="allocated">Allocated candidates only (narrowest)</option>
                            <option value="all">All candidates</option>
                        </select>
                    </FormField>
                    <div className="space-y-2 pt-1 sm:pt-6">
                        <label className="flex items-center gap-2 text-body-sm text-ink">
                            <input
                                type="checkbox"
                                checked={allocationTarget}
                                onChange={(e) => {
                                    const checked = e.target.checked;
                                    setAllocationTarget(checked);
                                    if (!unallocatesTouched) setUnallocatesOnRoleChange(!checked);
                                }}
                                className="size-4 accent-primary"
                            />
                            <span>Can be allocated candidates</span>
                        </label>
                        <label className="flex items-center gap-2 text-body-sm text-ink">
                            <input
                                type="checkbox"
                                checked={unallocatesOnRoleChange}
                                onChange={(e) => {
                                    setUnallocatesTouched(true);
                                    setUnallocatesOnRoleChange(e.target.checked);
                                }}
                                className="size-4 accent-primary"
                            />
                            <span>Unallocate candidates on role change</span>
                        </label>
                    </div>
                </div>

                <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-label-md text-ink">Initial permissions ({selectedPermissions.length} selected)</span>
                        <input
                            type="search"
                            aria-label="Filter initial permissions"
                            value={permSearch}
                            onChange={(e) => setPermSearch(e.target.value)}
                            placeholder="Search permissions"
                            className={inputClass(false, { extra: "w-full sm:w-56" })}
                        />
                    </div>
                    <div className="max-h-48 overflow-y-auto rounded-lg border border-border bg-canvas p-2">
                        {filteredEntries.length === 0 ? (
                            <p className="p-2 text-body-sm text-ink-muted">No matching permissions available.</p>
                        ) : (
                            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                                {filteredEntries.map((entry) => (
                                    <label key={entry.key} className="flex items-start gap-2 rounded px-2 py-1 text-body-sm text-ink hover:bg-surface">
                                        <input
                                            type="checkbox"
                                            checked={selectedPermissions.includes(entry.key)}
                                            onChange={(e) => togglePermission(entry.key, e.target.checked)}
                                            className="mt-0.5 size-4 accent-primary"
                                        />
                                        <span className="min-w-0">
                                            <span className="block text-ink">{entry.label}</span>
                                            <span className="block text-label-sm text-ink-muted">{entry.key}</span>
                                        </span>
                                    </label>
                                ))}
                            </div>
                        )}
                    </div>
                </div>

                <label className="block">
                    <span className="text-label-md text-ink">Reason (optional)</span>
                    <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} aria-invalid={tooLongReason} className={textareaClass(tooLongReason)} />
                    <span className={`mt-1 block text-label-sm ${tooLongReason ? "text-critical" : "text-ink-muted"}`}>{reason.length} / {MAX_REASON_LENGTH}</span>
                </label>

                <DialogError message={error?.message ?? null} />
                <div className="flex flex-wrap justify-end gap-2">
                    {error?.conflict ? (
                        <button type="button" className={primaryButton} onClick={onReload}>Reload</button>
                    ) : (
                        <>
                            <button type="button" className={secondaryButton} disabled={busy} onClick={onClose}>Cancel</button>
                            <button type="button" className={primaryButton} disabled={busy || tooLongReason} onClick={submit}>{busy ? "Creating…" : "Create role"}</button>
                        </>
                    )}
                </div>
            </div>
        </ActionDialog>
    );
}

function EditRoleDialog({ role, settingsVersion, onSaved, onClose, onReload }: {
    role: AccessRole;
    settingsVersion: number;
    onSaved: (label: string) => void;
    onClose: () => void;
    onReload: () => void;
}) {
    const { token } = useAuth();
    const [label, setLabel] = useState(role.label);
    const [candidateScope, setCandidateScope] = useState<"all" | "allocated">(role.candidateScope === "all" ? "all" : "allocated");
    const [allocationTarget, setAllocationTarget] = useState(role.allocationTarget);
    const [unallocatesOnRoleChange, setUnallocatesOnRoleChange] = useState(role.unallocatesOnRoleChange);
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);
    const [labelError, setLabelError] = useState<string | null>(null);

    const normalizedLabel = label.trim().replace(/\s+/g, " ");
    const payload: UpdateRolePayload = {};
    if (normalizedLabel !== role.label) payload.label = normalizedLabel;
    if (candidateScope !== role.candidateScope) payload.candidateScope = candidateScope;
    if (allocationTarget !== role.allocationTarget) payload.allocationTarget = allocationTarget;
    if (unallocatesOnRoleChange !== role.unallocatesOnRoleChange) payload.unallocatesOnRoleChange = unallocatesOnRoleChange;
    const hasChanges = Object.keys(payload).length > 0;
    const tooLongReason = reason.length > MAX_REASON_LENGTH;

    async function submit() {
        if (busy || tooLongReason || !hasChanges) return;
        if (!normalizedLabel || normalizedLabel.length > MAX_ROLE_LABEL_LENGTH) {
            setLabelError(`Enter a role name (1 to ${MAX_ROLE_LABEL_LENGTH} characters).`);
            return;
        }
        setLabelError(null);
        setBusy(true);
        setError(null);
        try {
            await updateRole(token as string, role.key, settingsVersion, payload, reason.trim() ? reason.trim() : null);
            onSaved(normalizedLabel);
        } catch (caught) {
            setError(accessErrorMessage(caught));
            setBusy(false);
        }
    }

    return (
        <ActionDialog title={`Edit role: ${role.label}`} busy={busy} onClose={onClose} size="md">
            <div className="space-y-4">
                <p className="text-body-sm text-ink-muted">Key: <code className="rounded bg-canvas px-1.5 py-0.5 text-ink">{role.key}</code></p>
                <FormField id="edit-role-label" label="Role name" required error={labelError}>
                    <input
                        {...fieldA11y("edit-role-label", labelError)}
                        type="text"
                        value={label}
                        onChange={(e) => {
                            setLabel(e.target.value);
                            if (labelError) setLabelError(null);
                        }}
                        maxLength={MAX_ROLE_LABEL_LENGTH}
                        className={inputClass(Boolean(labelError))}
                    />
                </FormField>
                <FormField id="edit-role-scope" label="Candidate scope">
                    <select
                        id="edit-role-scope"
                        value={candidateScope}
                        onChange={(e) => setCandidateScope(e.target.value as "all" | "allocated")}
                        className={inputClass()}
                    >
                        <option value="allocated">Allocated candidates only</option>
                        <option value="all">All candidates</option>
                    </select>
                </FormField>
                <div className="space-y-2">
                    <label className="flex items-center gap-2 text-body-sm text-ink">
                        <input type="checkbox" checked={allocationTarget} onChange={(e) => setAllocationTarget(e.target.checked)} className="size-4 accent-primary" />
                        <span>Can be allocated candidates</span>
                    </label>
                    <label className="flex items-center gap-2 text-body-sm text-ink">
                        <input type="checkbox" checked={unallocatesOnRoleChange} onChange={(e) => setUnallocatesOnRoleChange(e.target.checked)} className="size-4 accent-primary" />
                        <span>Unallocate candidates on role change</span>
                    </label>
                </div>
                <label className="block">
                    <span className="text-label-md text-ink">Reason (optional)</span>
                    <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} aria-invalid={tooLongReason} className={textareaClass(tooLongReason)} />
                    <span className={`mt-1 block text-label-sm ${tooLongReason ? "text-critical" : "text-ink-muted"}`}>{reason.length} / {MAX_REASON_LENGTH}</span>
                </label>
                <DialogError message={error?.message ?? null} />
                <div className="flex flex-wrap justify-end gap-2">
                    {error?.conflict ? (
                        <button type="button" className={primaryButton} onClick={onReload}>Reload</button>
                    ) : (
                        <>
                            <button type="button" className={secondaryButton} disabled={busy} onClick={onClose}>Cancel</button>
                            <button type="button" className={primaryButton} disabled={busy || !hasChanges || tooLongReason} onClick={submit}>{busy ? "Saving…" : "Save changes"}</button>
                        </>
                    )}
                </div>
            </div>
        </ActionDialog>
    );
}

function DeleteRoleDialog({ role, roles, overview, held, onDeleted, onClose, onReload }: {
    role: AccessRole;
    roles: AccessRole[];
    overview: AccessOverview;
    held: Set<string> | null;
    onDeleted: (nextRoleKey: string, message: string) => void;
    onClose: () => void;
    onReload: () => void;
}) {
    const { user, token } = useAuth();
    const [requiredUsers, setRequiredUsers] = useState<number>(role.userCount ?? 0);
    const [reassignTo, setReassignTo] = useState("");
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);

    const assignableTargets = roles.filter((candidate) => {
        if (candidate.key === role.key || candidate.key === ROLES.OWNER) return false;
        if (candidate.key === ROLES.ADMIN && user?.role !== ROLES.OWNER) return false;
        if (candidate.key === ROLES.ADMIN && user?.role === ROLES.OWNER) return true;
        return candidate.pairs.every((p) => !p.granted || canCover(held, overview.coverage, p.key));
    });
    const selectedTarget = assignableTargets.find((r) => r.key === reassignTo) ?? null;
    const needsReassign = requiredUsers > 0;
    const tooLongReason = reason.length > MAX_REASON_LENGTH;
    const cannotDelete = busy || tooLongReason || (needsReassign && !reassignTo);

    async function confirmDelete() {
        if (cannotDelete) return;
        setBusy(true);
        setError(null);
        try {
            const result = await deleteRole(token as string, role.key, overview.settingsVersion, needsReassign ? reassignTo : null, reason.trim() ? reason.trim() : null);
            const fallbackKey = reassignTo || roles.find((r) => r.key !== role.key)?.key || "";
            const msg = result.usersReassigned
                ? `${role.label}: role deleted and ${result.usersReassigned} user(s) moved to ${roleName(selectedTarget ?? undefined, reassignTo)}.`
                : `${role.label}: role deleted.`;
            onDeleted(fallbackKey, msg);
        } catch (caught) {
            if (caught instanceof ApiError && caught.code === "REASSIGNMENT_REQUIRED") {
                const count = typeof caught.details?.userCount === "number" ? caught.details.userCount : Math.max(requiredUsers, 1);
                setRequiredUsers(count);
            }
            setError(accessErrorMessage(caught));
            setBusy(false);
        }
    }

    return (
        <ActionDialog title={`Delete role: ${role.label}`} busy={busy} onClose={onClose} size="md">
            <div className="space-y-4">
                <p className="text-body-sm text-ink-soft">
                    Deleting <strong className="text-ink">{role.label}</strong> (<code className="rounded bg-canvas px-1 py-0.5 text-ink">{role.key}</code>) permanently removes its permission matrix and notification recipient rules.
                </p>
                {needsReassign ? (
                    <div className="space-y-3">
                        <Notice tone="info">
                            {requiredUsers === 1 ? "1 user currently holds this role." : `${requiredUsers} users currently hold this role.`} Choose the role to move them to before deleting.
                        </Notice>
                        <FormField id="delete-role-reassign" label="Reassign users to" required>
                            <select
                                id="delete-role-reassign"
                                value={reassignTo}
                                onChange={(e) => setReassignTo(e.target.value)}
                                className={inputClass()}
                            >
                                <option value="">Select a role…</option>
                                {assignableTargets.map((target) => (
                                    <option key={target.key} value={target.key}>{roleName(target, target.key)}</option>
                                ))}
                            </select>
                        </FormField>
                        {assignableTargets.length === 0 && (
                            <Notice tone="info">No replacement role is assignable within your current permissions.</Notice>
                        )}
                        {selectedTarget?.unallocatesOnRoleChange && (
                            <Notice tone="info">
                                <strong>Note:</strong> {roleName(selectedTarget, selectedTarget.key)} unallocates candidates on role change. Reassigned users&apos; allocated candidates will be unassigned.
                            </Notice>
                        )}
                    </div>
                ) : (
                    <p className="text-body-sm text-ink-muted">No users hold this role.</p>
                )}
                <label className="block">
                    <span className="text-label-md text-ink">Reason (optional)</span>
                    <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} aria-invalid={tooLongReason} className={textareaClass(tooLongReason)} />
                    <span className={`mt-1 block text-label-sm ${tooLongReason ? "text-critical" : "text-ink-muted"}`}>{reason.length} / {MAX_REASON_LENGTH}</span>
                </label>
                <DialogError message={error?.message ?? null} />
                <div className="flex flex-wrap justify-end gap-2">
                    {error?.conflict ? (
                        <button type="button" className={primaryButton} onClick={onReload}>Reload</button>
                    ) : (
                        <>
                            <button type="button" className={secondaryButton} disabled={busy} onClick={onClose}>Cancel</button>
                            <button type="button" className={dangerSolidButton} disabled={cannotDelete} onClick={confirmDelete}>{busy ? "Deleting…" : "Delete role"}</button>
                        </>
                    )}
                </div>
            </div>
        </ActionDialog>
    );
}

// ---------------------------------------------------------------- User Access

const EFFECT_TEXT = { GRANT: "Granted", REVOKE: "Revoked" } as const;
const overrideText = (effect: OverrideEffect | null) => (effect ? EFFECT_TEXT[effect] : "Role default");
const SOURCE: Record<string, { tone: Tone; label: string }> = {
    GRANT: { tone: "verified", label: "Granted (override)" },
    REVOKE: { tone: "critical", label: "Revoked (override)" },
};

function UsersView({ overview, onSaved }: { overview: AccessOverview; onSaved: () => void }) {
    const users = useAdminResource<{ users: UserSummary[] }>("access-users", (token, signal) => listUsers(token, signal));
    const [search, setSearch] = useState("");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [locked, setLocked] = useState(false);
    const labelOfRole = (key: string) => resolveRoleLabel(key, overview.roles);
    const list = users.data?.users ?? [];
    const q = search.trim().toLowerCase();
    const matches = list.filter((u) => !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q) || labelOfRole(u.role).toLowerCase().includes(q));
    const selected = list.find((u) => u.userId === selectedId) ?? null;

    return (
        <section aria-label="User Access" className="space-y-4">
            <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
                <div className="space-y-2">
                    <label className="block">
                        <span className="text-label-md text-ink-muted">Find a user</span>
                        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, email or role" className={inputClass(false, { extra: "mt-1" })} />
                    </label>
                    {users.status === "loading" && !users.data && <LoadingState label="Loading users…" />}
                    {users.status === "error" && !users.data && <ErrorState message={users.error.message} onRetry={users.reload} />}
                    {users.data && (matches.length === 0 ? <p className="text-body-sm text-ink-muted">No users match.</p> : (
                        <ul aria-label="Users" className="max-h-[28rem] divide-y divide-border overflow-y-auto rounded-lg border border-border">
                            {matches.map((u) => (
                                <li key={u.userId}>
                                    <button
                                        type="button"
                                        aria-pressed={u.userId === selectedId}
                                        disabled={locked && u.userId !== selectedId}
                                        onClick={() => setSelectedId(u.userId)}
                                        className={`block w-full px-3 py-2 text-left text-body-sm disabled:opacity-50 ${u.userId === selectedId ? "bg-canvas" : "hover:bg-canvas"}`}
                                    >
                                        <span className="block text-ink">{u.name}</span>
                                        <span className="block text-label-sm text-ink-muted">{labelOfRole(u.role)} · {u.email}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    ))}
                    {locked && <p className="text-label-sm text-ink-muted">Save or discard your changes to pick another user.</p>}
                </div>
                <div className="min-w-0">
                    {selected
                        ? <UserAccessDetail key={selected.userId} account={selected} overview={overview} onSaved={onSaved} onDirty={setLocked} />
                        : <EmptyState title="Pick a user" description="Their role, their own grants and revocations, and the permissions they end up with are shown here." />}
                </div>
            </div>
        </section>
    );
}

function UserAccessDetail({ account, overview, onSaved, onDirty }: { account: UserSummary; overview: AccessOverview; onSaved: () => void; onDirty: (dirty: boolean) => void }) {
    const { user, token } = useAuth();
    const access = useAdminResource<UserAccess>(`access-user:${account.userId}`, (t, signal) => getUserAccess(t, account.userId, signal));
    const [staged, setStagedState] = useState<Record<string, OverrideEffect | null>>({});
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState<Filter>("all");
    const [reviewing, setReviewing] = useState<"changes" | "reset" | null>(null);
    const [saved, setSaved] = useState<string | null>(null);

    const setStaged = (next: Record<string, OverrideEffect | null>) => {
        setStagedState(next);
        onDirty(Object.keys(next).length > 0);
    };

    const data = access.data;
    if (access.status === "loading" && !data) return <LoadingState label="Loading the user's access…" />;
    if (access.status === "error" && !data) return <ErrorState message={access.error.message} onRetry={access.reload} />;
    if (!data) return null;

    const held = heldKeys(user);
    const role = overview.roles.find((r) => r.key === data.role);
    const target = { userId: data.userId, role: data.role };
    const block = overview.writes.enabled ? userEditBlock(user, target, overview.roles.filter((r) => r.key !== ROLES.OWNER).map((r) => r.key)) : null;
    const editable = overview.writes.enabled && block === null;
    const overrides = new Map(data.overrides.map((o) => [o.key, o.effect]));
    const effective = new Set(data.effective);
    const current = (key: string): OverrideEffect | null => overrides.get(key) ?? null;
    const value = (key: string) => (key in staged ? staged[key] : current(key));
    const coverable = (key: string) => canCover(held, overview.coverage, key);
    const lockOf = (entry: AccessCatalogEntry): string | null => {
        if (!entry.grantable) return "Fixed: can't be granted or removed";
        if (!coverable(entry.key)) return "You don't hold this permission";
        return null;
    };

    function choose(entry: AccessCatalogEntry, next: OverrideEffect | null) {
        if (!editable || lockOf(entry) !== null) return;
        setSaved(null);
        const copy = { ...staged };
        if (next === current(entry.key)) delete copy[entry.key];
        else copy[entry.key] = next;
        setStaged(copy);
    }

    const stagedKeys = overview.catalog.filter((entry) => entry.key in staged);
    const visible = overview.catalog.filter((entry) => matchesSearch(entry, search) && (
        filter === "all" || (filter === "on" && value(entry.key) !== null) || (filter === "off" && effective.has(entry.key)) || (filter === "changed" && entry.key in staged)));
    const labelOf = (key: string) => overview.catalog.find((entry) => entry.key === key)?.label ?? key;
    // Reset removes every override: allowed only when the actor could change each grantable one (the ceiling).
    const resetBlocked = data.overrides.some((o) => overview.catalog.find((entry) => entry.key === o.key)?.grantable && !coverable(o.key));

    async function saveChanges(reason: string | null) {
        const changes = stagedKeys.map((entry) => ({ key: entry.key, effect: staged[entry.key] }));
        const result = await updateUserOverrides(token as string, data!.userId, data!.settingsVersion, changes, reason);
        finish(result.changed ? "Changes saved." : "Nothing changed.");
    }

    async function saveReset(reason: string | null) {
        const result = await resetUserOverrides(token as string, data!.userId, data!.settingsVersion, reason);
        finish(result.changed ? "Reset to role defaults." : "Nothing changed.");
    }

    function finish(message: string) {
        setStaged({});
        setReviewing(null);
        setSaved(message);
        access.reload();
        onSaved();
    }

    function reload() {
        setStaged({});
        setReviewing(null);
        access.reload();
        onSaved();
    }

    const changeRows: ReviewRow[] = stagedKeys.map((entry) => ({ key: entry.key, label: entry.label, before: overrideText(current(entry.key)), after: overrideText(staged[entry.key]) }));
    const resetRows: ReviewRow[] = data.overrides.map((o) => ({ key: o.key, label: labelOf(o.key), before: overrideText(o.effect), after: overrideText(null) }));

    return (
        <section aria-label={`Access of ${account.name}`} className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h3 className="text-headline-sm text-ink">{account.name}</h3>
                    <p className="text-body-sm text-ink-muted">{account.email} · {roleName(role, data.role)} · {humanize(data.status)}</p>
                </div>
                {editable && data.overrides.length > 0 && (
                    <button type="button" className={secondaryButton} disabled={stagedKeys.length > 0 || resetBlocked} onClick={() => setReviewing("reset")}>
                        Reset to role defaults
                    </button>
                )}
            </div>
            {saved && <Notice tone="ok">{saved}</Notice>}
            {overview.writes.enabled && block && <Notice tone="info"><Icon name="lock" className="mr-1.5 inline-block size-4 align-text-bottom" />{block}</Notice>}
            <PermissionFilters search={search} onSearch={setSearch} filter={filter} onFilter={setFilter} filterLabels={{ all: "All permissions", on: "Overrides", off: "Effective", changed: "Changed" }} />

            {visible.length === 0 ? <EmptyState title="No permissions match" /> : groupByModule(visible).map(([module, entries]) => (
                <section key={module} aria-label={humanize(module)} className="overflow-x-auto rounded-lg border border-border">
                    <table className="w-full">
                        <caption className="bg-canvas px-4 py-2 text-left text-label-md text-ink">{humanize(module)}</caption>
                        <thead><tr><th scope="col" className={tableHead}>Permission</th><th scope="col" className={tableHead}>Source</th><th scope="col" className={tableHead}>Effective</th><th scope="col" className={tableHead}>Override</th></tr></thead>
                        <tbody>
                            {entries.map((entry) => {
                                const override = current(entry.key);
                                const lock = editable ? lockOf(entry) : null;
                                const changed = entry.key in staged;
                                const source = override ? SOURCE[override] : effective.has(entry.key) ? { tone: "pending" as Tone, label: "Role" } : null;
                                return (
                                    <tr key={entry.key} className={changed ? "bg-review-bg" : undefined}>
                                        <td className={tableCellWrap}>
                                            <span className="text-ink">{entry.label}</span>
                                            <span className="block text-label-sm text-ink-muted">{entry.key}</span>
                                        </td>
                                        <td className={tableCell}>{source ? <ToneBadge tone={source.tone}>{source.label}</ToneBadge> : <span className="text-ink-muted">—</span>}</td>
                                        <td className={tableCell}>{effective.has(entry.key) ? <span className="text-verified">Yes</span> : <span className="text-ink-muted">No</span>}</td>
                                        <td className={tableCellWrap}>
                                            {!entry.grantable ? <LockNote>Fixed</LockNote> : (
                                                <div className="space-y-1">
                                                    <select
                                                        aria-label={`Override for ${entry.label}`}
                                                        value={value(entry.key) ?? ""}
                                                        disabled={!editable || lock !== null}
                                                        onChange={(event) => choose(entry, (event.target.value || null) as OverrideEffect | null)}
                                                        className={inputClass(false, { extra: "w-auto" })}
                                                    >
                                                        <option value="">Role default</option>
                                                        <option value="GRANT">Grant</option>
                                                        <option value="REVOKE">Revoke</option>
                                                    </select>
                                                    {lock ? <LockNote>{lock}</LockNote> : null}
                                                    {changed && <span className="block text-label-sm text-review">Unsaved</span>}
                                                </div>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </section>
            ))}

            <StagedBar count={stagedKeys.length} onDiscard={() => setStaged({})} onReview={() => setReviewing("changes")} />
            {reviewing === "changes" && (
                <ReviewDialog title="Review access changes" target={`User: ${account.name} (${roleName(role, data.role)})`} rows={changeRows} onSave={saveChanges} onClose={() => setReviewing(null)} onReload={reload} />
            )}
            {reviewing === "reset" && (
                <ReviewDialog title="Reset to role defaults" target={`User: ${account.name}. Every override below is removed; the role decides alone.`} rows={resetRows} onSave={saveReset} onClose={() => setReviewing(null)} onReload={reload} />
            )}
        </section>
    );
}

// ---------------------------------------------------------------- Notifications (Phase 10)

// One notification type is edited at a time, so one save is one PATCH (the endpoint changes one type).
// What the screen disables mirrors the server (updateNotificationRecipients); the server stays authoritative:
//  - writes off: read-only with the reason;
//  - fixed types (personal ones, the Owner alerts F1 / F2): read-only, explained;
//  - the OWNER role (never editable), the actor's own role (SELF_CHANGE), ADMIN unless the actor is an OWNER;
//  - a mandatory type: its baseline roles stay on.
type EditPlan = { typeCode: string; roles: string[] };

const receives = (on: boolean) => (on ? "Receives" : "Does not receive");

function sameRoles(a: readonly string[], b: readonly string[]) {
    return a.length === b.length && a.every((role) => b.includes(role));
}

// Why `roleKey` can't be switched for this type (null: it can).
export function recipientRoleLock(actor: Actor, type: NotificationType, roleKey: string): string | null {
    if (roleKey === ROLES.OWNER) return "The Owner's notifications can't be changed.";
    if (!actor) return "Sign in again to change notifications.";
    if (actor.role === roleKey) return "This is your own role. Nobody changes their own access.";
    if (roleKey === ROLES.ADMIN && actor.role !== ROLES.OWNER) return "Only an Owner can change the Admin role's notifications.";
    if (type.mandatory && type.baselineRoles.includes(roleKey)) return "Required: this notification is mandatory for this role.";
    return null;
}

function fixedExplanation(type: NotificationType) {
    if (type.recipientKind === "PERSONAL") return `Fixed: sent to the person it is about (${type.audience}).`;
    return "Fixed: Owner alert, it can't be redirected.";
}

function NotificationsView() {
    const { user, token } = useAuth();
    const resource = useAdminResource<NotificationSettings>("access-notifications", (t, signal) => getNotificationSettings(t, signal));
    const [search, setSearch] = useState("");
    const [plan, setPlan] = useState<EditPlan | null>(null);
    const [reviewing, setReviewing] = useState(false);
    const [saved, setSaved] = useState<string | null>(null);
    const data = resource.data;

    if (resource.status === "loading" && !data) return <section aria-label="Notifications"><LoadingState label="Loading notification settings…" /></section>;
    if (resource.status === "error" && !data) return <section aria-label="Notifications"><ErrorState message={resource.error.message} onRetry={resource.reload} /></section>;
    if (!data) return null;

    const writesOn = data.writes.enabled;
    const roleOrder = data.roles.map((r) => r.key);
    const labelOfRole = (key: string) => data.roles.find((r) => r.key === key)?.label || roleLabel(key);
    const q = search.trim().toLowerCase();
    const visible = data.types.filter((t) => !q || [t.label, t.code, t.module, t.audience].some((text) => text.toLowerCase().includes(q)));
    const groups = new Map<string, NotificationType[]>();
    for (const t of visible) groups.set(t.module, [...(groups.get(t.module) ?? []), t]);

    const rolesOf = (t: NotificationType) => (plan?.typeCode === t.typeCode ? plan.roles : t.currentRoles);
    const planned = plan ? data.types.find((t) => t.typeCode === plan.typeCode) ?? null : null;

    function toggle(t: NotificationType, roleKey: string, on: boolean) {
        if (!writesOn || !t.controllable || recipientRoleLock(user, t, roleKey) !== null) return;
        if (plan && plan.typeCode !== t.typeCode) return;
        setSaved(null);
        const base = plan?.typeCode === t.typeCode ? plan.roles : t.currentRoles;
        const next = roleOrder.filter((key) => (key === roleKey ? on : base.includes(key)));
        // Roles this screen doesn't list (none today) stay as they are.
        for (const key of base) if (!roleOrder.includes(key) && !next.includes(key)) next.push(key);
        setPlan(sameRoles(next, t.currentRoles) ? null : { typeCode: t.typeCode, roles: next });
    }

    const rows: ReviewRow[] = planned && plan
        ? [...new Set([...planned.currentRoles, ...plan.roles])]
            .filter((key) => planned.currentRoles.includes(key) !== plan.roles.includes(key))
            .sort((a, b) => roleOrder.indexOf(a) - roleOrder.indexOf(b))
            .map((key) => ({ key, label: labelOfRole(key), before: receives(planned.currentRoles.includes(key)), after: receives(plan.roles.includes(key)) }))
        : [];
    const switchedOff = planned && plan && plan.roles.length === 0 && !planned.mandatory;

    async function save(reason: string | null) {
        const type = planned as NotificationType;
        const result = await updateNotificationRecipients(token as string, type.typeCode, data!.settingsVersion, (plan as EditPlan).roles, reason);
        setPlan(null);
        setReviewing(false);
        setSaved(result.changed ? `${type.label}: recipients saved.` : "Nothing changed.");
        resource.reload();
    }

    function reload() {
        setPlan(null);
        setReviewing(false);
        resource.reload();
    }

    return (
        <section aria-label="Notifications" className="space-y-4">
            {!writesOn && (
                <Notice tone="info">
                    <strong>Read-only.</strong> {writesText(data.writes.reason)} You can look at who receives each notification, but nothing can be changed here.
                </Notice>
            )}
            {saved && <Notice tone="ok">{saved}</Notice>}
            <label className="block min-w-0 sm:max-w-sm">
                <span className="text-label-md text-ink-muted">Search notifications</span>
                <span className="relative mt-1 block">
                    <Icon name="search" className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-muted" />
                    <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, code or area" className={inputClass(false, { padding: "pl-8 pr-3" })} />
                </span>
            </label>
            {plan && <p className="text-label-sm text-ink-muted">Save or discard your changes to edit another notification.</p>}

            {visible.length === 0 ? <EmptyState title="No notifications match" /> : [...groups.entries()].map(([module, types]) => (
                <section key={module} aria-label={humanize(module)} className="overflow-x-auto rounded-lg border border-border">
                    <table className="w-full">
                        <caption className="bg-canvas px-4 py-2 text-left text-label-md text-ink">{humanize(module)}</caption>
                        <thead><tr><th scope="col" className={tableHead}>Notification</th><th scope="col" className={tableHead}>Recipients</th></tr></thead>
                        <tbody>
                            {types.map((t) => {
                                const roles = rolesOf(t);
                                const edited = plan?.typeCode === t.typeCode;
                                const changedFromDefault = t.controllable && !sameRoles(roles, t.baselineRoles);
                                const otherLocked = plan !== null && !edited;
                                return (
                                    <tr key={t.typeCode} className={edited ? "bg-review-bg" : undefined}>
                                        <td className={tableCellWrap}>
                                            <span className="text-ink">{t.label}</span>
                                            <span className="block text-label-sm text-ink-muted">{t.code} · {t.audience}</span>
                                            <span className="mt-1 flex flex-wrap gap-1">
                                                {t.mandatory && <ToneBadge tone="pending">Mandatory</ToneBadge>}
                                                {changedFromDefault && <ToneBadge tone="review">Changed from default</ToneBadge>}
                                                {edited && <span className="text-label-sm text-review">Unsaved</span>}
                                            </span>
                                        </td>
                                        <td className={tableCellWrap}>
                                            {!t.controllable ? (
                                                <div className="space-y-1">
                                                    <p className="text-body-sm text-ink">{t.baselineRoles.length ? t.baselineRoles.map(labelOfRole).join(", ") : "The user concerned"}</p>
                                                    <LockNote>{fixedExplanation(t)}</LockNote>
                                                </div>
                                            ) : (
                                                <div className="space-y-1">
                                                    <div role="group" aria-label={`Recipients of ${t.label}`} className="flex flex-wrap gap-x-4 gap-y-1">
                                                        {data.roles.map((r) => {
                                                            const lock = recipientRoleLock(user, t, r.key);
                                                            return (
                                                                <label key={r.key} title={lock ?? undefined} className="inline-flex items-center gap-1.5 text-body-sm text-ink">
                                                                    <input
                                                                        type="checkbox"
                                                                        aria-label={`${t.label}: ${r.label}`}
                                                                        checked={roles.includes(r.key)}
                                                                        disabled={!writesOn || lock !== null || otherLocked}
                                                                        onChange={(event) => toggle(t, r.key, event.target.checked)}
                                                                        className="size-4 accent-primary"
                                                                    />
                                                                    {r.label}
                                                                </label>
                                                            );
                                                        })}
                                                    </div>
                                                    {changedFromDefault && <p className="text-label-sm text-ink-muted">Default: {t.baselineRoles.length ? t.baselineRoles.map(labelOfRole).join(", ") : "nobody"}</p>}
                                                    {writesOn && <p className="text-label-sm text-ink-muted">{[
                                                        user?.role !== ROLES.OWNER ? "Admin: Owner only." : null,
                                                        "Owner and your own role can't be changed.",
                                                        t.mandatory ? "Required roles stay on." : null,
                                                    ].filter(Boolean).join(" ")}</p>}
                                                </div>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </section>
            ))}

            <StagedBar count={plan ? 1 : 0} onDiscard={() => setPlan(null)} onReview={() => setReviewing(true)} />
            {reviewing && planned && plan && (
                <ReviewDialog
                    title="Review notification changes"
                    target={`Notification: ${planned.label} (${planned.code})`}
                    rows={rows}
                    warning={switchedOff ? "Nobody would receive this notification: it will be switched off." : undefined}
                    onSave={save}
                    onClose={() => setReviewing(false)}
                    onReload={reload}
                />
            )}
        </section>
    );
}
