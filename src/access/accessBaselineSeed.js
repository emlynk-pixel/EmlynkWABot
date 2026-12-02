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
// permissionResolver.js) and the seed's read-only dry run (the enforcement preflight); it never applies the
// seed or runs insertMissingRolePairs (D5).
//
// Phase 6a (11g blocker 5), the version split for both writers here:
//   version 0, or no version row and no revision ever written: the insert-only path as before, with an
//     in-transaction assertion that the inserts changed nothing a resolver would see (no pair or role row
//     that differed from the baseline, and no row outside the baseline, appeared or changed; the version
//     stayed 0). Inserting a baseline value where the baseline state already falls back to that same value
//     is not a change, so no bump. Anything else throws UNBUMPED_CHANGE and rolls back.
//   version > 0: the same inserts go through the writer helper (accessConfigWriter.js): a revision, the
//     version + 1 and an audit row (with an actor) when anything was inserted; nothing written otherwise.
//   no version row but revisions exist: version 0 is re-inserted only if the configuration then equals the
//     baseline exactly; otherwise refused (VERSION_ROW_MISSING), since re-inserting version 0 would make
//     removed access look like the baseline (use the break-glass restore, scripts/accessBreakGlass.js).

import { PERMISSION_KEYS, isPermissionKey } from "./permissionCatalog.js";
import { BASELINE_ROLES, BASELINE_ROLE_ATTRIBUTES, BASELINE_ROLE_PERMISSIONS, BASELINE_UNALLOCATING_ROLES } from "./permissionBaseline.js";
import { withAccessConfigWrite } from "./accessConfigWriter.js";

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
// `reseedMissingPairs` hook uses it, in tests on PGlite. Phase 6a: version 0 as before (asserted to change
// nothing visible), version > 0 through the writer helper (a revision and the version + 1 when a row is
// inserted). actorId: optional (audit row only with an actor).
export async function insertMissingRolePairs(db, roleKey, permissionKeys, { actorId = null, reason = null } = {}) {
    const seed = buildBaselineSeed();
    const role = seed.roles.find((candidate) => candidate.key === roleKey);
    if (!role) throw new AccessSeedError("NOT_A_SYSTEM_ROLE", "Only a built-in role is re-seeded from the baseline");
    const wanted = new Set(permissionKeys);
    const pairs = seed.pairs.filter((pair) => pair.roleKey === roleKey && wanted.has(pair.permissionKey));
    if (!pairs.length) return [];
    const atBaseline = await db.$transaction(async (tx) => {
        const version = await lockVersionRow(tx);
        if (version !== null && version !== ACCESS_SETTINGS_BASELINE_VERSION) return { changedState: true };
        const before = await compare(tx, seed);
        const inserted = await insertRolePairs(tx, role, pairs);
        const after = await compare(tx, seed);
        assertNothingVisibleChanged(before, after);
        if (version === null) await assertVersionZeroIsTrue(tx, after);
        return { inserted };
    });
    if (!atBaseline.changedState) return atBaseline.inserted;
    const write = await withAccessConfigWrite(db, { actorId, reason: reason ?? "Missing baseline pairs re-inserted", kind: "BASELINE_RESEED" }, async (tx) => {
        const inserted = await insertRolePairs(tx, role, pairs);
        return { inserted, audit: { role: roleKey, pairsInserted: inserted.length } };
    });
    return write.changed ? write.result.inserted : [];
}

// The settings version, its row locked (null when there is no row).
async function lockVersionRow(tx) {
    const rows = await tx.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint FOR UPDATE`, ACCESS_SETTINGS_ROW_ID);
    if (!rows.length) return null;
    const version = Number(rows[0].version);
    if (!Number.isSafeInteger(version) || version < 0) throw new AccessSeedError("VERSION_UNREADABLE", "The access settings version is unreadable; nothing was written");
    return version;
}

// No version row: version 0 may come back only where it tells the truth. Without any revision (a never-changed
// install) as before; with revisions (changes were saved once), only if after the inserts the configuration
// equals the baseline exactly (every pair and role row as the baseline, no other role or pair, no override).
// Called after the inserts, inside the transaction: a refusal rolls them back.
async function assertVersionZeroIsTrue(tx, after) {
    const [row] = await tx.$queryRawUnsafe(`SELECT EXISTS (SELECT 1 FROM "access_config_revision") AS "history", (SELECT count(*)::int FROM "user_permission_override") AS "overrides"`);
    if (row?.history !== true) return;
    const equalsBaseline = after.otherRoles === 0 && after.otherPairs === 0 && Number(row.overrides) === 0
        && Object.values(after.byRole).every((role) => role.roleRowPresent && !role.roleRowDifferent && role.pairsMissing === 0 && role.pairsDifferent === 0);
    if (!equalsBaseline) {
        throw new AccessSeedError("VERSION_ROW_MISSING", "The access settings version row is missing but access changes were saved; nothing was written (use the break-glass restore)");
    }
}

// The baseline-state inserts must leave everything a resolver sees unchanged.
function assertNothingVisibleChanged(before, after) {
    const same = before.otherRoles === after.otherRoles
        && before.otherPairs === after.otherPairs
        && Object.keys(before.byRole).every((role) => before.byRole[role].pairsDifferent === after.byRole[role].pairsDifferent
            && before.byRole[role].roleRowDifferent === after.byRole[role].roleRowDifferent)
        && (before.versionRowPresent ? after.version === before.version : !after.versionRowPresent || after.version === ACCESS_SETTINGS_BASELINE_VERSION);
    if (!same) throw new AccessSeedError("UNBUMPED_CHANGE", "The baseline seed would change permissions without bumping the settings version; nothing was written");
}

async function insertRolePairs(tx, role, pairs) {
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
}

// db: a Prisma client (raw queries only; no generated model is used). apply=false is a dry run in a
// READ ONLY transaction: it only reads and reports. apply=true inserts the missing rows in one
// transaction. Returns { seed counts, before, inserted (apply only), after (apply only) }; at version > 0
// also `write` ({ changed, versionBefore, versionAfter, revisionId }, the writer helper's outcome).
// actorId / reason: for the audit row of a version > 0 write (optional).
export async function seedAccessBaseline(db, { apply = false, actorId = null, reason = null } = {}) {
    const seed = buildBaselineSeed();
    const header = (before) => ({
        apply,
        baseline: { roles: seed.roles.length, pairs: seed.pairs.length, keys: PERMISSION_KEYS.length, version: seed.version.version },
        before,
    });
    const atBaseline = await db.$transaction(async (tx) => {
        if (!apply) await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await assertTablesExist(tx);
        if (!apply) return header(await compare(tx, seed));
        const version = await lockVersionRow(tx);
        if (version !== null && version !== ACCESS_SETTINGS_BASELINE_VERSION) return { changedState: true };
        const result = header(await compare(tx, seed));
        result.inserted = await insertMissing(tx, seed);
        result.after = await compare(tx, seed);
        assertNothingVisibleChanged(result.before, result.after);
        if (version === null) await assertVersionZeroIsTrue(tx, result.after);
        return result;
    });
    if (!atBaseline.changedState) return atBaseline;

    // Changed state: the same inserts through the writer helper (bumped and recorded when anything was inserted).
    let result = null;
    const write = await withAccessConfigWrite(db, { actorId, reason: reason ?? "Missing baseline rows re-inserted", kind: "BASELINE_SEED" }, async (tx) => {
        result = header(await compare(tx, seed));
        result.inserted = await insertMissing(tx, seed);
        result.after = await compare(tx, seed);
        return { audit: { rolesInserted: result.inserted.rolesInserted.length, pairsInserted: result.inserted.pairsInserted } };
    });
    if (write.changed) result.after.version = write.versionAfter;
    result.write = { changed: write.changed, versionBefore: write.versionBefore, versionAfter: write.versionAfter, revisionId: write.revisionId };
    return result;
}
