// Phase 6a (access-notification-audit.md 7.3, 11g blocker 4): restore to the baseline or a revision through the
// writer helper, refused without an ACTIVE OWNER, dry run writes nothing, no user row is ever written; the
// break-glass script is wired to nothing. PGlite only: no real database, .env never read.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { seedAccessBaseline, buildBaselineSeed } from "../src/access/accessBaselineSeed.js";
import { withAccessConfigWrite } from "../src/access/accessConfigWriter.js";
import { AccessRestoreError, baselineSnapshot, parseAccessSnapshot, restoreAccessConfig, snapshotAccessConfig } from "../src/access/accessConfigRestore.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const userOf = (adminId, role, n, status = "ACTIVE") => ({ adminId, role, name: `${role} user`, email: `${adminId}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status });
const OWNER = userOf("u-owner", "OWNER", 1);
const OLD_OWNER = userOf("u-owner-off", "OWNER", 2, "INACTIVE");
const ADMIN = userOf("u-admin", "ADMIN", 3);
const ANALYST = userOf("u-analyst", "ANALYST", 4);

let database;
let prisma;
before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    for (const user of [OWNER, OLD_OWNER, ADMIN, ANALYST]) await prisma.user.create({ data: user });
});
after(async () => {
    await database?.close();
});
beforeEach(async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM "user" WHERE "admin_id" NOT IN ('u-owner', 'u-owner-off', 'u-admin', 'u-analyst')`);
    await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "admin_id" = 'u-owner'`);
    await prisma.$executeRawUnsafe(`DELETE FROM "notification_type_setting"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "user_permission_override"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_role"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_config_revision"`);
    await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
    await seedAccessBaseline(prisma, { apply: true });
});

const version = async () => Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version);
const users = () => prisma.$queryRawUnsafe(`SELECT * FROM "user" ORDER BY "admin_id"`);
const revisions = () => prisma.$queryRawUnsafe(`SELECT "id", "settings_version" FROM "access_config_revision" ORDER BY "id"`);
const restoreAudits = () => prisma.$queryRawUnsafe(`SELECT "admin_id", "action", "previous_status", "new_status", "reason", "new_value" FROM "audit_logs" WHERE "action" = 'ACCESS_CONFIG_RESTORE' ORDER BY "created_date", "audit_id"`);
const change = (sql) => withAccessConfigWrite(prisma, { actorId: OWNER.adminId, reason: "change", kind: "ROLE_PERMISSION" }, async (tx) => {
    for (const statement of [].concat(sql)) await tx.$executeRawUnsafe(statement);
});
// Snapshots compared without regard to row order (the baseline lists pairs role by role, the database sorts them).
const canonical = (snapshot) => Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [key, Array.isArray(value) ? value.map((row) => JSON.stringify(row)).sort() : value]));
const REVOKE = `UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'ANALYST' AND "permission_key" = 'call_logs.view'`;
const OVERRIDES = `INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u-analyst','reports.daily','GRANT','u-owner'),('u-owner','audit_logs.view','REVOKE','u-owner')`;

describe("snapshots", () => {
    test("the baseline snapshot and a database snapshot parse; unknown keys and an OWNER missing a key are refused", async () => {
        const baseline = baselineSnapshot();
        assert.equal(baseline.pairs.length, buildBaselineSeed().pairs.length);
        assert.deepEqual(canonical(parseAccessSnapshot(await snapshotAccessConfig(prisma))), canonical(baseline), "the seed equals the baseline snapshot");
        const json = JSON.parse(JSON.stringify(baseline));
        assert.throws(() => parseAccessSnapshot({ ...json, extra: [] }), /unknown key/);
        assert.throws(() => parseAccessSnapshot({ ...json, roles: json.roles.map((r, i) => (i ? r : { ...r, colour: "red" })) }), /unknown key/);
        const noOwnerKey = { ...json, pairs: json.pairs.map((p) => (p.roleKey === "OWNER" && p.permissionKey === PERMISSION_KEYS[0] ? { ...p, granted: false } : p)) };
        assert.throws(() => parseAccessSnapshot(noOwnerKey), /OWNER/);
        assert.throws(() => parseAccessSnapshot("not json"), /JSON/);
    });
});

describe("(11) restore", () => {
    test("to the baseline: overrides replaced wholesale, version + 1, audited by the OWNER, no user row changed", async () => {
        await change([REVOKE, OVERRIDES]);
        assert.equal(await version(), 1);
        const usersBefore = await users();
        const result = await restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: OWNER.adminId, reason: "incident 42", apply: true });
        assert.deepEqual({ changed: result.changed, versionBefore: result.versionBefore, versionAfter: result.versionAfter }, { changed: true, versionBefore: 1, versionAfter: 2 });
        assert.deepEqual(result.counts.before.overrides, 2);
        assert.deepEqual(result.counts.after.overrides, 0);
        assert.deepEqual(canonical(await snapshotAccessConfig(prisma)), canonical(baselineSnapshot()));
        assert.equal(await version(), 2);
        assert.deepEqual((await revisions()).map((r) => Number(r.settings_version)), [0, 1], "the before-state of the restore is recorded too");
        const audit = (await restoreAudits()).at(-1);
        assert.deepEqual({ ...audit, new_value: undefined }, { admin_id: OWNER.adminId, action: "ACCESS_CONFIG_RESTORE", previous_status: "v1", new_status: "v2", reason: "incident 42", new_value: undefined });
        assert.match(audit.new_value, /"overrides":2/);
        assert.deepEqual(await users(), usersBefore, "no user row written");
    });

    test("to a revision: that snapshot, minus the restoring OWNER's own overrides", async () => {
        await change(OVERRIDES);                       // v1 (revision 1: the clean baseline)
        await change(REVOKE);                          // v2 (revision 2: the overrides, call_logs.view granted)
        const [, second] = await revisions();
        const result = await restoreAccessConfig(prisma, { source: { revisionId: String(second.id) }, ownerAdminId: OWNER.adminId, reason: "undo revoke", apply: true });
        assert.equal(result.versionAfter, 3);
        assert.equal(result.counts.ownerOverridesRemoved, 1);
        const snapshot = await snapshotAccessConfig(prisma);
        assert.deepEqual(snapshot.overrides.map((o) => `${o.userId}:${o.permissionKey}`), ["u-analyst:reports.daily"]);
        assert.equal(snapshot.pairs.find((p) => p.roleKey === "ANALYST" && p.permissionKey === "call_logs.view").granted, true);
    });

    test("refused without an existing ACTIVE OWNER (another role, an inactive OWNER, an unknown id), for a missing revision, and when a user would be left on a removed role; nothing written", async () => {
        await change(REVOKE);
        const snapshotBefore = await snapshotAccessConfig(prisma);
        const count = async () => [(await revisions()).length, await version(), (await restoreAudits()).length];
        const before = await count();
        for (const ownerAdminId of [ADMIN.adminId, OLD_OWNER.adminId, "u-nobody"]) {
            for (const apply of [false, true]) {
                await assert.rejects(restoreAccessConfig(prisma, { source: "baseline", ownerAdminId, reason: "x", apply }), (error) => error instanceof AccessRestoreError && error.code === "OWNER_REQUIRED", ownerAdminId);
            }
        }
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'INACTIVE' WHERE "admin_id" = 'u-owner'`);
        await assert.rejects(restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: OWNER.adminId, reason: "x", apply: true }), (error) => error.code === "OWNER_REQUIRED");
        await prisma.$executeRawUnsafe(`UPDATE "user" SET "status" = 'ACTIVE' WHERE "admin_id" = 'u-owner'`);
        await assert.rejects(restoreAccessConfig(prisma, { source: { revisionId: "999999" }, ownerAdminId: OWNER.adminId, reason: "x", apply: true }), (error) => error.code === "REVISION_NOT_FOUND");
        await assert.rejects(restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: OWNER.adminId, reason: " ", apply: true }), (error) => error.code === "REASON_REQUIRED");

        await change(`INSERT INTO "access_role" ("key","label","candidate_scope","allocation_target","unallocates_on_role_change") VALUES ('AUDITOR','Auditor','allocated',false,true)`);
        await prisma.user.create({ data: userOf("u-auditor", "AUDITOR", 9) });
        const withCustom = await count();
        await assert.rejects(restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: OWNER.adminId, reason: "x", apply: true }), (error) => error.code === "ROLE_MISSING");
        assert.deepEqual(await count(), withCustom);
        assert.equal(before[1] + 1, withCustom[1]);
        assert.equal((await snapshotAccessConfig(prisma)).roles.length, snapshotBefore.roles.length + 1, "nothing restored");
    });

    test("dry run: the same checks and counts in a READ ONLY transaction; nothing written", async () => {
        await change([REVOKE, OVERRIDES]);
        const before = { snapshot: await snapshotAccessConfig(prisma), revisions: await revisions(), version: await version(), users: await users(), audits: (await restoreAudits()).length };
        const result = await restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: OWNER.adminId, reason: "dry", apply: false });
        assert.deepEqual({ apply: result.apply, versionBefore: result.versionBefore, versionAfter: result.versionAfter }, { apply: false, versionBefore: 1, versionAfter: 2 });
        assert.equal(result.counts.before.overrides, 2);
        assert.deepEqual({ snapshot: await snapshotAccessConfig(prisma), revisions: await revisions(), version: await version(), users: await users(), audits: (await restoreAudits()).length }, before);
    });

    test("restoring what is already there writes nothing", async () => {
        const result = await restoreAccessConfig(prisma, { source: "baseline", ownerAdminId: OWNER.adminId, reason: "noop", apply: true });
        assert.equal(result.changed, false);
        assert.equal(await version(), 0);
        assert.deepEqual(await revisions(), []);
    });
});

describe("break-glass script", () => {
    test("is wired to no npm script or deploy file; refuses bad arguments before touching a database", () => {
        const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
        for (const command of Object.values(packageJson.scripts)) assert.doesNotMatch(command, /accessBreakGlass|accessConfigRestore/);
        for (const file of ["vercel.json", "Dockerfile", "Dockerfile.worker", "prisma7.config.ts"]) {
            const full = path.join(ROOT, file);
            if (fs.existsSync(full)) assert.doesNotMatch(fs.readFileSync(full, "utf8"), /accessBreakGlass|accessConfigRestore/, file);
        }
        const run = (args) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "accessBreakGlass.js"), ...args], {
            env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DOTENV_CONFIG_PATH: "does-not-exist.env", DOTENV_CONFIG_QUIET: "true" },
            encoding: "utf8",
            timeout: 30_000,
        });
        for (const [args, message] of [
            [[], /--owner-email is required/],
            [["--owner-email", "a@example.invalid", "--reason", "x"], /exactly one of --to-baseline or --revision/],
            [["--owner-email", "a@example.invalid", "--to-baseline", "--revision", "1", "--reason", "x"], /exactly one/],
            [["--owner-email", "a@example.invalid", "--revision", "abc", "--reason", "x"], /digits/],
            [["--owner-email", "a@example.invalid", "--to-baseline"], /--reason is required/],
        ]) {
            const result = run(args);
            assert.equal(result.status, 1, args.join(" "));
            assert.match(result.stderr, message);
            assert.doesNotMatch(result.stderr + result.stdout, /a@example\.invalid/, "no email printed");
        }
    });
});
