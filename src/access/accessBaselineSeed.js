// Insert-only seed of the access baseline (access-notification-audit.md sections 5 and 7.4) into the
// tables of migration 20261201120000_access_management_tables. Run only by hand through
// scripts/seedAccessBaseline.js; never by migrate, app start, build or deploy.
//
// What it inserts, from the Phase 1 code baseline (permissionBaseline.js):
//   access_role              the six system roles (OWNER and ADMIN protected) with their attributes
//   access_role_permission   EVERY (system role, catalog key) pair with an explicit granted true/false
//                            (OWNER: every key true)
//   access_settings_version  the single row at ACCESS_SETTINGS_BASELINE_VERSION
// Notification tables are NOT seeded here (notification engine phase).
//
// Insert-only: every INSERT is ON CONFLICT DO NOTHING. It never updates, deletes or truncates, so a
// row an admin changed later (a pair set to granted = false, a label, an attribute, the version) is
// never overwritten, and a missing pair is re-inserted on its own. Rows that differ from the
// baseline are only counted and reported.
//
// The running application imports only its constants (the baseline settings version, through
// permissionResolver.js); it never runs the seed or insertMissingRolePairs. Nothing enforces permissions yet.

import { PERMISSION_KEYS, isPermissionKey } from "./permissionCatalog.js";
import { BASELINE_ROLES, BASELINE_ROLE_ATTRIBUTES, BASELINE_ROLE_PERMISSIONS, BASELINE_UNALLOCATING_ROLES } from "./permissionBaseline.js";

// "No admin change ever saved" (section 7.4): baseline state means the row reads exactly this value.
export const ACCESS_SETTINGS_BASELINE_VERSION = 0;
export const ACCESS_SETTINGS_ROW_ID = 1;

// Same labels as the Admin dashboard (admin/src/auth/roles.ts ROLE_LABELS).
export const SYSTEM_ROLE_LABELS = Object.freeze({
    OWNER: "Owner",
    ADMIN: "Admin",
    TEAM_LEAD: "Team Lead",
    ANALYST: "Analyst",
    REGISTRATION_DESK: "Registration Desk",
    JOB_HANDLER: "Job Handler",
});

export const PROTECTED_ROLES = Object.freeze(["OWNER", "ADMIN"]);

export const ACCESS_TABLES = Object.freeze(["access_role", "access_role_permission", "access_settings_version"]);

export class AccessSeedError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "AccessSeedError";
        this.code = code;
    }
}

// The rows the baseline consists of. Throws if the code baseline is inconsistent (an unknown key,
// a role without attributes or label), so a broken baseline is never written.
export function buildBaselineSeed() {
    const roles = BASELINE_ROLES.map((key) => {
        const attributes = BASELINE_ROLE_ATTRIBUTES[key];
        const label = SYSTEM_ROLE_LABELS[key];
        if (!attributes || !label) throw new AccessSeedError("BASELINE_INVALID", `Role ${key} has no attributes or label`);
        return {
            key,
            label,
            isSystem: true,
            isProtected: PROTECTED_ROLES.includes(key),
            candidateScope: attributes.candidateScope,
            allocationTarget: attributes.allocationTarget,
            unallocatesOnRoleChange: BASELINE_UNALLOCATING_ROLES.includes(key),
        };
    });

    const pairs = [];
    for (const role of BASELINE_ROLES) {
        const held = new Set(BASELINE_ROLE_PERMISSIONS[role]);
        for (const key of held) {
            if (!isPermissionKey(key)) throw new AccessSeedError("BASELINE_INVALID", `Role ${role} holds unknown key ${key}`);
        }
        for (const permissionKey of PERMISSION_KEYS) pairs.push({ roleKey: role, permissionKey, granted: held.has(permissionKey) });
    }
    if (pairs.some((pair) => pair.roleKey === "OWNER" && !pair.granted)) throw new AccessSeedError("BASELINE_INVALID", "OWNER must hold every key");

    return { roles, pairs, version: { id: ACCESS_SETTINGS_ROW_ID, version: ACCESS_SETTINGS_BASELINE_VERSION } };
}

const keyOf = (roleKey, permissionKey) => `${roleKey}\u0000${permissionKey}`;

async function assertTablesExist(tx) {
    const missing = [];
    for (const name of ACCESS_TABLES) {
        const [row] = await tx.$queryRawUnsafe(`SELECT to_regclass($1) IS NOT NULL AS present`, `public.${name}`);
        if (!row.present) missing.push(name);
    }
    if (missing.length) {
        throw new AccessSeedError("TABLES_MISSING", `Access tables missing (${missing.join(", ")}): apply migration 20261201120000_access_management_tables first`);
    }
}

// Read-only comparison of the database with the baseline.
async function compare(tx, seed) {
    const roleRows = await tx.$queryRawUnsafe(
        `SELECT "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change" FROM "access_role"`
    );
    const pairRows = await tx.$queryRawUnsafe(`SELECT "role_key", "permission_key", "granted" FROM "access_role_permission"`);
    const versionRows = await tx.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, ACCESS_SETTINGS_ROW_ID);

    const existingRoles = new Map(roleRows.map((row) => [row.key, row]));
    const existingPairs = new Map(pairRows.map((row) => [keyOf(row.role_key, row.permission_key), row.granted]));
    const baselinePairKeys = new Set(seed.pairs.map((pair) => keyOf(pair.roleKey, pair.permissionKey)));

    const byRole = {};
    for (const role of seed.roles) {
        const rolePairs = seed.pairs.filter((pair) => pair.roleKey === role.key);
        const present = rolePairs.filter((pair) => existingPairs.has(keyOf(pair.roleKey, pair.permissionKey)));
        const row = existingRoles.get(role.key);
        byRole[role.key] = {
            baselinePairs: rolePairs.length,
            baselineGranted: rolePairs.filter((pair) => pair.granted).length,
            pairsPresent: present.length,
            pairsMissing: rolePairs.length - present.length,
            pairsDifferent: present.filter((pair) => existingPairs.get(keyOf(pair.roleKey, pair.permissionKey)) !== pair.granted).length,
            roleRowPresent: Boolean(row),
            roleRowDifferent: Boolean(row) && (
                row.label !== role.label
                || row.is_system !== role.isSystem
                || row.is_protected !== role.isProtected
                || row.candidate_scope !== role.candidateScope
                || row.allocation_target !== role.allocationTarget
                || row.unallocates_on_role_change !== role.unallocatesOnRoleChange
            ),
        };
    }

    const versionValue = versionRows.length ? Number(versionRows[0].version) : null;
    return {
        byRole,
        otherRoles: roleRows.filter((row) => !BASELINE_ROLES.includes(row.key)).length,
        otherPairs: pairRows.filter((row) => !baselinePairKeys.has(keyOf(row.role_key, row.permission_key))).length,
        versionRowPresent: versionRows.length > 0,
        version: versionValue,
    };
}

async function insertMissing(tx, seed) {
    const roleParams = [];
    const roleValues = seed.roles.map((role) => {
        const base = roleParams.length;
        roleParams.push(role.key, role.label, role.isSystem, role.isProtected, role.candidateScope, role.allocationTarget, role.unallocatesOnRoleChange);
        return `($${base + 1}, $${base + 2}, $${base + 3}::boolean, $${base + 4}::boolean, $${base + 5}, $${base + 6}::boolean, $${base + 7}::boolean)`;
    });
    const insertedRoles = await tx.$queryRawUnsafe(
        `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
         VALUES ${roleValues.join(", ")}
         ON CONFLICT ("key") DO NOTHING
         RETURNING "key"`,
        ...roleParams
    );

    const pairParams = [];
    const pairValues = seed.pairs.map((pair) => {
        const base = pairParams.length;
        pairParams.push(pair.roleKey, pair.permissionKey, pair.granted);
        return `($${base + 1}, $${base + 2}, $${base + 3}::boolean)`;
    });
    const insertedPairs = await tx.$queryRawUnsafe(
        `INSERT INTO "access_role_permission" ("role_key", "permission_key", "granted")
         VALUES ${pairValues.join(", ")}
         ON CONFLICT ("role_key", "permission_key") DO NOTHING
         RETURNING "role_key"`,
        ...pairParams
    );

    const insertedVersion = await tx.$queryRawUnsafe(
        `INSERT INTO "access_settings_version" ("id", "version") VALUES ($1::smallint, $2::bigint)
         ON CONFLICT ("id") DO NOTHING
         RETURNING "id"`,
        seed.version.id,
        seed.version.version
    );

    const pairsInsertedByRole = Object.fromEntries(seed.roles.map((role) => [role.key, 0]));
    for (const row of insertedPairs) pairsInsertedByRole[row.role_key] += 1;
    return {
        rolesInserted: insertedRoles.map((row) => row.key),
        pairsInserted: insertedPairs.length,
        pairsInsertedByRole,
        versionInserted: insertedVersion.length > 0,
    };
}

// The 7.4 "insert-only re-seed of the missing pair" for ONE built-in role (changed state). Inserts the
// baseline value of each named pair that has no row (and the role row if it is missing), ON CONFLICT DO
// NOTHING: a pair an admin set to false is a row and is never touched. Returns the keys inserted.
// Phase 3: NOT called by the running application (no database writes); only the resolver's injectable
// `reseedMissingPairs` hook uses it, in tests on PGlite.
export async function insertMissingRolePairs(db, roleKey, permissionKeys) {
    const seed = buildBaselineSeed();
    const role = seed.roles.find((candidate) => candidate.key === roleKey);
    if (!role) throw new AccessSeedError("NOT_A_SYSTEM_ROLE", "Only a built-in role is re-seeded from the baseline");
    const wanted = new Set(permissionKeys);
    const pairs = seed.pairs.filter((pair) => pair.roleKey === roleKey && wanted.has(pair.permissionKey));
    if (!pairs.length) return [];
    return db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
            `INSERT INTO "access_role" ("key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change")
             VALUES ($1, $2, $3::boolean, $4::boolean, $5, $6::boolean, $7::boolean)
             ON CONFLICT ("key") DO NOTHING`,
            role.key, role.label, role.isSystem, role.isProtected, role.candidateScope, role.allocationTarget, role.unallocatesOnRoleChange
        );
        const params = [];
        const values = pairs.map((pair) => {
            const base = params.length;
            params.push(pair.roleKey, pair.permissionKey, pair.granted);
            return `($${base + 1}, $${base + 2}, $${base + 3}::boolean)`;
        });
        const inserted = await tx.$queryRawUnsafe(
            `INSERT INTO "access_role_permission" ("role_key", "permission_key", "granted") VALUES ${values.join(", ")}
             ON CONFLICT ("role_key", "permission_key") DO NOTHING
             RETURNING "permission_key"`,
            ...params
        );
        return inserted.map((row) => row.permission_key);
    });
}

// db: a Prisma client (raw queries only; no generated model is used). apply=false is a dry run in a
// READ ONLY transaction: it only reads and reports. apply=true inserts the missing rows in one
// transaction. Returns { seed counts, before, inserted (apply only), after (apply only) }.
export async function seedAccessBaseline(db, { apply = false } = {}) {
    const seed = buildBaselineSeed();
    return db.$transaction(async (tx) => {
        if (!apply) await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await assertTablesExist(tx);
        const before = await compare(tx, seed);
        const result = {
            apply,
            baseline: { roles: seed.roles.length, pairs: seed.pairs.length, keys: PERMISSION_KEYS.length, version: seed.version.version },
            before,
        };
        if (!apply) return result;
        result.inserted = await insertMissing(tx, seed);
        result.after = await compare(tx, seed);
        return result;
    });
}
