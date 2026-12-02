import { useMemo, useState, type ReactNode } from "react";
import {
    getAccessOverview, getUserAccess, resetUserOverrides, updateRolePermissions, updateUserOverrides,
    type AccessCatalogEntry, type AccessOverview, type AccessRole, type OverrideEffect, type UserAccess,
} from "../api/accessManagement";
import { listUsers, type UserSummary } from "../api/admin";
import { ApiError } from "../api/client";
import { useAdminResource } from "../api/useAdminResource";
import { useAuth } from "../auth/AuthProvider";
import { ALL_ROLES, ROLES, canManageUser, roleLabel } from "../auth/roles";
import { ActionDialog, DialogError, primaryButton, secondaryButton } from "../components/Dialog";
import { humanize } from "../components/format";
import { Icon } from "../components/Icon";
import { Card, EmptyState, ErrorState, LoadingState, SectionHeading } from "../components/States";
import { ToneBadge, type Tone } from "../components/StatusBadge";
import { inputClass, tableCell, tableCellWrap, tableHead, textareaClass } from "../components/ui";

// Settings > Access & Notifications (/settings/access, OWNER and ADMIN with access.manage). Phase 7 builds the
// Roles and User Access views (access-notification-audit.md section 6); the Notifications view is Phase 10 and
// is only a placeholder here.
//
// Every edit is staged locally. "Review changes" lists exactly the staged changes (before -> after) with an
// optional reason; one save is one API call carrying the settings version the screen was loaded with
// (expectedVersion), so two admins never overwrite each other (409 VERSION_CONFLICT -> reload).
//
// What the screen disables mirrors the server (src/access/accessManagement.js), which stays authoritative:
//  - writes off (GET writes.enabled=false): everything read-only, with the reason;
//  - the OWNER role and OWNER users: read-only for everyone; nobody edits their own user or their own role;
//    an ADMIN edits neither the ADMIN role nor an ADMIN user (OWNER only);
//  - access.manage and users.manage (grantable=false): locked;
//  - the grant ceiling: a key the actor neither holds nor covers (4.5) can't be changed;
//  - constraint A (11g): while requireRole is stacked with the permission gate, a GRANT of a key outside the
//    role's code baseline has no effect, so it is never offered or staged ("No effect yet (needs Phase 8)").
//    A REVOKE is always allowed.

export const NO_EFFECT_TEXT = "No effect yet (needs Phase 8)";
export const MAX_REASON_LENGTH = 500;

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
            return { message: `A grant would have no effect yet: the role's existing access does not include it (${NO_EFFECT_TEXT.toLowerCase()}).`, conflict: false };
        case "OWNER_REQUIRED":
            return { message: "Only an Owner can change an Admin's access or the Admin role.", conflict: false };
        case "OWNER_LOCKED":
            return { message: "The Owner's access can't be changed.", conflict: false };
        case "SELF_CHANGE":
            return { message: "You cannot change your own access.", conflict: false };
        case "NO_ACTIVE_OWNER":
            return { message: "There is no active Owner, so access can't be changed.", conflict: false };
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
function ReviewDialog({ title, target, rows, onSave, onClose, onReload }: {
    title: string; target: string; rows: ReviewRow[]; onSave: (reason: string | null) => Promise<void>; onClose: () => void; onReload: () => void;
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
                {view === "notifications" ? <NotificationsPlaceholder /> : (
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

// PHASE 10 PLACEHOLDER: the Notifications view (types, recipients, in-app switch) is built in Phase 10.
// No notification setting is read or written here.
function NotificationsPlaceholder() {
    return (
        <section aria-label="Notifications" className="rounded-xl border border-dashed border-border-strong px-6 py-12 text-center">
            <Icon name="notifications" className="mx-auto mb-2 size-6 text-ink-muted" />
            <p className="text-label-md text-ink">Notification settings are coming later</p>
            <p className="mx-auto mt-1 max-w-md text-body-sm text-ink-muted">Choosing who receives each notification will be added in a later phase. Notifications keep working exactly as they do today.</p>
        </section>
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
    const [saved, setSaved] = useState<string | null>(null);

    const role = roles.find((r) => r.key === roleKey);
    if (!role) return <EmptyState title="No roles found" />;

    const held = heldKeys(user);
    const baseline = new Set(role.baseline ?? []);
    const pairs = new Map(role.pairs.map((pair) => [pair.key, pair.granted]));
    const isOwnerRole = role.key === ROLES.OWNER;
    const block = overview.writes.enabled ? roleEditBlock(user, role.key) : null;
    const editable = overview.writes.enabled && block === null;
    const current = (key: string) => (isOwnerRole ? true : pairs.get(key) ?? baseline.has(key));
    const value = (key: string) => (key in staged ? staged[key] : current(key));
    // Why this key's switch is locked for an editable role (null: it can be switched).
    const lockOf = (entry: AccessCatalogEntry): string | null => {
        if (!entry.grantable) return "Fixed: can't be granted or removed";
        if (!canCover(held, overview.coverage, entry.key)) return "You don't hold this permission";
        if (!current(entry.key) && !baseline.has(entry.key)) return NO_EFFECT_TEXT;
        return null;
    };

    function toggle(entry: AccessCatalogEntry, next: boolean) {
        if (!editable || lockOf(entry) !== null) return;
        // Never stage a grant with no effect (constraint A), whatever the control said.
        if (next && !baseline.has(entry.key)) return;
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
        const result = await updateRolePermissions(token as string, role!.key, overview.settingsVersion, changes, reason);
        setStaged({});
        setReviewing(false);
        setSaved(result.changed ? `${roleName(role, role!.key)}: changes saved.` : "Nothing changed.");
        onSaved();
    }

    function reload() {
        setStaged({});
        setReviewing(false);
        onSaved();
    }

    const dirty = stagedKeys.length > 0;
    return (
        <section aria-label="Roles" className="space-y-4">
            <div className="flex flex-wrap items-end gap-3">
                <label>
                    <span className="text-label-md text-ink-muted">Role</span>
                    <select aria-label="Role" value={role.key} disabled={dirty} onChange={(event) => { setRoleKey(event.target.value); setSaved(null); }} className={inputClass(false, { extra: "mt-1 w-auto" })}>
                        {roles.map((r) => <option key={r.key} value={r.key}>{roleName(r, r.key)}</option>)}
                    </select>
                </label>
                {dirty && <p className="pb-1.5 text-label-sm text-ink-muted">Save or discard your changes to pick another role.</p>}
                {role.isSystem && <span className="pb-1.5"><ToneBadge tone="pending">System role</ToneBadge></span>}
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
        </section>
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
    const list = users.data?.users ?? [];
    const q = search.trim().toLowerCase();
    const matches = list.filter((u) => !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q) || roleLabel(u.role).toLowerCase().includes(q));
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
                                        <span className="block text-label-sm text-ink-muted">{roleLabel(u.role)} · {u.email}</span>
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
    const baseline = new Set(role?.baseline ?? []);
    const target = { userId: data.userId, role: data.role };
    const block = overview.writes.enabled ? userEditBlock(user, target, overview.roles.filter((r) => r.key !== ROLES.OWNER).map((r) => r.key)) : null;
    const editable = overview.writes.enabled && block === null;
    const overrides = new Map(data.overrides.map((o) => [o.key, o.effect]));
    const effective = new Set(data.effective);
    const current = (key: string): OverrideEffect | null => overrides.get(key) ?? null;
    const value = (key: string) => (key in staged ? staged[key] : current(key));
    const coverable = (key: string) => canCover(held, overview.coverage, key);
    const noEffect = (key: string) => !baseline.has(key);
    const lockOf = (entry: AccessCatalogEntry): string | null => {
        if (!entry.grantable) return "Fixed: can't be granted or removed";
        if (!coverable(entry.key)) return "You don't hold this permission";
        return null;
    };

    function choose(entry: AccessCatalogEntry, next: OverrideEffect | null) {
        if (!editable || lockOf(entry) !== null) return;
        // Never stage a GRANT with no effect (constraint A); a REVOKE or a clear is always allowed.
        if (next === "GRANT" && noEffect(entry.key)) return;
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
                                const grantNoEffect = noEffect(entry.key);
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
                                                        <option value="GRANT" disabled={grantNoEffect}>{grantNoEffect ? `Grant: ${NO_EFFECT_TEXT}` : "Grant"}</option>
                                                        <option value="REVOKE">Revoke</option>
                                                    </select>
                                                    {lock ? <LockNote>{lock}</LockNote> : editable && grantNoEffect && override !== "GRANT" ? <span className="block text-label-sm text-ink-muted">Grant: {NO_EFFECT_TEXT}</span> : null}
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
