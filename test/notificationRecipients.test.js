// Phase 9 (access-notification-audit.md 3, 3a, 4.3, 7.1, 7.4): notification recipients from the stored rules or the
// code baseline. Security rules and recipient parity only. PGlite only (no real database, .env never read).
//
// "Old path": the pre-Phase-9 notifyAll algorithm (resolveRecipients + isRecipientOf over the specs as the producers
// build them, notificationRecipients.js, unchanged). "New path": notifyAll as it is now (the stored rules applied).
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createApp } from "../src/createApp.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { setPermissionRuntimeProvider } from "../src/middleware/permissionGateRegistry.js";
import { seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { snapshotAccessConfig } from "../src/access/accessSnapshot.js";
import { ROUTE_GROUP_IDS } from "../src/access/routeGroups.js";
import { ADMIN_ROUTE_PERMISSIONS } from "../src/access/routePermissions.js";
import { establishPermissionRuntime } from "../src/access/permissionEnforcement.js";
import { AccessManagementError, updateNotificationRecipients } from "../src/access/accessManagement.js";
import { NOTIFICATION_TYPES, RECIPIENT_KIND, notificationTypeOf } from "../src/access/notificationCatalog.js";
import { NOTIFICATION_RULES_SQL, createNotificationRecipientRules, resetNotificationRecipientRules } from "../src/access/notificationRecipientRules.js";
import { ROLES } from "../src/middleware/requireRole.js";
import { AUDIENCE, isRecipientOf, resolveRecipients } from "../src/services/notificationRecipients.js";
import { notify, notifyAll } from "../src/services/notificationService.js";
import {
    NOTIFICATION_TYPE, notifyAgentsMissingCountry, notifyCandidatesAllocated, notifyCandidatesCancelled, notifyFormLinkFailed, notifyNeedAttention,
    notifyRoleUpdated, notifySheetSyncFailed, notifySystemAlert, resetSystemAlertMemory,
} from "../src/services/notificationEvents.js";
import { ADMIN_AUDIENCE, E8_STAFF_ROLES, SCAN_RULES, runNotificationScan } from "../src/services/notificationScanService.js";

const quiet = () => {
    const lines = [];
    return { lines, warn: (message, fields) => lines.push({ message, fields }), info: () => {}, error: () => {}, log: () => {} };
};
const ENFORCE_ALL = { PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: ROUTE_GROUP_IDS.join(",") };
const WRITES_ON = { ...ENFORCE_ALL, ACCESS_MGMT_WRITES_ENABLED: "true" };
const A = "/api/admin/settings/access";
const N = `${A}/notifications`;
const INSUFFICIENT = '{"message":"Insufficient permissions"}';

const user = (adminId, role, n, status = "ACTIVE") => ({ adminId, role, name: adminId, email: `${adminId}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status });
const USERS = [
    user("u-owner", "OWNER", 1), user("u-owner-off", "OWNER", 2, "INACTIVE"),
    user("u-admin", "ADMIN", 3), user("u-admin2", "ADMIN", 4), user("u-admin-off", "ADMIN", 5, "INACTIVE"),
    user("u-lead", "TEAM_LEAD", 6), user("u-ann", "ANALYST", 7), user("u-ben", "ANALYST", 8),
    user("u-desk", "REGISTRATION_DESK", 9), user("u-jobs", "JOB_HANDLER", 10), user("u-manager", "MANAGER", 11),
];
const ROLE_OF = Object.fromEntries(USERS.map((u) => [u.adminId, u.role]));
const SIX = Object.values(ROLES);

// One spec per catalog type, built exactly as its producer builds it (the producers' own constants).
const T = NOTIFICATION_TYPE;
const base = (type, extra) => ({ type, title: `title ${type}`, message: `message ${type}`, dedupeKey: `${type}:k`, ...extra });
const TEAM_LEADS = [ROLES.TEAM_LEAD]; // notificationScanService.js (not exported)
const PRODUCER_SPECS = [
    base(T.A1, { userIds: ["u-ann"], requireRoles: [ROLES.ANALYST], candidateId: "PP1" }),
    base(T.A1, { dedupeKey: "A1:lead", userIds: ["u-lead"], requireRoles: [ROLES.ANALYST] }), // a Team Lead receiving candidates: nothing
    base(T.A2, { userIds: ["u-ann"], requireRoles: [ROLES.ANALYST] }),
    base(T.A3, { userIds: ["u-ben"], requireRoles: [ROLES.ANALYST] }),
    base(T.A4, { userIds: ["u-ann"], requireRoles: [ROLES.ANALYST], candidateId: "PP1" }),
    base(T.A5, { userIds: ["u-ben"], requireRoles: [ROLES.ANALYST], candidateId: "PP1", jobId: "00000000-0000-4000-8000-000000000001" }),
    base(T.B1, { userIds: ["u-desk"], requireRoles: [ROLES.REGISTRATION_DESK] }),
    base(T.B2, { userIds: ["u-desk"] }),
    base(T.C1, { roles: AUDIENCE.JOB_HANDLERS, jobId: "00000000-0000-4000-8000-000000000002" }),
    base(T.C2, { roles: AUDIENCE.JOB_HANDLERS }),
    base(T.C3, { userIds: ["u-jobs"], requireRoles: [ROLES.JOB_HANDLER] }),
    base(T.D1, { roles: TEAM_LEADS }),
    base(T.D2, { roles: TEAM_LEADS }),
    base(T.D3, { roles: TEAM_LEADS }),
    base(T.D4, { userIds: ["u-lead"], requireRoles: [ROLES.TEAM_LEAD] }),
    base(T.E1, { roles: AUDIENCE.ADMIN_TEAM, excludeUserIds: ["u-admin"], candidateId: "PP1" }),
    base(T.E2, { roles: AUDIENCE.ADMIN_TEAM, excludeUserIds: ["u-lead"] }),
    base(T.E3, { roles: ADMIN_AUDIENCE }),
    base(T.E4, { roles: ADMIN_AUDIENCE }),
    base(T.E5, { roles: ADMIN_AUDIENCE }),
    base(T.E6, { roles: ADMIN_AUDIENCE }),
    base(T.E7, { roles: ADMIN_AUDIENCE }),
    base(T.E8, { roles: ADMIN_AUDIENCE }),
    base(T.E9, { roles: AUDIENCE.SHEET_SYNC_STAFF }),
    base(T.E10, { roles: AUDIENCE.ADMIN_TEAM }),
    base(T.F1, { roles: AUDIENCE.OWNERS }),
    base(T.F2, { roles: AUDIENCE.OWNERS }),
];
const specOf = (type) => PRODUCER_SPECS.find((spec) => spec.type === type);

let database;
let prisma;
let bare; // a database without the access migration (production today)
let server;
let base_;
let auditSince = new Date(0);
let current = null;

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    bare = await createTestDatabase({ upTo: "20261127120000_notification_entity_ids" });
    for (const row of USERS) {
        await prisma.user.create({ data: row });
        await bare.prisma.user.create({ data: row });
    }
    setPermissionRuntimeProvider(() => current, { replace: true });
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") ?? "" }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user || req.user.status !== "ACTIVE") return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const permissionGate = (req, res, next) => (current?.gate ? current.gate(req, res, next) : next());
    const app = createApp({
        adminApiRouter: createAdminRouter({ db: prisma, bucket: {}, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit, permissionGate }),
        authRouter: createAuthRouter({ db: prisma, verifyAccessToken: async () => null, apiLimiter: noRateLimit }),
        permissionShadow: null,
    });
    server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    base_ = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    server?.close();
    await database?.close();
    await bare?.close();
});

const runtimeWith = async (env) => {
    const runtime = await establishPermissionRuntime({ env, db: prisma, logger: quiet(), startPreflight: false, notify: async () => ({}) });
    if (runtime.config.mode === "enforce" && !runtime.control.closed()) await runtime.preflight.run();
    return runtime;
};

beforeEach(async () => {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "fault" ON "audit_logs"`);
    for (const table of ["notification", "notification_recipient_rule", "notification_type_setting", "user_permission_override", "access_role_permission", "access_config_revision", "access_settings_version"]) {
        await prisma.$executeRawUnsafe(`DELETE FROM "${table}"`);
    }
    await bare.prisma.notification.deleteMany();
    auditSince = (await prisma.$queryRawUnsafe(`SELECT clock_timestamp() AS "at"`))[0].at;
    for (const u of USERS) await prisma.user.update({ where: { adminId: u.adminId }, data: { status: u.status, role: u.role } });
    await seedAccessBaseline(prisma, { apply: true });
    resetNotificationRecipientRules({ logger: quiet() });
    resetSystemAlertMemory();
    current = await runtimeWith(WRITES_ON);
});

// ---------------------------------------------------------------- helpers

const FIELDS = { recipientId: true, type: true, title: true, message: true, dedupeKey: true, candidateId: true, jobId: true };
const order = (rows) => [...rows].sort((a, b) => `${a.recipientId}|${a.type}|${a.dedupeKey}`.localeCompare(`${b.recipientId}|${b.type}|${b.dedupeKey}`));

// The old path, computed without writing (the pre-Phase-9 notifyAll algorithm).
async function legacyRows(db, specs) {
    const users = await resolveRecipients(db, { roles: specs.flatMap((spec) => spec.roles ?? []), userIds: specs.flatMap((spec) => spec.userIds ?? []) });
    const rows = [];
    for (const spec of specs) {
        for (const u of users) {
            if (!isRecipientOf(u, spec)) continue;
            rows.push({ recipientId: u.adminId, type: spec.type, title: spec.title ?? null, message: spec.message ?? null, dedupeKey: spec.dedupeKey, candidateId: spec.candidateId ?? null, jobId: spec.jobId ?? null });
        }
    }
    return order(rows);
}

// The new path: notifyAll writes, the rows are read back.
async function newRows(db, specs) {
    await db.notification.deleteMany();
    await notifyAll(db, specs);
    return order(await db.notification.findMany({ select: FIELDS }));
}

const recipientsOf = (rows, type) => [...new Set(rows.filter((row) => row.type === type).map((row) => row.recipientId))].sort();
const usersOfRoles = (roles) => USERS.filter((u) => u.status === "ACTIVE" && roles.includes(u.role)).map((u) => u.adminId).sort();

const call = async (adminId, method, path, body) => {
    const response = await fetch(`${base_}${path}`, {
        method,
        headers: { "x-test-user": adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
};
const patch = (adminId, typeCode, roles, expectedVersion = 0, extra = {}) => call(adminId, "PATCH", `${N}/${typeCode}/recipients`, { expectedVersion, roles, ...extra });

const version = async () => Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version);
const revisionCount = async () => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "access_config_revision"`))[0].n);
const audits = () => prisma.$queryRawUnsafe(`SELECT "admin_id", "action", "previous_status", "new_status", "reason", "new_value" FROM "audit_logs" WHERE "action" LIKE 'ACCESS_CONFIG_%' AND "created_date" >= $1 ORDER BY "created_date"`, auditSince);
const fingerprint = async () => JSON.stringify(await snapshotAccessConfig(prisma));
async function assertNothingWritten(run) {
    const before_ = { config: await fingerprint(), version: await version(), revisions: await revisionCount(), audits: (await audits()).length };
    const result = await run();
    assert.deepEqual({ config: await fingerprint(), version: await version(), revisions: await revisionCount(), audits: (await audits()).length }, before_, "nothing written");
    return result;
}

const E3_WITHOUT_LEAD_WITH_JOBS = ["OWNER", "ADMIN", "JOB_HANDLER"];

// The states with no change to any notification type: rows must equal the old path exactly.
const BASELINE_STATES = {
    "BASELINE (version 0)": async () => {},
    "UNDETERMINED (version row missing, tables readable)": async () => prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`),
    "CHANGED (version 7, no notification type configured)": async () => prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 7`),
};

// ---------------------------------------------------------------- catalog

describe("catalog: the code baseline equals today's producers", () => {
    test("every NOTIFICATION_TYPE is in the catalog once; codes match; F1 / F2 and every PERSONAL type are fixed", () => {
        assert.deepEqual(NOTIFICATION_TYPES.map((t) => t.typeCode).sort(), Object.values(NOTIFICATION_TYPE).sort());
        for (const entry of NOTIFICATION_TYPES) assert.equal(NOTIFICATION_TYPE[entry.code], entry.typeCode);
        for (const code of ["F1", "F2"]) assert.deepEqual([notificationTypeOf(T[code]).controllable, notificationTypeOf(T[code]).mandatory, notificationTypeOf(T[code]).baselineRoles], [false, true, ["OWNER"]]);
        for (const entry of NOTIFICATION_TYPES.filter((t) => t.kind === RECIPIENT_KIND.PERSONAL)) assert.equal(entry.controllable, false, entry.code);
        assert.deepEqual(NOTIFICATION_TYPES.filter((t) => t.controllable).map((t) => t.code), ["C1", "C2", "D1", "D2", "D3", "E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9", "E10"]);
        assert.deepEqual(NOTIFICATION_TYPES.filter((t) => t.mandatory).map((t) => t.code), ["A1", "A3", "A5", "B2", "C3", "D4", "E9", "F1", "F2"]);
    });

    test("baselineRoles equal the roles each producer passes (ROLES types) or its requireRoles (PERSONAL types)", () => {
        for (const entry of NOTIFICATION_TYPES) {
            const spec = specOf(entry.typeCode);
            const expected = entry.kind === RECIPIENT_KIND.ROLES ? spec.roles : (spec.requireRoles ?? []);
            assert.deepEqual([...entry.baselineRoles].sort(), [...expected].sort(), entry.code);
        }
        assert.deepEqual([...AUDIENCE.ADMIN_TEAM].sort(), ["ADMIN", "OWNER", "TEAM_LEAD"]);
        assert.deepEqual([...ADMIN_AUDIENCE].sort(), ["ADMIN", "OWNER", "TEAM_LEAD"]);
        assert.deepEqual([...E8_STAFF_ROLES].sort(), ["ANALYST", "REGISTRATION_DESK"], "E8 is ABOUT these staff, sent to the Admin audience");
    });
});

// ---------------------------------------------------------------- parity at baseline

describe("parity at baseline: every type, every role, old path = new path", () => {
    test("the specs pass through untouched (the same array) in every baseline state and with the tables absent", async () => {
        const rules = createNotificationRecipientRules({ logger: quiet() });
        assert.equal(await rules.apply(bare.prisma, PRODUCER_SPECS), PRODUCER_SPECS, "NOT_INSTALLED");
        for (const [name, setUp] of Object.entries(BASELINE_STATES)) {
            await setUp();
            const fresh = createNotificationRecipientRules({ logger: quiet() });
            assert.equal(await fresh.apply(prisma, PRODUCER_SPECS), PRODUCER_SPECS, name);
            for (const spec of PRODUCER_SPECS) assert.equal((await fresh.apply(prisma, [spec]))[0], spec, `${name} ${spec.type}`);
        }
    });

    test("rows (recipient, type, title, message, dedupe key, ids) equal the old path, per type and all together; all six roles covered", async () => {
        const check = async (db, name) => {
            const all = await newRows(db, PRODUCER_SPECS);
            assert.deepEqual(all, await legacyRows(db, PRODUCER_SPECS), `${name}: all types`);
            for (const spec of PRODUCER_SPECS) assert.deepEqual(await newRows(db, [spec]), await legacyRows(db, [spec]), `${name}: ${spec.type} ${spec.dedupeKey}`);
            const roles = new Set(all.map((row) => ROLE_OF[row.recipientId]));
            assert.deepEqual([...roles].sort(), [...SIX].sort(), `${name}: every role receives something`);
            assert.ok(!all.some((row) => ["u-owner-off", "u-admin-off", "u-manager"].includes(row.recipientId)), "never an INACTIVE or retired-role user");
        };
        await check(bare.prisma, "NOT_INSTALLED (tables absent)");
        for (const [name, setUp] of Object.entries(BASELINE_STATES)) {
            await setUp();
            resetNotificationRecipientRules({ logger: quiet() });
            await check(prisma, name);
        }
    });

    test("the real producers write the same rows as with the tables absent, and the audiences of today", async () => {
        const run = async (db) => {
            await db.notification.deleteMany();
            resetSystemAlertMemory();
            const at = new Date("2026-11-30T10:00:00.000Z");
            await notifyCandidatesAllocated(db, { counts: [{ analystId: "u-ann", count: 2 }, { analystId: "u-lead", count: 1 }], batchId: "b1" });
            await notifyRoleUpdated(db, { userId: "u-desk", previousRole: "REGISTRATION_DESK", newRole: "ANALYST", eventId: "e1" });
            await notifyAgentsMissingCountry(db, [{ agentId: "ag1", name: "Agent" }]);
            await notifyCandidatesCancelled(db, { actorId: "u-admin", actorName: "Ada", passportIds: ["PP1"], at });
            await notifyNeedAttention(db, { followUpId: "f1", passportId: "PP1", actorId: "u-lead" });
            await notifySheetSyncFailed(db, { eventKey: "run:1" });
            await notifyFormLinkFailed(db, { now: at });
            await notifySystemAlert(db, { issue: "DATABASE_ERROR", now: at });
            return order(await db.notification.findMany({ select: FIELDS }));
        };
        const reference = await run(bare.prisma);
        const expect = {
            [T.A1]: ["u-ann"], [T.B2]: ["u-desk"], [T.C2]: usersOfRoles(["JOB_HANDLER"]),
            [T.E1]: usersOfRoles(["OWNER", "ADMIN", "TEAM_LEAD"]).filter((id) => id !== "u-admin"),
            [T.E2]: usersOfRoles(["OWNER", "ADMIN", "TEAM_LEAD"]).filter((id) => id !== "u-lead"),
            [T.E9]: usersOfRoles(["ADMIN", "TEAM_LEAD"]), [T.F1]: ["u-owner"], [T.E10]: usersOfRoles(["OWNER", "ADMIN", "TEAM_LEAD"]), [T.F2]: ["u-owner"],
        };
        for (const [type, ids] of Object.entries(expect)) assert.deepEqual(recipientsOf(reference, type), ids, type);
        for (const [name, setUp] of Object.entries(BASELINE_STATES)) {
            await setUp();
            resetNotificationRecipientRules({ logger: quiet() });
            assert.deepEqual(await run(prisma), reference, name);
        }
    });

    test("the scheduled scan (D1, E3) writes the same rows with the tables absent and at baseline", async () => {
        const now = new Date("2026-11-30T13:30:00.000Z"); // 19:00 Asia/Colombo
        const scan = async (db) => {
            await db.notification.deleteMany();
            await db.candidate.deleteMany();
            await db.candidate.create({ data: { passportId: "PS000001", uniqueId: "9901", firstName: "N", otherName: "P", createdDate: new Date("2026-11-30T05:00:00.000Z") } });
            await runNotificationScan(db, { now, log: quiet(), rules: SCAN_RULES.filter((rule) => ["D1", "E3"].includes(rule.code)) });
            return order(await db.notification.findMany({ select: FIELDS }));
        };
        const reference = await scan(bare.prisma);
        assert.deepEqual(recipientsOf(reference, T.D1), ["u-lead"]);
        assert.deepEqual(recipientsOf(reference, T.E3), usersOfRoles(["OWNER", "ADMIN", "TEAM_LEAD"]));
        assert.deepEqual(await scan(prisma), reference);
        await bare.prisma.candidate.deleteMany();
        await prisma.candidate.deleteMany();
    });
});

// ---------------------------------------------------------------- a changed rule

describe("a changed rule changes exactly that type, after the bump", () => {
    test("E3 changed: only E3's recipients change, at once (version-keyed cache), in and out of a transaction; every other type stays the old path", async () => {
        assert.deepEqual(await newRows(prisma, PRODUCER_SPECS), await legacyRows(prisma, PRODUCER_SPECS), "v0 read and cached");
        const saved = await patch("u-owner", T.E3, ["OWNER", "ADMIN", "JOB_HANDLER"], 0, { reason: "test" });
        assert.equal(saved.status, 200, saved.text);
        assert.deepEqual(saved.body, { changed: true, settingsVersion: 1, changes: { typeCode: T.E3, before: ["OWNER", "ADMIN", "TEAM_LEAD"], after: E3_WITHOUT_LEAD_WITH_JOBS, added: ["JOB_HANDLER"], removed: ["TEAM_LEAD"] } });

        const rows = await newRows(prisma, PRODUCER_SPECS);
        assert.deepEqual(recipientsOf(rows, T.E3), usersOfRoles(E3_WITHOUT_LEAD_WITH_JOBS));
        const others = PRODUCER_SPECS.filter((spec) => spec.type !== T.E3);
        assert.deepEqual(rows.filter((row) => row.type !== T.E3), await legacyRows(prisma, others), "no other type changed");
        const e3 = rows.filter((row) => row.type === T.E3);
        assert.deepEqual(e3.map((row) => row.dedupeKey), e3.map(() => specOf(T.E3).dedupeKey), "same dedupe key");

        await prisma.notification.deleteMany();
        await prisma.$transaction(async (tx) => {
            await notify(tx, specOf(T.E3));
            await tx.$executeRawUnsafe(`SELECT 1`);
        });
        assert.deepEqual(recipientsOf(await prisma.notification.findMany({ select: FIELDS }), T.E3), usersOfRoles(E3_WITHOUT_LEAD_WITH_JOBS), "a transaction client too");

        const second = await patch("u-admin", T.E3, ["OWNER", "ADMIN", "JOB_HANDLER", "ANALYST"], 1);
        assert.equal(second.status, 200, second.text);
        assert.deepEqual(recipientsOf(await newRows(prisma, [specOf(T.E3)]), T.E3), usersOfRoles(["OWNER", "ADMIN", "JOB_HANDLER", "ANALYST"]), "the next bump is seen at once too");
    });

    test("E1 keeps leaving out the acting user under a changed rule", async () => {
        assert.equal((await patch("u-owner", T.E1, ["OWNER", "ADMIN"])).status, 200);
        assert.deepEqual(recipientsOf(await newRows(prisma, [specOf(T.E1)]), T.E1), ["u-admin2", "u-owner"]);
    });
});

// ---------------------------------------------------------------- fail closed

describe("undetermined or unreadable never adds recipients from the code baseline", () => {
    const configureE3 = async () => assert.equal((await patch("u-owner", T.E3, E3_WITHOUT_LEAD_WITH_JOBS)).status, 200);

    test("version row missing (UNDETERMINED), rules readable: the stored rule still applies; the Team Lead removed is not added back", async () => {
        await configureE3();
        await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
        resetNotificationRecipientRules({ logger: quiet() });
        assert.deepEqual(recipientsOf(await newRows(prisma, [specOf(T.E3)]), T.E3), usersOfRoles(E3_WITHOUT_LEAD_WITH_JOBS));
        resetNotificationRecipientRules({ logger: quiet() });
        await prisma.$executeRawUnsafe(`INSERT INTO "access_settings_version" ("id", "version") VALUES (1, 0)`); // a regressed / restored-backup version
        assert.deepEqual(recipientsOf(await newRows(prisma, [specOf(T.E3)]), T.E3), usersOfRoles(E3_WITHOUT_LEAD_WITH_JOBS), "a stored rule wins at version 0 too");
    });

    test("rules table unreadable (a partial schema, UNDETERMINED): non-mandatory types go to nobody, mandatory keep only their baseline, fixed and personal unchanged", async () => {
        await configureE3();
        const logger = quiet();
        resetNotificationRecipientRules({ logger });
        await prisma.$executeRawUnsafe(`ALTER TABLE "notification_recipient_rule" RENAME TO "notification_recipient_rule_moved"`);
        try {
            const rows = await newRows(prisma, PRODUCER_SPECS);
            for (const code of ["C1", "C2", "D1", "D2", "D3", "E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E10"]) assert.deepEqual(recipientsOf(rows, T[code]), [], code);
            assert.deepEqual(recipientsOf(rows, T.E9), usersOfRoles(["ADMIN", "TEAM_LEAD"]), "E9 mandatory: its baseline only");
            const untouched = PRODUCER_SPECS.filter((spec) => !notificationTypeOf(spec.type).controllable);
            assert.deepEqual(rows.filter((row) => !notificationTypeOf(row.type).controllable), await legacyRows(prisma, untouched), "fixed and personal: the old path");
            assert.ok(logger.lines.some((line) => /nobody/.test(line.message)), "logged");
            assert.ok(!JSON.stringify(logger.lines).includes("u-"), "no user ids in the log");
        } finally {
            await prisma.$executeRawUnsafe(`ALTER TABLE "notification_recipient_rule_moved" RENAME TO "notification_recipient_rule"`);
        }
    });

    test("CHANGED and the rules query fails: no last good copy -> nobody (E3) / baseline (E9); a last good copy of the same version is used; BASELINE may use the code", async () => {
        await configureE3();
        let failRules = false;
        const db = {
            $queryRawUnsafe: (sql, ...params) => (failRules && sql === NOTIFICATION_RULES_SQL ? Promise.reject(new Error("rules down")) : prisma.$queryRawUnsafe(sql, ...params)),
        };
        const specs = [specOf(T.E3), specOf(T.E9), specOf(T.E4)];
        failRules = true;
        let rules = createNotificationRecipientRules({ logger: quiet() });
        let out = await rules.apply(db, specs);
        assert.deepEqual(out.map((spec) => spec.roles), [[], AUDIENCE.SHEET_SYNC_STAFF, []]);

        rules = createNotificationRecipientRules({ logger: quiet() });
        failRules = false;
        assert.deepEqual((await rules.apply(db, specs)).map((spec) => spec.roles), [E3_WITHOUT_LEAD_WITH_JOBS, AUDIENCE.SHEET_SYNC_STAFF, ADMIN_AUDIENCE]);
        let clock = 0;
        rules = createNotificationRecipientRules({ logger: quiet(), now: () => clock });
        await rules.apply(db, specs); // read and cached at version 1
        failRules = true;
        clock = 31_000; // past the 30 s cache, inside the 60 s last good window
        out = await rules.apply(db, specs);
        assert.deepEqual(out.map((spec) => spec.roles), [E3_WITHOUT_LEAD_WITH_JOBS, AUDIENCE.SHEET_SYNC_STAFF, ADMIN_AUDIENCE], "last good copy (same version)");
        clock = 61_000;
        out = await rules.apply(db, specs);
        assert.deepEqual(out.map((spec) => spec.roles), [[], AUDIENCE.SHEET_SYNC_STAFF, []], "too old: closed");

        // At a positively read version 0 with no stored rule, a failed rules read may use the code baseline (7.4).
        await prisma.$executeRawUnsafe(`DELETE FROM "notification_type_setting"`);
        await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 0`);
        rules = createNotificationRecipientRules({ logger: quiet() });
        assert.equal(await rules.apply(db, specs), specs);
        // ... but never once a change was seen in this process (the latch): a later 0 is CHANGED.
        const latched = createNotificationRecipientRules({ logger: quiet() });
        await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 3`);
        await latched.apply(db, specs);
        await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 0`);
        assert.deepEqual((await latched.apply(db, specs)).map((spec) => spec.roles), [[], AUDIENCE.SHEET_SYNC_STAFF, []]);
    });
});

// ---------------------------------------------------------------- the API

describe("API: routes, tier and write flag", () => {
    test("the two routes are in the registry with access.manage", () => {
        assert.deepEqual(ADMIN_ROUTE_PERMISSIONS["GET /api/admin/settings/access/notifications"], ["access.manage"]);
        assert.deepEqual(ADMIN_ROUTE_PERMISSIONS["PATCH /api/admin/settings/access/notifications/:typeKey/recipients"], ["access.manage"]);
    });

    test("non-admin roles get the tier 403 on GET and PATCH, flag on or off; nothing written", async () => {
        for (const env of [WRITES_ON, {}]) {
            current = await runtimeWith(env);
            for (const adminId of ["u-lead", "u-ann", "u-desk", "u-jobs"]) {
                const get = await call(adminId, "GET", N);
                assert.deepEqual([get.status, get.text], [403, INSUFFICIENT]);
                const response = await assertNothingWritten(() => patch(adminId, T.E3, ["OWNER", "ADMIN"]));
                assert.deepEqual([response.status, response.text], [403, INSUFFICIENT], adminId);
            }
        }
    });

    test("flag off: 409 ACCESS_WRITES_DISABLED; not enforce-all: 409 ACCESS_WRITES_NOT_ENFORCED; GET still answers; nothing written", async () => {
        current = await runtimeWith(ENFORCE_ALL);
        let response = await assertNothingWritten(() => patch("u-owner", T.E3, ["OWNER", "ADMIN"]));
        assert.deepEqual([response.status, response.body.code], [409, "ACCESS_WRITES_DISABLED"]);
        assert.deepEqual((await call("u-admin", "GET", N)).body.writes, { enabled: false, reason: "ACCESS_WRITES_DISABLED" });
        current = await runtimeWith({ ACCESS_MGMT_WRITES_ENABLED: "true", PERMISSIONS_ENFORCE: "enforce", PERMISSIONS_ENFORCE_GROUPS: "settings" });
        response = await assertNothingWritten(() => patch("u-owner", T.E3, ["OWNER", "ADMIN"]));
        assert.deepEqual([response.status, response.body.code], [409, "ACCESS_WRITES_NOT_ENFORCED"]);
        const refuse = () => { throw new AccessManagementError(409, "ACCESS_WRITES_NOT_ENFORCED", "no"); };
        await assertNothingWritten(() => assert.rejects(
            updateNotificationRecipients(prisma, { actor: { adminId: "u-owner", role: "OWNER" }, typeKey: T.E3, values: { expectedVersion: 0, roles: ["OWNER"], reason: null }, assertWritable: refuse }),
            (error) => error.code === "ACCESS_WRITES_NOT_ENFORCED"
        ));
    });

    test("GET: every type with label, kind, controllable, mandatory, baseline and current roles; roles; settingsVersion", async () => {
        const response = await call("u-admin", "GET", N);
        assert.equal(response.status, 200);
        assert.equal(response.body.settingsVersion, 0);
        assert.equal(response.body.types.length, NOTIFICATION_TYPES.length);
        assert.deepEqual(response.body.roles.map((r) => r.key), SIX);
        const e9 = response.body.types.find((t) => t.typeCode === T.E9);
        assert.deepEqual(e9, { typeCode: T.E9, code: "E9", module: "sheet_sync", label: "Google Sheet sync failed", audience: "Recipient roles", recipientKind: "ROLES", controllable: true, mandatory: true, configured: false, baselineRoles: ["ADMIN", "TEAM_LEAD"], currentRoles: ["ADMIN", "TEAM_LEAD"] });
        for (const t of response.body.types) assert.deepEqual(t.currentRoles, t.baselineRoles, t.code);
        assert.equal((await patch("u-owner", T.E9, ["ADMIN", "TEAM_LEAD", "JOB_HANDLER"])).status, 200);
        const later = await call("u-owner", "GET", N);
        assert.equal(later.body.settingsVersion, 1);
        assert.deepEqual(later.body.types.find((t) => t.typeCode === T.E9).currentRoles, ["ADMIN", "TEAM_LEAD", "JOB_HANDLER"]);
        assert.equal(later.body.types.find((t) => t.typeCode === T.E9).configured, true);
    });
});

describe("API: refusals (nothing written)", () => {
    test("body: INVALID_BODY, DUPLICATE_ROLE; type: 404 unknown, 409 fixed (F1, F2, personal); role: 400 UNKNOWN_ROLE (unknown, retired)", async () => {
        const cases = [
            [() => call("u-owner", "PATCH", `${N}/${T.E3}/recipients`, { roles: ["OWNER"] }), 400, "INVALID_BODY"],
            [() => call("u-owner", "PATCH", `${N}/${T.E3}/recipients`, { expectedVersion: 0, roles: "OWNER" }), 400, "INVALID_BODY"],
            [() => call("u-owner", "PATCH", `${N}/${T.E3}/recipients`, { expectedVersion: 0, roles: ["OWNER"], extra: 1 }), 400, "INVALID_BODY"],
            [() => patch("u-owner", T.E3, ["OWNER", ""]), 400, "INVALID_BODY"],
            [() => patch("u-owner", T.E3, ["OWNER", "ADMIN", "ADMIN"]), 400, "DUPLICATE_ROLE"],
            [() => patch("u-owner", "NOPE_TYPE", ["OWNER"]), 404, "NOTIFICATION_TYPE_NOT_FOUND"],
            [() => patch("u-owner", "E3", ["OWNER"]), 404, "NOTIFICATION_TYPE_NOT_FOUND"],
            [() => patch("u-owner", T.F1, ["OWNER", "ADMIN"]), 409, "NOTIFICATION_TYPE_FIXED"],
            [() => patch("u-owner", T.F2, ["ADMIN"]), 409, "NOTIFICATION_TYPE_FIXED"],
            [() => patch("u-owner", T.A1, ["ANALYST", "TEAM_LEAD"]), 409, "NOTIFICATION_TYPE_FIXED"],
            [() => patch("u-owner", T.B2, ["OWNER"]), 409, "NOTIFICATION_TYPE_FIXED"],
            [() => patch("u-owner", T.D4, []), 409, "NOTIFICATION_TYPE_FIXED"],
            [() => patch("u-owner", T.E3, ["OWNER", "ADMIN", "TEAM_LEAD", "NOPE"]), 400, "UNKNOWN_ROLE"],
            [() => patch("u-owner", T.E3, ["OWNER", "ADMIN", "TEAM_LEAD", "MANAGER"]), 400, "UNKNOWN_ROLE"],
        ];
        for (const [run, status, code] of cases) {
            const response = await assertNothingWritten(run);
            assert.deepEqual([response.status, response.body.code], [status, code], response.text);
        }
    });

    test("hierarchy: OWNER membership is locked for everyone; no self change; ADMIN membership by an OWNER only; a mandatory baseline role can't be removed", async () => {
        const cases = [
            ["u-owner", T.E3, ["ADMIN", "TEAM_LEAD"], 403, "OWNER_LOCKED"], // the Owner removing the Owners
            ["u-admin", T.E3, ["ADMIN", "TEAM_LEAD"], 403, "OWNER_LOCKED"],
            ["u-owner", T.E9, ["OWNER", "ADMIN", "TEAM_LEAD"], 403, "OWNER_LOCKED"], // Owner alerts are not redirected (F1 is the Owners')
            ["u-admin", T.C1, ["JOB_HANDLER", "OWNER"], 403, "OWNER_LOCKED"],
            ["u-admin", T.E3, ["OWNER", "TEAM_LEAD"], 400, "SELF_CHANGE"], // an Admin opting the Admins out
            ["u-admin", T.C1, ["JOB_HANDLER", "ADMIN"], 400, "SELF_CHANGE"],
            ["u-owner", T.E9, ["ADMIN"], 409, "MANDATORY_RECIPIENT"],
            ["u-owner", T.E9, ["JOB_HANDLER"], 409, "MANDATORY_RECIPIENT"],
        ];
        for (const [actor, type, roles, status, code] of cases) {
            const response = await assertNothingWritten(() => patch(actor, type, roles));
            assert.deepEqual([response.status, response.body.code], [status, code], `${actor} ${type} ${roles}`);
        }
        const mandatory = await patch("u-owner", T.E9, ["JOB_HANDLER"]);
        assert.deepEqual(mandatory.body.roles, ["ADMIN", "TEAM_LEAD"]);
        await assert.rejects(
            updateNotificationRecipients(prisma, { actor: { adminId: "u-lead", role: "TEAM_LEAD" }, typeKey: T.E3, values: { expectedVersion: 0, roles: ["OWNER", "ADMIN"], reason: null }, assertWritable: () => {} }),
            (error) => error.code === "FORBIDDEN", "the actor is re-checked inside the transaction"
        );
        // Allowed: an Admin on roles below Admin; an Owner on the Admin role; adding to a mandatory type.
        assert.equal((await patch("u-admin", T.E3, ["OWNER", "ADMIN", "TEAM_LEAD", "ANALYST"])).status, 200);
        assert.equal((await patch("u-owner", T.E4, ["OWNER", "TEAM_LEAD"], 1)).status, 200);
        assert.equal((await patch("u-owner", T.E9, ["ADMIN", "TEAM_LEAD", "JOB_HANDLER"], 2)).status, 200);
        assert.equal((await patch("u-admin", T.D2, [], 3)).status, 200, "a non-mandatory type may be switched off");
        assert.deepEqual(recipientsOf(await newRows(prisma, [specOf(T.D2)]), T.D2), []);
    });

    test("stale expectedVersion: 409 VERSION_CONFLICT; zero ACTIVE OWNERs: 409 NO_ACTIVE_OWNER; same roles: changed false", async () => {
        assert.equal((await patch("u-owner", T.E3, ["OWNER", "ADMIN"])).status, 200);
        let response = await assertNothingWritten(() => patch("u-owner", T.E4, ["OWNER", "ADMIN"], 0));
        assert.deepEqual([response.status, response.body.code, response.body.settingsVersion], [409, "VERSION_CONFLICT", 1]);
        response = await assertNothingWritten(() => patch("u-owner", T.E3, ["ADMIN", "OWNER"], 1));
        assert.deepEqual([response.status, response.body], [200, { changed: false, settingsVersion: 1 }]);
        response = await assertNothingWritten(() => patch("u-owner", T.E4, ["OWNER", "ADMIN", "TEAM_LEAD"], 1));
        assert.deepEqual([response.status, response.body], [200, { changed: false, settingsVersion: 1 }], "the baseline of an unconfigured type: nothing to write");
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "role" = 'OWNER'`);
        response = await assertNothingWritten(() => patch("u-admin", T.E4, ["OWNER", "ADMIN"], 1));
        assert.deepEqual([response.status, response.body.code], [409, "NO_ACTIVE_OWNER"]);
    });

    test("atomicity: a fault on the audit insert leaves no rule, no type row, no bump, no revision, no audit row", async () => {
        await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "fault_audit"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fault'; END $$`);
        await prisma.$executeRawUnsafe(`CREATE TRIGGER "fault" BEFORE INSERT ON "audit_logs" FOR EACH ROW EXECUTE FUNCTION "fault_audit"()`);
        const response = await assertNothingWritten(() => patch("u-owner", T.E3, ["OWNER", "ADMIN"]));
        assert.equal(response.status, 500);
        assert.equal(Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "notification_recipient_rule"`))[0].n), 0);
        assert.equal(Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "notification_type_setting"`))[0].n), 0);
    });

    test("success: one revision, one +1 bump, one audit row with the change; the rows and the snapshot hold the type", async () => {
        const response = await patch("u-owner", T.E3, ["OWNER", "ADMIN", "JOB_HANDLER"], 0, { reason: "  why  " });
        assert.equal(response.status, 200);
        assert.deepEqual([await version(), await revisionCount()], [1, 1]);
        const [audit] = await audits();
        assert.deepEqual([audit.admin_id, audit.action, audit.previous_status, audit.new_status, audit.reason], ["u-owner", "ACCESS_CONFIG_NOTIFICATION_RECIPIENTS", "v0", "v1", "why"]);
        assert.deepEqual(JSON.parse(audit.new_value), { target: { kind: "NOTIFICATION_TYPE", typeCode: T.E3 }, typeCode: T.E3, before: ["OWNER", "ADMIN", "TEAM_LEAD"], after: ["OWNER", "ADMIN", "JOB_HANDLER"], added: ["JOB_HANDLER"], removed: ["TEAM_LEAD"] });
        const snapshot = await snapshotAccessConfig(prisma);
        assert.deepEqual(snapshot.notificationTypes, [{ typeCode: T.E3, enabled: true, mandatory: false, updatedBy: "u-owner" }]);
        assert.deepEqual(snapshot.recipientRules.map((r) => [r.kind, r.subject, r.effect]), [["ROLE", "ADMIN", "INCLUDE"], ["ROLE", "JOB_HANDLER", "INCLUDE"], ["ROLE", "OWNER", "INCLUDE"]]);
    });
});
