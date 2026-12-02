import { apiRequest } from "./client";

// Settings > Access & Notifications (Phase 7): the access-management API (src/routes/accessManagement.js,
// /api/admin/settings/access, OWNER and ADMIN). The server enforces every rule (hierarchy, self-edit, grant
// ceiling, no-effect grants, the write flag, the version check); the screen only mirrors them.

const BASE = "/api/admin/settings/access";

export type AccessCatalogEntry = { key: string; module: string; label: string; grantable: boolean };

export type AccessRole = {
    key: string;
    label: string;
    isSystem: boolean;
    isProtected: boolean;
    candidateScope: string;
    allocationTarget: boolean;
    unallocatesOnRoleChange: boolean;
    // The stored (role, permission) pairs; both granted and denied pairs are stored.
    pairs: { key: string; granted: boolean }[];
    // The role's code baseline: a GRANT outside it has no effect until Phase 8 and is refused
    // (409 GRANT_NOT_EFFECTIVE). Absent on an older server: no grant is offered then.
    baseline?: string[];
};

export type AccessWrites = { enabled: boolean; reason: string | null };

export type AccessOverview = {
    catalog: AccessCatalogEntry[];
    // A broader key -> the narrower keys it covers (for the grant ceiling only, never for access).
    coverage: Record<string, readonly string[]>;
    roles: AccessRole[];
    settingsVersion: number;
    writes: AccessWrites;
};

export type OverrideEffect = "GRANT" | "REVOKE";

export type UserAccess = {
    userId: string;
    role: string;
    status: string;
    overrides: { key: string; effect: OverrideEffect; setBy: string | null; setAt: string | null }[];
    effective: string[];
    settingsVersion: number;
};

export type AccessWriteResult = {
    changed: boolean;
    settingsVersion: number;
    changes?: { key: string; before: unknown; after: unknown }[];
};

export type RolePermissionChange = { key: string; granted: boolean };
export type OverrideChange = { key: string; effect: OverrideEffect | null };

export function getAccessOverview(token: string, signal?: AbortSignal): Promise<AccessOverview> {
    return apiRequest<AccessOverview>(BASE, { token, signal });
}

export function getUserAccess(token: string, userId: string, signal?: AbortSignal): Promise<UserAccess> {
    return apiRequest<UserAccess>(`${BASE}/users/${encodeURIComponent(userId)}`, { token, signal });
}

// `reason` is sent only when given (the server takes at most 500 characters).
const withReason = <T extends object>(body: T, reason: string | null) => (reason ? { ...body, reason } : body);

export function updateRolePermissions(token: string, roleKey: string, expectedVersion: number, changes: RolePermissionChange[], reason: string | null): Promise<AccessWriteResult> {
    return apiRequest<AccessWriteResult>(`${BASE}/roles/${encodeURIComponent(roleKey)}/permissions`, { method: "PATCH", token, body: withReason({ expectedVersion, changes }, reason) });
}

export function updateUserOverrides(token: string, userId: string, expectedVersion: number, changes: OverrideChange[], reason: string | null): Promise<AccessWriteResult> {
    return apiRequest<AccessWriteResult>(`${BASE}/users/${encodeURIComponent(userId)}/overrides`, { method: "PATCH", token, body: withReason({ expectedVersion, changes }, reason) });
}

export function resetUserOverrides(token: string, userId: string, expectedVersion: number, reason: string | null): Promise<AccessWriteResult> {
    return apiRequest<AccessWriteResult>(`${BASE}/users/${encodeURIComponent(userId)}/overrides/reset`, { method: "POST", token, body: withReason({ expectedVersion }, reason) });
}

// Phase 10: notification recipients (Phase 9 backend). A type's recipient roles are replaced as a whole; the server
// refuses fixed types, mandatory baselines, the Owner role, the actor's own role and ADMIN by a non-Owner.
export type NotificationType = {
    typeCode: string;
    code: string;
    module: string;
    label: string;
    audience: string;
    recipientKind: "ROLES" | "PERSONAL";
    controllable: boolean;
    mandatory: boolean;
    configured: boolean;
    baselineRoles: string[];
    currentRoles: string[];
};

export type NotificationSettings = {
    types: NotificationType[];
    roles: { key: string; label: string }[];
    settingsVersion: number;
    writes: AccessWrites;
};

export function getNotificationSettings(token: string, signal?: AbortSignal): Promise<NotificationSettings> {
    return apiRequest<NotificationSettings>(`${BASE}/notifications`, { token, signal });
}

export function updateNotificationRecipients(token: string, typeCode: string, expectedVersion: number, roles: string[], reason: string | null): Promise<AccessWriteResult> {
    return apiRequest<AccessWriteResult>(`${BASE}/notifications/${encodeURIComponent(typeCode)}/recipients`, { method: "PATCH", token, body: withReason({ expectedVersion, roles }, reason) });
}
