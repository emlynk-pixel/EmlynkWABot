// Phase 6a (access-notification-audit.md 7.3-7.4, 11g blocker 5): the ONE way a change to the access
// configuration is written. Every writer of the five configuration tables (access_role,
// access_role_permission, user_permission_override, notification_type_setting, notification_recipient_rule)
// goes through withAccessConfigWrite; test/accessMigrationSeed.test.js keeps the list of modules allowed to
// write the access tables.
//
// In ONE transaction:
//   1 SELECT the settings version FOR UPDATE (concurrent writers queue here, one after the other)
//   2 fingerprint the five tables (md5 over their ordered content columns)
//   3 write the before-state as an access_config_revision row (settings_version = the version before)
//   4 run mutate(tx)
//   5 nothing changed (same fingerprint): ROLL BACK everything (no revision, no bump): { changed: false }
//     changed: version + 1, an audit_logs row (when an actor is given), then re-read the version and
//     require exactly before + 1, else UNBUMPED_CHANGE (the whole transaction rolls back)
// A bump changes the (role, version) key of the resolver's role cache, so the next resolve in every process
// reads the new rows (permissionResolver.js reads the version fresh on every request).
//
// actorId: the application user making the change (audit_logs.admin_id references public."user"). Without
// one (a maintenance script or the resolver's re-seed hook) no audit_logs row is written; the revision row
// records `system:<kind>` as created_by.

import { randomUUID } from "node:crypto";

import { snapshotAccessConfig } from "./accessSnapshot.js";

// Same row id as accessBaselineSeed.js ACCESS_SETTINGS_ROW_ID (not imported: the seed imports this module).
const VERSION_ROW_ID = 1;
const MAX_REASON_LENGTH = 500;

export class AccessConfigWriteError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "AccessConfigWriteError";
        this.code = code;
    }
}

// Thrown inside the transaction to roll back a write that changed nothing; never escapes this module.
class NoChange extends Error {
    constructor(result) {
        super("no change");
        this.result = result;
    }
}

const FINGERPRINT_SQL = `SELECT md5(concat_ws('|',
    (SELECT coalesce(string_agg(concat_ws(',', "key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change"), ';' ORDER BY "key"), '') FROM "access_role"),
    (SELECT coalesce(string_agg(concat_ws(',', "role_key", "permission_key", "granted"), ';' ORDER BY "role_key", "permission_key"), '') FROM "access_role_permission"),
    (SELECT coalesce(string_agg(concat_ws(',', "user_id", "permission_key", "effect", "set_by"), ';' ORDER BY "user_id", "permission_key"), '') FROM "user_permission_override"),
    (SELECT coalesce(string_agg(concat_ws(',', "type_code", "enabled", "mandatory", coalesce("updated_by", '')), ';' ORDER BY "type_code"), '') FROM "notification_type_setting"),
    (SELECT coalesce(string_agg(concat_ws(',', "type_code", "kind", "subject", "effect", coalesce("created_by", '')), ';' ORDER BY "type_code", "kind", "subject"), '') FROM "notification_recipient_rule")
)) AS "fingerprint"`;

export async function accessConfigFingerprint(tx) {
    const [row] = await tx.$queryRawUnsafe(FINGERPRINT_SQL);
    return row.fingerprint;
}

const parseVersion = (value) => {
    const version = typeof value === "bigint" ? Number(value) : Number(value);
    return Number.isSafeInteger(version) && version >= 0 ? version : null;
};

async function lockVersion(tx) {
    const rows = await tx.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint FOR UPDATE`, VERSION_ROW_ID);
    const version = rows.length === 1 ? parseVersion(rows[0].version) : null;
    if (version === null) throw new AccessConfigWriteError("VERSION_ROW_MISSING", "The access settings version row is missing or unreadable; nothing was written");
    return version;
}

const KIND = /^[A-Z][A-Z_]{0,30}$/;

// mutate(tx, { versionBefore, revisionId }) -> any value (returned as `result`). It may return
// { audit: { ...counts } } to have the counts written to the audit row (new_value, JSON).
// Returns { changed, versionBefore, versionAfter, revisionId (null when nothing changed), result }.
export async function withAccessConfigWrite(db, { actorId = null, reason = null, kind } = {}, mutate) {
    if (typeof kind !== "string" || !KIND.test(kind)) throw new AccessConfigWriteError("INVALID_KIND", "A write kind (upper-case) is required");
    if (typeof mutate !== "function") throw new AccessConfigWriteError("INVALID_MUTATE", "A mutate function is required");
    if (actorId !== null && (typeof actorId !== "string" || !actorId)) throw new AccessConfigWriteError("INVALID_ACTOR", "The actor must be a user id");
    const note = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, MAX_REASON_LENGTH) : null;
    let versionBefore = null;
    try {
        return await db.$transaction(async (tx) => {
            versionBefore = await lockVersion(tx);
            const before = await accessConfigFingerprint(tx);
            const snapshot = await snapshotAccessConfig(tx);
            const [revision] = await tx.$queryRawUnsafe(
                `INSERT INTO "access_config_revision" ("settings_version", "snapshot", "reason", "created_by") VALUES ($1::bigint, $2::jsonb, $3, $4) RETURNING "id"`,
                versionBefore, JSON.stringify(snapshot), note, actorId ?? `system:${kind.toLowerCase()}`
            );
            const revisionId = String(revision.id);
            const result = await mutate(tx, { versionBefore, revisionId });
            if (await accessConfigFingerprint(tx) === before) throw new NoChange(result);

            await tx.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = "version" + 1, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = $1::smallint`, VERSION_ROW_ID);
            const versionAfter = versionBefore + 1;
            if (actorId !== null) {
                const audit = result && typeof result === "object" && result.audit && typeof result.audit === "object" ? JSON.stringify(result.audit) : null;
                await tx.$executeRawUnsafe(
                    `INSERT INTO "audit_logs" ("audit_id", "admin_id", "action", "previous_status", "new_status", "reason", "new_value") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    randomUUID(), actorId, `ACCESS_CONFIG_${kind}`, `v${versionBefore}`, `v${versionAfter}`, note, audit
                );
            }
            const [check] = await tx.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version" WHERE "id" = $1::smallint`, VERSION_ROW_ID);
            if (parseVersion(check?.version) !== versionAfter) throw new AccessConfigWriteError("UNBUMPED_CHANGE", "The access configuration changed but the settings version was not bumped by exactly 1; nothing was written");
            return { changed: true, versionBefore, versionAfter, revisionId, result };
        }, { maxWait: 10_000, timeout: 30_000 });
    } catch (error) {
        if (error instanceof NoChange) return { changed: false, versionBefore, versionAfter: versionBefore, revisionId: null, result: error.result };
        throw error;
    }
}
