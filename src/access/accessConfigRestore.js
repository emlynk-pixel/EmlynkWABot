// Phase 6a (access-notification-audit.md 7.3, 11g blocker 4): restore the access configuration to the code
// baseline or to a recorded revision, through the writer helper (accessConfigWriter.js): one transaction, the
// before-state recorded as a revision, the settings version + 1, an audit row by the OWNER. Used by the
// break-glass script (scripts/accessBreakGlass.js, run by hand only); no route, npm script or deploy hook
// calls it.
//
// The restore REPLACES the five configuration tables wholesale (every user's overrides included; the
// counts are audited), then removes the overrides of the OWNER doing it. It never writes a public."user"
// row: the OWNER rows are only locked (FOR UPDATE) so the target cannot be deactivated or demoted meanwhile.
// Refused (nothing written): the target is not an existing ACTIVE OWNER; the revision is missing or its
// snapshot does not parse; a user would be left on a role the restored configuration does not have.
// apply = false: a dry run in a READ ONLY transaction (same checks, counts only).

import { buildBaselineSeed } from "./accessBaselineSeed.js";
import { parseAccessSnapshot, snapshotAccessConfig, SNAPSHOT_FORMAT } from "./accessSnapshot.js";
import { withAccessConfigWrite } from "./accessConfigWriter.js";
import { RETIRED_ROLES } from "../middleware/requireRole.js";

export { parseAccessSnapshot, snapshotAccessConfig } from "./accessSnapshot.js";

export class AccessRestoreError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "AccessRestoreError";
        this.code = code;
    }
}

const RETIRED = Object.values(RETIRED_ROLES);

// The code baseline as a snapshot (no override, no notification rows: they are not part of the baseline).
export function baselineSnapshot() {
    const seed = buildBaselineSeed();
    return parseAccessSnapshot({
        format: SNAPSHOT_FORMAT,
        roles: seed.roles.map((role) => ({ ...role })),
        pairs: seed.pairs.map((pair) => ({ ...pair })),
        overrides: [],
        notificationTypes: [],
        recipientRules: [],
    });
}

const parseSource = (source) => {
    if (source === "baseline") return { baseline: true };
    const id = source && typeof source === "object" ? String(source.revisionId ?? "") : "";
    if (/^\d{1,18}$/.test(id)) return { revisionId: id };
    throw new AccessRestoreError("INVALID_SOURCE", "The source must be the baseline or a revision id");
};

async function loadTarget(tx, source) {
    if (source.baseline) return baselineSnapshot();
    const rows = await tx.$queryRawUnsafe(`SELECT "snapshot" FROM "access_config_revision" WHERE "id" = $1::bigint`, source.revisionId);
    if (rows.length !== 1) throw new AccessRestoreError("REVISION_NOT_FOUND", "No revision with this id");
    try {
        return parseAccessSnapshot(rows[0].snapshot);
    } catch {
        throw new AccessRestoreError("REVISION_INVALID", "The revision's snapshot is not a valid access configuration");
    }
}

// The checks shared by the dry run and the apply. Returns { target (overrides of the OWNER removed), counts }.
async function plan(tx, source, ownerAdminId, { lock }) {
    const owners = await tx.$queryRawUnsafe(`SELECT "admin_id", "status" FROM "user" WHERE "role" = 'OWNER' ORDER BY "admin_id"${lock ? " FOR UPDATE" : ""}`);
    if (!owners.some((row) => row.admin_id === ownerAdminId && row.status === "ACTIVE")) {
        throw new AccessRestoreError("OWNER_REQUIRED", "The restore must be made by an existing ACTIVE OWNER");
    }
    const snapshot = await loadTarget(tx, source);
    const overrides = snapshot.overrides.filter((row) => row.userId !== ownerAdminId);
    const target = { ...snapshot, overrides };

    const keep = [...new Set([...snapshot.roles.map((role) => role.key), ...RETIRED])];
    const placeholders = keep.map((_, i) => `$${i + 1}`).join(", ");
    const [stranded] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS "n" FROM "user" WHERE "role" NOT IN (${placeholders})`, ...keep);
    if (Number(stranded?.n) > 0) throw new AccessRestoreError("ROLE_MISSING", `${Number(stranded.n)} user(s) would be left on a role the restored configuration does not have`);

    const current = await snapshotAccessConfig(tx);
    const counts = {
        before: { roles: current.roles.length, pairs: current.pairs.length, overrides: current.overrides.length, notificationTypes: current.notificationTypes.length, recipientRules: current.recipientRules.length },
        after: { roles: target.roles.length, pairs: target.pairs.length, overrides: target.overrides.length, notificationTypes: target.notificationTypes.length, recipientRules: target.recipientRules.length },
        ownerOverridesRemoved: snapshot.overrides.length - overrides.length,
    };
    return { target, counts };
}

async function insertRows(tx, table, columns, casts, rows) {
    if (!rows.length) return;
    const params = [];
    const values = rows.map((row) => `(${row.map((value, i) => {
        params.push(value);
        return `$${params.length}${casts[i]}`;
    }).join(", ")})`);
    await tx.$executeRawUnsafe(`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES ${values.join(", ")}`, ...params);
}

async function replaceAll(tx, target) {
    await tx.$executeRawUnsafe(`DELETE FROM "notification_recipient_rule"`);
    await tx.$executeRawUnsafe(`DELETE FROM "notification_type_setting"`);
    await tx.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await tx.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await tx.$executeRawUnsafe(`DELETE FROM "access_role"`);
    await insertRows(tx, "access_role", ["key", "label", "is_system", "is_protected", "candidate_scope", "allocation_target", "unallocates_on_role_change"], ["", "", "::boolean", "::boolean", "", "::boolean", "::boolean"],
        target.roles.map((r) => [r.key, r.label, r.isSystem, r.isProtected, r.candidateScope, r.allocationTarget, r.unallocatesOnRoleChange]));
    await insertRows(tx, "access_role_permission", ["role_key", "permission_key", "granted"], ["", "", "::boolean"], target.pairs.map((p) => [p.roleKey, p.permissionKey, p.granted]));
    await insertRows(tx, "user_permission_override", ["user_id", "permission_key", "effect", "set_by"], ["", "", "", ""], target.overrides.map((o) => [o.userId, o.permissionKey, o.effect, o.setBy]));
    await insertRows(tx, "notification_type_setting", ["type_code", "enabled", "mandatory", "updated_by"], ["", "::boolean", "::boolean", ""], target.notificationTypes.map((t) => [t.typeCode, t.enabled, t.mandatory, t.updatedBy]));
    await insertRows(tx, "notification_recipient_rule", ["type_code", "kind", "subject", "effect", "created_by"], ["", "", "", "", ""], target.recipientRules.map((r) => [r.typeCode, r.kind, r.subject, r.effect, r.createdBy]));
}

// source: "baseline" | { revisionId }. ownerAdminId: the ACTIVE OWNER making the restore (the audit row's
// admin). reason: required text. Returns ids and counts only.
export async function restoreAccessConfig(db, { source, ownerAdminId, reason, apply = false } = {}) {
    const from = parseSource(source);
    if (typeof ownerAdminId !== "string" || !ownerAdminId) throw new AccessRestoreError("OWNER_REQUIRED", "The restore must be made by an existing ACTIVE OWNER");
    if (typeof reason !== "string" || !reason.trim()) throw new AccessRestoreError("REASON_REQUIRED", "A reason is required");

    if (!apply) {
        return db.$transaction(async (tx) => {
            await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
            const [row] = await tx.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version" WHERE "id" = 1`);
            const { counts } = await plan(tx, from, ownerAdminId, { lock: false });
            const versionBefore = row ? Number(row.version) : null;
            return { apply: false, source: from.baseline ? "baseline" : `revision ${from.revisionId}`, ownerAdminId, versionBefore, versionAfter: versionBefore === null ? null : versionBefore + 1, counts };
        });
    }

    const write = await withAccessConfigWrite(db, { actorId: ownerAdminId, reason, kind: "RESTORE" }, async (tx) => {
        const { target, counts } = await plan(tx, from, ownerAdminId, { lock: true });
        await replaceAll(tx, target);
        return { counts, audit: { source: from.baseline ? "baseline" : `revision ${from.revisionId}`, ...counts } };
    });
    return {
        apply: true,
        source: from.baseline ? "baseline" : `revision ${from.revisionId}`,
        ownerAdminId,
        changed: write.changed,
        versionBefore: write.versionBefore,
        versionAfter: write.versionAfter,
        revisionId: write.revisionId,
        counts: write.result.counts,
    };
}
