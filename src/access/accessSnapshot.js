// Phase 6a: the access configuration as one JSON document (access_config_revision.snapshot), and its strict
// parser. READ ONLY: snapshotAccessConfig only reads; parseAccessSnapshot is pure.
//
// Format 1:
//   { format: 1,
//     roles:             [{ key, label, isSystem, isProtected, candidateScope, allocationTarget, unallocatesOnRoleChange }],
//     pairs:             [{ roleKey, permissionKey, granted }],
//     overrides:         [{ userId, permissionKey, effect, setBy }],
//     notificationTypes: [{ typeCode, enabled, mandatory, updatedBy }],
//     recipientRules:    [{ typeCode, kind, subject, effect, createdBy }] }
//
// Used by the preflight (the latest revision must parse, permissionEnforcement.js), by the writer helper (the
// before-state of every change, accessConfigWriter.js) and by the restore (accessConfigRestore.js, which
// re-exports both). Timestamps and generated ids are not part of a snapshot.

import { PERMISSION_KEYS, isPermissionKey } from "./permissionCatalog.js";

export const SNAPSHOT_FORMAT = 1;

export class AccessSnapshotError extends Error {
    constructor(message) {
        super(message);
        this.name = "AccessSnapshotError";
        this.code = "SNAPSHOT_INVALID";
    }
}

// The rows of the five configuration tables, in a fixed order (the same order as the writer's fingerprint).
export async function snapshotAccessConfig(tx) {
    const roles = await tx.$queryRawUnsafe(
        `SELECT "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change" FROM "access_role" ORDER BY "key"`
    );
    const pairs = await tx.$queryRawUnsafe(`SELECT "role_key", "permission_key", "granted" FROM "access_role_permission" ORDER BY "role_key", "permission_key"`);
    const overrides = await tx.$queryRawUnsafe(`SELECT "user_id", "permission_key", "effect", "set_by" FROM "user_permission_override" ORDER BY "user_id", "permission_key"`);
    const types = await tx.$queryRawUnsafe(`SELECT "type_code", "enabled", "mandatory", "updated_by" FROM "notification_type_setting" ORDER BY "type_code"`);
    const rules = await tx.$queryRawUnsafe(`SELECT "type_code", "kind", "subject", "effect", "created_by" FROM "notification_recipient_rule" ORDER BY "type_code", "kind", "subject"`);
    return {
        format: SNAPSHOT_FORMAT,
        roles: roles.map((row) => ({
            key: row.key, label: row.label, isSystem: row.is_system, isProtected: row.is_protected,
            candidateScope: row.candidate_scope, allocationTarget: row.allocation_target, unallocatesOnRoleChange: row.unallocates_on_role_change,
        })),
        pairs: pairs.map((row) => ({ roleKey: row.role_key, permissionKey: row.permission_key, granted: row.granted })),
        overrides: overrides.map((row) => ({ userId: row.user_id, permissionKey: row.permission_key, effect: row.effect, setBy: row.set_by })),
        notificationTypes: types.map((row) => ({ typeCode: row.type_code, enabled: row.enabled, mandatory: row.mandatory, updatedBy: row.updated_by ?? null })),
        recipientRules: rules.map((row) => ({ typeCode: row.type_code, kind: row.kind, subject: row.subject, effect: row.effect, createdBy: row.created_by ?? null })),
    };
}

const FIELDS = Object.freeze({
    roles: { key: "text", label: "string", isSystem: "boolean", isProtected: "boolean", candidateScope: "scope", allocationTarget: "boolean", unallocatesOnRoleChange: "boolean" },
    pairs: { roleKey: "text", permissionKey: "text", granted: "boolean" },
    overrides: { userId: "text", permissionKey: "text", effect: "override", setBy: "text" },
    notificationTypes: { typeCode: "text", enabled: "boolean", mandatory: "boolean", updatedBy: "nullableText" },
    recipientRules: { typeCode: "text", kind: "kind", subject: "text", effect: "ruleEffect", createdBy: "nullableText" },
});
const TOP_KEYS = Object.freeze(["format", ...Object.keys(FIELDS)]);

const CHECKS = {
    text: (value) => typeof value === "string" && value.length > 0,
    string: (value) => typeof value === "string",
    nullableText: (value) => value === null || typeof value === "string",
    boolean: (value) => typeof value === "boolean",
    scope: (value) => value === "all" || value === "allocated",
    override: (value) => value === "GRANT" || value === "REVOKE",
    kind: (value) => value === "ROLE" || value === "USER" || value === "DYNAMIC",
    ruleEffect: (value) => value === "INCLUDE" || value === "EXCLUDE",
};

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// json: the snapshot (an object, or its JSON text). Returns a frozen, validated copy or throws
// AccessSnapshotError. Refuses unknown keys anywhere, a wrong type, a duplicate row, a pair of a role that
// is not in the snapshot, a non-catalog permission key, and an OWNER that does not hold every catalog key.
export function parseAccessSnapshot(json) {
    let value = json;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            throw new AccessSnapshotError("snapshot is not JSON");
        }
    }
    if (!isPlainObject(value)) throw new AccessSnapshotError("snapshot is not an object");
    for (const key of Object.keys(value)) if (!TOP_KEYS.includes(key)) throw new AccessSnapshotError("snapshot has an unknown key");
    if (value.format !== SNAPSHOT_FORMAT) throw new AccessSnapshotError("unknown snapshot format");

    const out = { format: SNAPSHOT_FORMAT };
    for (const [section, fields] of Object.entries(FIELDS)) {
        const rows = value[section];
        if (!Array.isArray(rows)) throw new AccessSnapshotError(`snapshot ${section} is not a list`);
        out[section] = rows.map((row) => {
            if (!isPlainObject(row)) throw new AccessSnapshotError(`snapshot ${section} row is not an object`);
            for (const key of Object.keys(row)) if (!Object.hasOwn(fields, key)) throw new AccessSnapshotError(`snapshot ${section} row has an unknown key`);
            const copy = {};
            for (const [field, kind] of Object.entries(fields)) {
                const fieldValue = row[field] === undefined && kind === "nullableText" ? null : row[field];
                if (!CHECKS[kind](fieldValue)) throw new AccessSnapshotError(`snapshot ${section} row has an invalid ${field}`);
                copy[field] = fieldValue;
            }
            return Object.freeze(copy);
        });
    }

    const unique = (section, keyOf) => {
        const seen = new Set();
        for (const row of out[section]) {
            const id = keyOf(row);
            if (seen.has(id)) throw new AccessSnapshotError(`snapshot ${section} has a duplicate row`);
            seen.add(id);
        }
        return seen;
    };
    const roleKeys = unique("roles", (row) => row.key);
    unique("pairs", (row) => `${row.roleKey}\u0000${row.permissionKey}`);
    unique("overrides", (row) => `${row.userId}\u0000${row.permissionKey}`);
    const typeCodes = unique("notificationTypes", (row) => row.typeCode);
    unique("recipientRules", (row) => `${row.typeCode}\u0000${row.kind}\u0000${row.subject}`);

    for (const pair of out.pairs) {
        if (!roleKeys.has(pair.roleKey)) throw new AccessSnapshotError("snapshot pair of an unknown role");
        if (!isPermissionKey(pair.permissionKey)) throw new AccessSnapshotError("snapshot pair of an unknown permission key");
    }
    for (const override of out.overrides) if (!isPermissionKey(override.permissionKey)) throw new AccessSnapshotError("snapshot override of an unknown permission key");
    for (const rule of out.recipientRules) if (!typeCodes.has(rule.typeCode)) throw new AccessSnapshotError("snapshot rule of an unknown notification type");

    if (!roleKeys.has("OWNER")) throw new AccessSnapshotError("snapshot has no OWNER role");
    const ownerGranted = new Set(out.pairs.filter((pair) => pair.roleKey === "OWNER" && pair.granted).map((pair) => pair.permissionKey));
    if (!PERMISSION_KEYS.every((key) => ownerGranted.has(key))) throw new AccessSnapshotError("snapshot OWNER does not hold every key");

    for (const section of Object.keys(FIELDS)) out[section] = Object.freeze(out[section]);
    return Object.freeze(out);
}
