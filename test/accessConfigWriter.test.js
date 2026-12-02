// Phase 6a (access-notification-audit.md 7.3-7.4, 11g blocker 5): the writer helper (one transaction: lock,
// revision, mutate, bump, audit, verify), the seed / re-seed version split, and the resolver cache after a
// bump. PGlite only: no real database, .env never read.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { AccessSeedError, insertMissingRolePairs, seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { AccessConfigWriteError, withAccessConfigWrite } from "../src/access/accessConfigWriter.js";
import { parseAccessSnapshot } from "../src/access/accessSnapshot.js";
import { ACCESS_STATE, RESOLVE_STATUS, createPermissionResolver } from "../src/access/permissionResolver.js";

const quiet = { warn() {}, info() {} };
const OWNER = { adminId: "u-owner", role: "OWNER", name: "Owner", email: "owner@example.invalid", authUserId: "00000000-0000-4000-8000-000000000001", status: "ACTIVE" };
const ANALYST = { adminId: "u-analyst", role: "ANALYST" };

let database;
let prisma;
before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
    await prisma.user.create({ data: OWNER });
});
after(async () => {
    await database?.close();
});
beforeEach(async () => {
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "sabotage" ON "access_settings_version"`);
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "sabotage" ON "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_config_revision"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await seedAccessBaseline(prisma, { apply: true });
});

const version = async () => Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version);
const pair = async (role, key) => (await prisma.$queryRawUnsafe(`SELECT "granted" FROM "access_role_permission" WHERE "role_key" = $1 AND "permission_key" = $2`, role, key))[0]?.granted;
const revisions = () => prisma.$queryRawUnsafe(`SELECT "id", "settings_version", "snapshot", "reason", "created_by" FROM "access_config_revision" ORDER BY "id"`);
const audits = () => prisma.$queryRawUnsafe(`SELECT "admin_id", "action", "previous_status", "new_status", "reason", "new_value" FROM "audit_logs" WHERE "action" LIKE 'ACCESS_CONFIG_%' ORDER BY "created_date", "audit_id"`);
const revoke = (role, key, options = {}) => withAccessConfigWrite(prisma, { actorId: OWNER.adminId, reason: "test", kind: "ROLE_PERMISSION", ...options }, (tx) => tx.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = $1 AND "permission_key" = $2`, role, key));
const auditCount = async () => (await audits()).length;

describe("withAccessConfigWrite", () => {
    test("a change: one revision (the before-state, parseable), the version + 1, one audit row by the actor", async () => {
        const auditsBefore = await auditCount();
        const result = await revoke("ANALYST", "call_logs.view");
        assert.deepEqual({ changed: result.changed, versionBefore: result.versionBefore, versionAfter: result.versionAfter }, { changed: true, versionBefore: 0, versionAfter: 1 });
        assert.equal(await version(), 1);
        assert.equal(await pair("ANALYST", "call_logs.view"), false);
        const [revision] = await revisions();
        assert.equal(String(revision.id), result.revisionId);
        assert.equal(Number(revision.settings_version), 0);
        assert.equal(revision.created_by, OWNER.adminId);
        const snapshot = parseAccessSnapshot(revision.snapshot);
        assert.equal(snapshot.pairs.find((p) => p.roleKey === "ANALYST" && p.permissionKey === "call_logs.view").granted, true, "the before-state");
        const rows = await audits();
        assert.equal(rows.length, auditsBefore + 1);
        assert.deepEqual({ ...rows.at(-1), new_value: undefined }, { admin_id: OWNER.adminId, action: "ACCESS_CONFIG_ROLE_PERMISSION", previous_status: "v0", new_status: "v1", reason: "test", new_value: undefined });
    });

    test("nothing changed: everything rolled back (no revision, no bump, no audit)", async () => {
        const auditsBefore = await auditCount();
        const result = await withAccessConfigWrite(prisma, { actorId: OWNER.adminId, kind: "ROLE_PERMISSION" }, (tx) => tx.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = "granted"`));
        assert.deepEqual({ changed: result.changed, versionAfter: result.versionAfter, revisionId: result.revisionId }, { changed: false, versionAfter: 0, revisionId: null });
        assert.equal(await version(), 0);
        assert.deepEqual(await revisions(), []);
        assert.equal(await auditCount(), auditsBefore);
    });

    test("(8) the bump sabotaged (a trigger keeps the old version): UNBUMPED_CHANGE and every row unchanged", async () => {
        await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "sabotage_version"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."version" := OLD."version"; RETURN NEW; END $$`);
        await prisma.$executeRawUnsafe(`CREATE TRIGGER "sabotage" BEFORE UPDATE ON "access_settings_version" FOR EACH ROW EXECUTE FUNCTION "sabotage_version"()`);
        const auditsBefore = await auditCount();
        await assert.rejects(revoke("ANALYST", "call_logs.view"), (error) => error instanceof AccessConfigWriteError && error.code === "UNBUMPED_CHANGE");
        assert.equal(await pair("ANALYST", "call_logs.view"), true, "the change was rolled back");
        assert.equal(await version(), 0);
        assert.deepEqual(await revisions(), []);
        assert.equal(await auditCount(), auditsBefore);
    });

    test("a failing mutate or a missing version row writes nothing", async () => {
        await assert.rejects(withAccessConfigWrite(prisma, { kind: "ROLE_PERMISSION" }, async (tx) => {
            await tx.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'ANALYST'`);
            throw new Error("boom");
        }), /boom/);
        assert.equal(await pair("ANALYST", "call_logs.view"), true);
        assert.deepEqual(await revisions(), []);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
        await assert.rejects(revoke("ANALYST", "call_logs.view"), (error) => error.code === "VERSION_ROW_MISSING");
        assert.equal(await pair("ANALYST", "call_logs.view"), true);
        await assert.rejects(withAccessConfigWrite(prisma, { kind: "lower" }, () => {}), (error) => error.code === "INVALID_KIND");
    });

    test("without an actor: revision by system:<kind>, no audit row", async () => {
        const auditsBefore = await auditCount();
        const result = await revoke("ANALYST", "call_logs.view", { actorId: null });
        assert.equal(result.changed, true);
        assert.equal((await revisions())[0].created_by, "system:role_permission");
        assert.equal(await auditCount(), auditsBefore);
    });

    test("(12) concurrent writers are serialised: each bumps by exactly 1 and records the version it saw", async () => {
        const keys = ["call_logs.view", "candidates.view", "call_logs.create"];
        const results = await Promise.all(keys.map((key) => revoke("ANALYST", key)));
        assert.deepEqual(results.map((r) => r.versionAfter).sort(), [1, 2, 3]);
        assert.equal(await version(), 3);
        assert.deepEqual((await revisions()).map((r) => Number(r.settings_version)), [0, 1, 2]);
        for (const key of keys) assert.equal(await pair("ANALYST", key), false, key);
    });
});

describe("(9) the resolver after a bump", () => {
    test("the next resolve misses the (role, version) cache and serves the new pair; a last-good copy of an older version is never used", async () => {
        const calls = [];
        let failRoles = false;
        const db = {
            $queryRawUnsafe(sql, ...params) {
                const kind = sql.includes("user_permission_override") ? "combined" : sql.includes('"access_role" r') ? "role" : "other";
                calls.push(kind);
                if (kind === "role" && failRoles) return Promise.reject(new Error("connection terminated"));
                return prisma.$queryRawUnsafe(sql, ...params);
            },
        };
        const resolver = createPermissionResolver({ db, logger: quiet });
        await revoke("ANALYST", "candidates.view");
        assert.ok((await resolver.resolve(ANALYST)).permissions.has("call_logs.view"));
        calls.length = 0;
        await resolver.resolve(ANALYST);
        assert.deepEqual(calls, ["combined"], "cached at version 1");

        await revoke("ANALYST", "call_logs.view");
        calls.length = 0;
        const fresh = await resolver.resolve(ANALYST);
        assert.deepEqual(calls, ["combined", "role"], "version 2: the cache is missed");
        assert.ok(!fresh.permissions.has("call_logs.view"), "the new pair is served");

        await revoke("ANALYST", "call_logs.create");
        failRoles = true;
        const result = await resolver.resolve(ANALYST);
        assert.deepEqual(result, { status: RESOLVE_STATUS.UNAVAILABLE, state: ACCESS_STATE.CHANGED }, "the copy loaded at version 2 is not used at version 3");
    });
});

describe("(10) the seed and the re-seed: version split", () => {
    test("version 0: a seed that would change a pair is rejected (UNBUMPED_CHANGE) and nothing is written", async () => {
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = 'JOB_HANDLER' AND "permission_key" = 'jobs.view'`);
        await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "sabotage_pair"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'ANALYST' AND "permission_key" = 'candidates.view'; RETURN NULL; END $$`);
        await prisma.$executeRawUnsafe(`CREATE TRIGGER "sabotage" AFTER INSERT ON "access_role_permission" FOR EACH STATEMENT EXECUTE FUNCTION "sabotage_pair"()`);
        await assert.rejects(seedAccessBaseline(prisma, { apply: true }), (error) => error instanceof AccessSeedError && error.code === "UNBUMPED_CHANGE");
        await assert.rejects(insertMissingRolePairs(prisma, "JOB_HANDLER", ["jobs.view"]), (error) => error.code === "UNBUMPED_CHANGE");
        assert.equal(await pair("ANALYST", "candidates.view"), true);
        assert.equal(await pair("JOB_HANDLER", "jobs.view"), undefined, "still missing");
        assert.equal(await version(), 0);
        assert.deepEqual(await revisions(), []);
    });

    test("version > 0: the seed's inserts go through the writer (a revision, the version + 1, an audit row with an actor); nothing to insert writes nothing", async () => {
        await revoke("ANALYST", "call_logs.view");
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = 'JOB_HANDLER' AND "permission_key" IN ('jobs.view', 'reports.daily')`);
        const auditsBefore = await auditCount();
        const result = await seedAccessBaseline(prisma, { apply: true, actorId: OWNER.adminId });
        assert.equal(result.inserted.pairsInserted, 2);
        assert.deepEqual({ ...result.write, revisionId: undefined }, { changed: true, versionBefore: 1, versionAfter: 2, revisionId: undefined });
        assert.equal(result.after.version, 2);
        assert.equal(await version(), 2);
        assert.deepEqual((await revisions()).map((r) => Number(r.settings_version)), [0, 1]);
        assert.equal((await audits()).at(-1).action, "ACCESS_CONFIG_BASELINE_SEED");
        assert.equal(await auditCount(), auditsBefore + 1);
        assert.equal(await pair("ANALYST", "call_logs.view"), false, "an existing row is never overwritten");

        const again = await seedAccessBaseline(prisma, { apply: true });
        assert.equal(again.write.changed, false);
        assert.equal(await version(), 2);
        assert.equal((await revisions()).length, 2);
    });

    test("version > 0: insertMissingRolePairs bumps and records a revision; version row missing with history: refused", async () => {
        await revoke("ANALYST", "call_logs.view");
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = 'TEAM_LEAD' AND "permission_key" = 'jobs.view'`);
        assert.deepEqual(await insertMissingRolePairs(prisma, "TEAM_LEAD", ["jobs.view"]), ["jobs.view"]);
        assert.equal(await version(), 2);
        assert.equal((await revisions()).length, 2);
        assert.deepEqual(await insertMissingRolePairs(prisma, "TEAM_LEAD", ["jobs.view"]), [], "nothing to insert: nothing written");
        assert.equal(await version(), 2);

        await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
        await assert.rejects(seedAccessBaseline(prisma, { apply: true }), (error) => error.code === "VERSION_ROW_MISSING");
        await assert.rejects(insertMissingRolePairs(prisma, "TEAM_LEAD", ["jobs.view"]), (error) => error.code === "VERSION_ROW_MISSING");
        assert.equal((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "access_settings_version"`))[0].n, 0, "version 0 is never re-inserted over a changed configuration");
        await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = true WHERE "role_key" = 'ANALYST' AND "permission_key" = 'call_logs.view'`);
        assert.equal((await seedAccessBaseline(prisma, { apply: true })).inserted.versionInserted, true, "the configuration equals the baseline again: version 0 tells the truth");
    });
});
