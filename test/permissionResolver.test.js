// Phase 3 resolver (access-notification-audit.md sections 4.1, 4.4, 7.4, 8.2): src/access/permissionResolver.js
// on a throwaway PGlite database with the Phase 2 migration and seed, plus injected failures. No real
// database is reached.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";
import { BASELINE_ROLES, BASELINE_ROLE_ATTRIBUTES, BASELINE_UNALLOCATING_ROLES, baselinePermissions } from "../src/access/permissionBaseline.js";
import { insertMissingRolePairs, seedAccessBaseline } from "../src/access/accessBaselineSeed.js";
import { ACCESS_STATE, RESOLVE_STATUS, ResolverTimeoutError, SOURCE, createPermissionResolver, parseSettingsVersion } from "../src/access/permissionResolver.js";
import {
    allocatedToRolesFor, candidatePagePermissionsFor, candidateScopeFor, filterAccessFor, mayVerify, overviewViewFor,
} from "../src/access/permissionRules.js";
import { ALL_ROLES, hasRole } from "../src/middleware/requireRole.js";
import { candidateScope, isCandidateScoped } from "../src/services/candidateAccess.js";
import { resolveOverviewView } from "../src/services/overviewService.js";
import { canSeeAllocatedTo, visibleAllocatedTo } from "../src/services/candidateAllocationVisibility.js";
import { filterAccess } from "../src/services/candidateListFilters.js";
import { mayVerify as codeMayVerify } from "../src/services/candidateVerificationService.js";
import { VISA_SUBMISSION_ROLES } from "../src/config/visaSubmission.js";
import { SUFFIX_EDITOR_ROLES } from "../src/services/importJobGroups.js";
import { UNALLOCATING_ROLES, allocationTargetRoles } from "../src/services/workAllocationService.js";

const userOf = (role) => ({ adminId: `u-${role.toLowerCase()}`, role, email: `${role.toLowerCase()}@example.invalid`, name: role, authUserId: "00000000-0000-4000-8000-000000000001", status: "ACTIVE" });
const sorted = (set) => [...set].sort();

// A silent logger that records what would be logged.
const recorder = () => {
    const lines = [];
    return { lines, warn: (message, fields) => lines.push({ message, fields }) };
};

let database;
let prisma;
before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    await seedAccessBaseline(prisma, { apply: true });
});
after(async () => {
    await database?.close();
});

// Restores the seeded baseline between tests: version 0, every pair as seeded, no override, no custom role.
beforeEach(async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role" WHERE "is_system" = false`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await seedAccessBaseline(prisma, { apply: true });
});

const setVersion = (version) => prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = $1::bigint`, version);
const setPair = (role, key, granted) => prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = $3::boolean WHERE "role_key" = $1 AND "permission_key" = $2`, role, key, granted);
const deletePair = (role, key) => prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = $1 AND "permission_key" = $2`, role, key);
const pairCount = async () => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "access_role_permission"`))[0].n);

// A db that forwards to PGlite, counting queries, with per-table failure injection.
function instrumentedDb({ versionQuery, roleQuery, overrideQuery } = {}) {
    const calls = [];
    return {
        calls,
        $queryRawUnsafe(sql, ...params) {
            const table = sql.includes("access_settings_version") ? "version" : sql.includes("user_permission_override") ? "override" : sql.includes("access_role") ? "role" : "other";
            calls.push(table);
            const hook = { version: versionQuery, role: roleQuery, override: overrideQuery }[table];
            return hook ? hook(() => prisma.$queryRawUnsafe(sql, ...params)) : prisma.$queryRawUnsafe(sql, ...params);
        },
    };
}
const fail = () => { throw new Error("connection terminated"); };
const hang = () => new Promise(() => {});
// A query that timed out, deterministically: the very error the resolver's timeout raises. Used wherever real
// PGlite queries also run, so no short real-time timer races them (the timer itself: the dedicated test below).
const timedOut = () => { throw new ResolverTimeoutError(); };

describe("effective permissions in baseline state", () => {
    test("every role's effective set equals the Phase 1 baseline; one round trip (version + overrides) plus the role rows on a cache miss (4f)", async () => {
        for (const role of BASELINE_ROLES) {
            const db = instrumentedDb();
            const resolver = createPermissionResolver({ db, logger: recorder() });
            const result = await resolver.resolve(userOf(role));
            assert.equal(result.status, RESOLVE_STATUS.OK, role);
            assert.deepEqual(sorted(result.permissions), sorted(baselinePermissions(role)), role);
            if (role === "OWNER") {
                assert.equal(result.source, SOURCE.OWNER);
                assert.deepEqual(db.calls, [], "OWNER: no query");
            } else {
                assert.equal(result.state, ACCESS_STATE.BASELINE);
                assert.equal(result.source, SOURCE.DATABASE);
                assert.deepEqual(db.calls, ["version", "role"], "the combined version + overrides statement, then the role rows (miss)");
                assert.deepEqual(result.missing, []);
                db.calls.length = 0;
                assert.deepEqual(sorted((await resolver.resolve(userOf(role))).permissions), sorted(baselinePermissions(role)));
                assert.deepEqual(db.calls, ["version"], "cache hit: one round trip");
            }
        }
    });

    test("role attributes are read from access_role and equal the baseline (scope, allocation target, unallocation)", async () => {
        for (const role of BASELINE_ROLES) {
            const { attributes } = await createPermissionResolver({ db: prisma, logger: recorder() }).resolve(userOf(role));
            assert.deepEqual(attributes, { ...BASELINE_ROLE_ATTRIBUTES[role], unallocatesOnRoleChange: BASELINE_UNALLOCATING_ROLES.includes(role) }, role);
        }
    });

    test("OWNER holds every key whatever the rows say (even with every OWNER pair set to false)", async () => {
        await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'OWNER'`);
        await setVersion(3);
        const result = await createPermissionResolver({ db: prisma, logger: recorder() }).resolve(userOf("OWNER"));
        assert.equal(result.permissions.size, PERMISSION_KEYS.length);
    });

    test("a retired role (MANAGER) gets nothing without a query; an unknown role with no rows gets nothing", async () => {
        const db = instrumentedDb();
        const retired = await createPermissionResolver({ db, logger: recorder() }).resolve(userOf("MANAGER"));
        assert.equal(retired.permissions.size, 0);
        assert.deepEqual(db.calls, []);
        const unknown = await createPermissionResolver({ db: prisma, logger: recorder() }).resolve(userOf("SUPERVISOR"));
        assert.equal(unknown.status, RESOLVE_STATUS.OK);
        assert.equal(unknown.permissions.size, 0);
        assert.equal(unknown.attributes, null, "no attributes: candidate scope none (fail closed)");
        assert.equal(candidateScopeFor(unknown.attributes), "none");
        for (const role of [undefined, null, "", 42]) assert.equal((await createPermissionResolver({ db: prisma, logger: recorder() }).resolve({ adminId: "x", role })).permissions.size, 0);
    });

    test("a custom role (PGlite only) gets exactly its granted rows; a key it has no row for is denied", async () => {
        await prisma.$executeRawUnsafe(`INSERT INTO "access_role" ("key","label","candidate_scope","allocation_target","unallocates_on_role_change") VALUES ('AUDITOR','Auditor','allocated',false,true)`);
        await prisma.$executeRawUnsafe(`INSERT INTO "access_role_permission" ("role_key","permission_key","granted") VALUES ('AUDITOR','audit_logs.view',true),('AUDITOR','audit_logs.export',false)`);
        const logger = recorder();
        const result = await createPermissionResolver({ db: prisma, logger }).resolve(userOf("AUDITOR"));
        assert.deepEqual(sorted(result.permissions), ["audit_logs.view"]);
        assert.deepEqual(result.attributes, { candidateScope: "allocated", allocationTarget: false, unallocatesOnRoleChange: true });
        assert.equal(result.missing.length, PERMISSION_KEYS.length - 2);
    });
});

describe("user overrides", () => {
    test("GRANT adds, REVOKE removes; on top of the role", async () => {
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u-analyst','reports.daily','GRANT','u-admin'),('u-analyst','call_logs.create','REVOKE','u-admin'),('u-other','audit_logs.view','GRANT','u-admin')`);
        const result = await createPermissionResolver({ db: prisma, logger: recorder() }).resolve(userOf("ANALYST"));
        const expected = new Set(baselinePermissions("ANALYST"));
        expected.add("reports.daily");
        expected.delete("call_logs.create");
        assert.deepEqual(sorted(result.permissions), sorted(expected), "another user's override does not apply");
    });

    test("an override on a non-grantable key or an unknown key is ignored and logged; OWNER ignores overrides", async () => {
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u-analyst','access.manage','GRANT','x'),('u-analyst','users.manage','GRANT','x'),('u-analyst','made.up','GRANT','x'),('u-admin','access.manage','REVOKE','x'),('u-owner','audit_logs.view','REVOKE','x')`);
        const logger = recorder();
        const resolver = createPermissionResolver({ db: prisma, logger });
        assert.deepEqual(sorted((await resolver.resolve(userOf("ANALYST"))).permissions), sorted(baselinePermissions("ANALYST")));
        assert.ok((await resolver.resolve(userOf("ADMIN"))).permissions.has("access.manage"), "ADMIN cannot lose access.manage through an override");
        assert.ok((await resolver.resolve(userOf("OWNER"))).permissions.has("audit_logs.view"));
        assert.ok(logger.lines.some((line) => line.message === "Permission override ignored"));
    });
});

describe("missing pairs (7.4: per pair, not per role)", () => {
    test("baseline state: a missing pair is taken from the code baseline for that pair only", async () => {
        await deletePair("ANALYST", "candidates.view");     // baseline: granted
        await deletePair("ANALYST", "audit_logs.view");     // baseline: denied
        await setPair("ANALYST", "call_logs.create", false); // an admin-style change, but version still 0
        const result = await createPermissionResolver({ db: prisma, logger: recorder() }).resolve(userOf("ANALYST"));
        assert.ok(result.permissions.has("candidates.view"));
        assert.ok(!result.permissions.has("audit_logs.view"));
        assert.ok(!result.permissions.has("call_logs.create"), "a present row is used, never the code");
        assert.deepEqual(result.missing, []);
    });

    test("changed state: a missing pair is denied and logged (role + key only); nothing is written", async () => {
        await setVersion(1);
        await deletePair("ANALYST", "candidates.view");
        const before = await pairCount();
        const logger = recorder();
        const result = await createPermissionResolver({ db: prisma, logger }).resolve(userOf("ANALYST"));
        assert.equal(result.state, ACCESS_STATE.CHANGED);
        assert.ok(!result.permissions.has("candidates.view"), "never granted from code in changed state");
        assert.deepEqual(result.missing, ["candidates.view"]);
        const line = logger.lines.find((entry) => entry.message === "Permission pair missing; denied");
        assert.deepEqual(line.fields, { role: "ANALYST", permission: "candidates.view" });
        assert.equal(await pairCount(), before, "the running resolver never writes");
    });

    test("changed state with the injected re-seed hook (PGlite only): the missing pair is inserted from the baseline and read once more; an admin's false pair is untouched", async () => {
        await setVersion(1);
        await deletePair("ANALYST", "candidates.view");
        await deletePair("ANALYST", "audit_logs.view");
        await setPair("ANALYST", "call_logs.create", false);
        const seeded = [];
        const resolver = createPermissionResolver({
            db: prisma, logger: recorder(),
            reseedMissingPairs: async (role, keys) => seeded.push(...(await insertMissingRolePairs(prisma, role, keys))),
        });
        const result = await resolver.resolve(userOf("ANALYST"));
        assert.deepEqual(seeded.sort(), ["audit_logs.view", "candidates.view"]);
        assert.ok(result.permissions.has("candidates.view"), "re-inserted with its baseline value (true)");
        assert.ok(!result.permissions.has("audit_logs.view"), "re-inserted with its baseline value (false)");
        assert.ok(!result.permissions.has("call_logs.create"), "the admin's false is never touched");
        assert.deepEqual(result.missing, []);
        const [row] = await prisma.$queryRawUnsafe(`SELECT "granted" FROM "access_role_permission" WHERE "role_key"='ANALYST' AND "permission_key"='call_logs.create'`);
        assert.equal(row.granted, false);
    });

    test("insertMissingRolePairs is insert-only and refuses a non-system role", async () => {
        await setPair("TEAM_LEAD", "jobs.view", false);
        assert.deepEqual(await insertMissingRolePairs(prisma, "TEAM_LEAD", ["jobs.view"]), [], "an existing row is never replaced");
        await assert.rejects(insertMissingRolePairs(prisma, "AUDITOR", ["jobs.view"]), /built-in/);
        await prisma.$executeRawUnsafe(`DELETE FROM "access_role" WHERE "key" = 'JOB_HANDLER'`);
        assert.deepEqual(await insertMissingRolePairs(prisma, "JOB_HANDLER", ["jobs.view"]), ["jobs.view"], "the role row is restored first");
    });

    test("changed state, a re-seed hook that fails: the pair stays denied and the resolve still answers", async () => {
        await setVersion(2);
        await deletePair("TEAM_LEAD", "jobs.view");
        const result = await createPermissionResolver({ db: prisma, logger: recorder(), reseedMissingPairs: async () => { throw new Error("write refused"); } }).resolve(userOf("TEAM_LEAD"));
        assert.equal(result.status, RESOLVE_STATUS.OK);
        assert.ok(!result.permissions.has("jobs.view"));
    });
});

describe("state and load failures (7.4 and the 8.2 undetermined-state list)", () => {
    // With an admin-removed permission in the database (ANALYST candidates.view set to false), in every
    // undetermined case the removed permission is never granted from the code baseline.
    const REMOVED = ["ANALYST", "candidates.view"];
    beforeEach(async () => setPair(...REMOVED, false));

    const cases = {
        "the version read throws": { versionQuery: fail },
        "the version read times out": { versionQuery: timedOut },
        "the version row is missing": { versionQuery: () => [] },
        "the version value is empty (null)": { versionQuery: () => [{ version: null }] },
        "the version value is unparseable": { versionQuery: () => [{ version: "abc" }] },
        "the version value is negative": { versionQuery: () => [{ version: -1n }] },
    };
    for (const [name, failure] of Object.entries(cases)) {
        test(`${name}: undetermined = changed; rows readable -> rows used, removed permission stays removed`, async () => {
            const result = await createPermissionResolver({ db: instrumentedDb(failure), logger: recorder() }).resolve(userOf(REMOVED[0]));
            assert.equal(result.state, ACCESS_STATE.UNDETERMINED);
            assert.equal(result.status, RESOLVE_STATUS.OK);
            assert.ok(!result.permissions.has(REMOVED[1]));
        });
        test(`${name}, and the rows are unreadable too: unavailable, never the code baseline; OWNER unaffected`, async () => {
            const db = instrumentedDb({ ...failure, roleQuery: fail });
            const resolver = createPermissionResolver({ db, logger: recorder() });
            const result = await resolver.resolve(userOf(REMOVED[0]));
            assert.deepEqual(result, { status: RESOLVE_STATUS.UNAVAILABLE, state: ACCESS_STATE.UNDETERMINED });
            assert.equal((await resolver.resolve(userOf("OWNER"))).permissions.size, PERMISSION_KEYS.length);
        });
    }

    test("the version table is missing (dropped on a separate PGlite): undetermined; rows unreadable -> unavailable", async () => {
        const other = await createTestDatabase();
        try {
            await seedAccessBaseline(other.prisma, { apply: true });
            await other.prisma.$executeRawUnsafe(`DROP TABLE "access_settings_version"`);
            const resolver = createPermissionResolver({ db: other.prisma, logger: recorder() });
            const readable = await resolver.resolve(userOf("ANALYST"));
            assert.equal(readable.state, ACCESS_STATE.UNDETERMINED);
            await other.prisma.$executeRawUnsafe(`DROP TABLE "user_permission_override"`);
            assert.equal((await createPermissionResolver({ db: other.prisma, logger: recorder() }).resolve(userOf("JOB_HANDLER"))).status, RESOLVE_STATUS.UNAVAILABLE);
        } finally {
            // The statements above fail on purpose. Before closing this database, wait until its connection has
            // processed everything already sent to it: one more round trip on the same (single, in-order)
            // connection completes only after every earlier message, including the driver's follow-up to the
            // failed statements, has been handled.
            await other.prisma.$queryRawUnsafe("SELECT 1");
            await other.close();
        }
    });

    test("a database error or timeout on the rows in BASELINE state (positively read): the code baseline", async () => {
        for (const roleQuery of [fail, timedOut]) {
            const result = await createPermissionResolver({ db: instrumentedDb({ roleQuery }), logger: recorder() }).resolve(userOf("TEAM_LEAD"));
            assert.equal(result.state, ACCESS_STATE.BASELINE);
            assert.equal(result.source, SOURCE.CODE_BASELINE);
            assert.deepEqual(sorted(result.permissions), sorted(baselinePermissions("TEAM_LEAD")));
        }
    });

    test("a load failure in CHANGED state: unavailable (no code baseline); a recent last-good copy may serve; failed loads are never stored", async () => {
        await setVersion(5);
        let clock = 1_000_000;
        let failRows = false;
        const db = instrumentedDb({ roleQuery: (run) => (failRows ? fail() : run()) });
        // Role cache off (4f): this test is about the last-good copy, which a cache hit would otherwise pre-empt.
        const resolver = createPermissionResolver({ db, lastGoodTtlMs: 60_000, roleCacheTtlMs: 0, now: () => clock, logger: recorder() });

        failRows = true;
        assert.equal((await resolver.resolve(userOf("ANALYST"))).status, RESOLVE_STATUS.UNAVAILABLE, "nothing loaded yet: unavailable");
        assert.equal(resolver.lastGoodSize(), 0, "a failed load is never stored");

        failRows = false;
        const good = await resolver.resolve(userOf("ANALYST"));
        assert.ok(!good.permissions.has(REMOVED[1]));
        failRows = true;
        clock += 30_000;
        const served = await resolver.resolve(userOf("ANALYST"));
        assert.equal(served.source, SOURCE.LAST_GOOD);
        assert.deepEqual(sorted(served.permissions), sorted(good.permissions), "the last LOADED set, with the admin's removal");
        assert.equal((await resolver.resolve({ ...userOf("ANALYST"), role: "TEAM_LEAD" })).status, RESOLVE_STATUS.UNAVAILABLE, "a role change invalidates the copy");
        clock += 31_000;
        assert.equal((await resolver.resolve(userOf("ANALYST"))).status, RESOLVE_STATUS.UNAVAILABLE, "older than the bound: unavailable");
    });

    test("a fresh process whose first read fails: unavailable (never a baseline remembered from an earlier process or read); a later successful read restores normal behaviour", async () => {
        const healthy = createPermissionResolver({ db: prisma, logger: recorder() });
        assert.equal((await healthy.resolve(userOf("JOB_HANDLER"))).state, ACCESS_STATE.BASELINE, "an earlier process saw baseline");

        let down = true;
        const flaky = (run) => (down ? fail() : run());
        const fresh = createPermissionResolver({ db: instrumentedDb({ versionQuery: flaky, roleQuery: flaky, overrideQuery: flaky }), logger: recorder() });
        assert.deepEqual(await fresh.resolve(userOf("ANALYST")), { status: RESOLVE_STATUS.UNAVAILABLE, state: ACCESS_STATE.UNDETERMINED });
        down = false;
        const restored = await fresh.resolve(userOf("ANALYST"));
        assert.equal(restored.status, RESOLVE_STATUS.OK);
        assert.equal(restored.state, ACCESS_STATE.BASELINE);
        assert.ok(!restored.permissions.has(REMOVED[1]), "the row is used even in baseline state");
    });

    test("the state is never cached: baseline read once, then the version read fails and the rows fail -> unavailable for a user without a recent copy", async () => {
        let down = false;
        const flaky = (run) => (down ? fail() : run());
        const resolver = createPermissionResolver({ db: instrumentedDb({ versionQuery: flaky, roleQuery: flaky }), logger: recorder() });
        assert.equal((await resolver.resolve(userOf("TEAM_LEAD"))).state, ACCESS_STATE.BASELINE);
        down = true;
        assert.equal((await resolver.resolve(userOf("JOB_HANDLER"))).status, RESOLVE_STATUS.UNAVAILABLE);
    });

    test("never throws, even when the database client itself cannot be obtained", async () => {
        const result = await createPermissionResolver({ db: { get $queryRawUnsafe() { throw new Error("no client"); } }, logger: recorder() }).resolve(userOf("ANALYST"));
        assert.equal(result.status, RESOLVE_STATUS.UNAVAILABLE);
    });

    test("the query timeout itself (a real timer, a database that never answers, no real query to race): unavailable, never an allow or the code baseline", async () => {
        const logger = recorder();
        const result = await createPermissionResolver({ db: { $queryRawUnsafe: hang }, queryTimeoutMs: 50, logger }).resolve(userOf("ANALYST"));
        assert.deepEqual(result, { status: RESOLVE_STATUS.UNAVAILABLE, state: ACCESS_STATE.UNDETERMINED });
        assert.ok(logger.lines.some((line) => line.fields?.reason === "version_timeout"), "classified as a version timeout");
    });

    test("parseSettingsVersion", () => {
        assert.equal(parseSettingsVersion(0n), 0);
        assert.equal(parseSettingsVersion("7"), 7);
        assert.equal(parseSettingsVersion(3), 3);
        for (const bad of [null, undefined, "", "x", -1, 1.5, -1n, {}, "1e3"]) assert.equal(parseSettingsVersion(bad), null, String(bad));
    });
});

describe("4f: one round trip and the (role, version) cache (D10)", () => {
    const ANALYST = userOf("ANALYST");

    test("1 query on a cache hit, 2 on a miss; the version is read fresh every time", async () => {
        const db = instrumentedDb();
        const resolver = createPermissionResolver({ db, logger: recorder() });
        await resolver.resolve(ANALYST);
        assert.deepEqual(db.calls, ["version", "role"]);
        for (let i = 0; i < 3; i += 1) {
            db.calls.length = 0;
            await resolver.resolve(ANALYST);
            assert.deepEqual(db.calls, ["version"]);
        }
    });

    test("a version change invalidates the entry (state re-derived from the fresh read); the cache holds role rows only", async () => {
        const db = instrumentedDb();
        const resolver = createPermissionResolver({ db, logger: recorder() });
        assert.equal((await resolver.resolve(ANALYST)).state, ACCESS_STATE.BASELINE);
        await setVersion(4);
        await setPair("ANALYST", "candidates.view", false);
        db.calls.length = 0;
        const changed = await resolver.resolve(ANALYST);
        assert.deepEqual(db.calls, ["version", "role"], "new version: the rows are read again");
        assert.equal(changed.state, ACCESS_STATE.CHANGED);
        assert.ok(!changed.permissions.has("candidates.view"));
        await setVersion(0);
        db.calls.length = 0;
        assert.equal((await resolver.resolve(ANALYST)).state, ACCESS_STATE.BASELINE, "never a cached state");
        assert.deepEqual(db.calls, ["version", "role"], "back to 0: the entry for version 4 is not reused");
    });

    test("an unreadable version never uses or fills the cache", async () => {
        let versionDown = false;
        const db = instrumentedDb({ versionQuery: (run) => (versionDown ? fail() : run()) });
        const resolver = createPermissionResolver({ db, logger: recorder() });
        await resolver.resolve(ANALYST);
        versionDown = true;
        db.calls.length = 0;
        const undetermined = await resolver.resolve(ANALYST);
        assert.equal(undetermined.state, ACCESS_STATE.UNDETERMINED);
        assert.ok(db.calls.includes("role"), "the rows are read, not taken from the cache");
        const rolesDown = createPermissionResolver({ db: instrumentedDb({ versionQuery: fail, roleQuery: fail }), logger: recorder() });
        assert.equal((await rolesDown.resolve(ANALYST)).status, RESOLVE_STATUS.UNAVAILABLE);
        assert.equal(rolesDown.roleCacheSize(), 0);
    });

    test("TTL: hit up to 60 s, miss after; a TTL above 60 s is capped", async () => {
        let clock = 0;
        const db = instrumentedDb();
        const resolver = createPermissionResolver({ db, logger: recorder(), roleCacheTtlMs: 600_000, now: () => clock });
        await resolver.resolve(ANALYST);
        clock = 60_000;
        db.calls.length = 0;
        await resolver.resolve(ANALYST);
        assert.deepEqual(db.calls, ["version"], "at 60 s: still a hit");
        clock = 60_001;
        db.calls.length = 0;
        await resolver.resolve(ANALYST);
        assert.deepEqual(db.calls, ["version", "role"], "after 60 s: a miss (the 600 s setting is capped)");
    });

    test("a failed load is never cached", async () => {
        let rolesDown = true;
        const db = instrumentedDb({ roleQuery: (run) => (rolesDown ? fail() : run()) });
        const resolver = createPermissionResolver({ db, logger: recorder() });
        assert.equal((await resolver.resolve(ANALYST)).source, SOURCE.CODE_BASELINE, "baseline state: the code baseline");
        assert.equal(resolver.roleCacheSize(), 0);
        rolesDown = false;
        db.calls.length = 0;
        assert.equal((await resolver.resolve(ANALYST)).source, SOURCE.DATABASE);
        assert.deepEqual(db.calls, ["version", "role"]);
    });

    test("overrides come from the single statement, fresh on every request, even on a cache hit", async () => {
        const db = instrumentedDb();
        const resolver = createPermissionResolver({ db, logger: recorder() });
        await resolver.resolve(ANALYST);
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u-analyst','reports.daily','GRANT','x'),('u-analyst','call_logs.create','REVOKE','x')`);
        db.calls.length = 0;
        const result = await resolver.resolve(ANALYST);
        assert.deepEqual(db.calls, ["version"]);
        assert.ok(result.permissions.has("reports.daily"));
        assert.ok(!result.permissions.has("call_logs.create"));
    });

    test("cross-user isolation: user A's overrides never reach user B of the same role, nor the role cache", async () => {
        await prisma.$executeRawUnsafe(`INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u-a','audit_logs.view','GRANT','x'),('u-a','call_logs.view','REVOKE','x')`);
        const resolver = createPermissionResolver({ db: prisma, logger: recorder() });
        const a = await resolver.resolve({ adminId: "u-a", role: "ANALYST" });
        const b = await resolver.resolve({ adminId: "u-b", role: "ANALYST" });
        assert.ok(a.permissions.has("audit_logs.view") && !a.permissions.has("call_logs.view"));
        assert.deepEqual(sorted(b.permissions), sorted(baselinePermissions("ANALYST")));
        const again = await resolver.resolve({ adminId: "u-a", role: "ANALYST" });
        assert.deepEqual(sorted(again.permissions), sorted(a.permissions));
        assert.deepEqual(sorted((await resolver.resolve({ adminId: "u-b", role: "ANALYST" })).permissions), sorted(baselinePermissions("ANALYST")));
    });
});

describe("section 4.4 rules: resolver output vs permissionRules.js vs the real service functions, every role", () => {
    test("Overview view, Allocated To, list filters, verification kinds, page flags, import suffix, candidate scope, allocation targets, unallocation", async () => {
        const resolver = createPermissionResolver({ db: prisma, logger: recorder() });
        const holders = ["OWNER", "ADMIN", "TEAM_LEAD", "ANALYST", "JOB_HANDLER"].map((role) => ({ adminId: `h-${role}`, name: role, role }));
        const targets = [];
        for (const role of ALL_ROLES) {
            const user = userOf(role);
            const { permissions, attributes } = await resolver.resolve(user);
            for (const requested of [null, "mine", "full"]) assert.deepEqual(overviewViewFor(permissions, requested), resolveOverviewView(user, requested), `${role} overview ${requested}`);
            const roles = allocatedToRolesFor(permissions);
            assert.equal(canSeeAllocatedTo(role), roles !== undefined, `${role} Allocated To field`);
            if (roles !== undefined) assert.deepEqual(visibleAllocatedTo(role, holders), roles === null ? holders : holders.filter((h) => roles.includes(h.role)), `${role} Allocated To level`);
            assert.deepEqual(filterAccessFor(permissions), filterAccess(user), `${role} filters`);
            for (const kind of ["DOCUMENTS", "DETAILS", "OTHER"]) assert.equal(mayVerify(permissions, kind), codeMayVerify(user, kind), `${role} verify ${kind}`);
            assert.deepEqual(candidatePagePermissionsFor(permissions), { verifyDocuments: codeMayVerify(user, "DOCUMENTS"), verifyDetails: codeMayVerify(user, "DETAILS"), visaSubmission: hasRole(role, VISA_SUBMISSION_ROLES) }, `${role} page flags`);
            assert.equal(permissions.has("jobs.edit_import_suffix"), hasRole(role, SUFFIX_EDITOR_ROLES), `${role} suffix`);
            const scope = candidateScopeFor(attributes);
            assert.equal(scope === "all", !isCandidateScoped(user), `${role} scope`);
            if (scope === "allocated") assert.deepEqual(candidateScope(user), candidateScope(userOf("ANALYST")), `${role} scope where`);
            if (attributes.allocationTarget) targets.push(role);
            assert.equal(attributes.unallocatesOnRoleChange, UNALLOCATING_ROLES.includes(role), `${role} unallocates`);
        }
        assert.deepEqual(targets.sort(), [...allocationTargetRoles()].sort());
    });
});
