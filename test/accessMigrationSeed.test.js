// Phase 2 (access-notification-audit.md sections 5, 7.4, 8): migration
// 20261201120000_access_management_tables and the insert-only seed (src/access/accessBaselineSeed.js,
// scripts/seedAccessBaseline.js), rehearsed on PGlite only. No real database is reached.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createTestDatabase, migrationNames } from "./helpers/pgliteDatabase.js";
import { PERMISSION_KEYS } from "../src/access/permissionCatalog.js";
import { BASELINE_ROLES, BASELINE_ROLE_ATTRIBUTES, BASELINE_ROLE_PERMISSIONS, BASELINE_UNALLOCATING_ROLES } from "../src/access/permissionBaseline.js";
import { ACCESS_SETTINGS_BASELINE_VERSION, AccessSeedError, SYSTEM_ROLE_LABELS, buildBaselineSeed, seedAccessBaseline } from "../src/access/accessBaselineSeed.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const MIGRATION = "20261201120000_access_management_tables";
const SQL = fs.readFileSync(path.join(ROOT, "prisma", "migrations", MIGRATION, "migration.sql"), "utf8");
const NEW_TABLES = [
    "access_config_revision",
    "access_role",
    "access_role_permission",
    "access_settings_version",
    "notification_recipient_rule",
    "notification_type_setting",
    "user_permission_override",
];

const previousMigration = () => {
    const names = migrationNames();
    const index = names.indexOf(MIGRATION);
    assert.ok(index > 0, "the migration is in prisma/migrations");
    assert.equal(index, names.length - 1, "it is the latest migration");
    return names[index - 1];
};

// Everything about the public schema that a migration could change, per table.
async function schemaSnapshot(pg) {
    const query = async (sql) => (await pg.query(sql)).rows;
    return {
        tables: (await query(`SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)),
        columns: await query(`
            SELECT table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default, character_maximum_length, numeric_precision, datetime_precision
            FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 3`),
        constraints: await query(`
            SELECT c.conrelid::regclass::text AS table_name, c.conname, c.contype, pg_get_constraintdef(c.oid) AS def
            FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' ORDER BY 1, 2`),
        indexes: await query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`),
        triggers: await query(`
            SELECT t.tgrelid::regclass::text AS table_name, t.tgname, pg_get_triggerdef(t.oid) AS def, t.tgenabled
            FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1, 2`),
        rls: await query(`
            SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relacl::text AS acl
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'S', 'v') ORDER BY 1`),
        types: await query(`
            SELECT t.typname, t.typtype FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
            WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd') ORDER BY 1`),
        functions: await query(`
            SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' ORDER BY 1, 2`),
    };
}

const isNewRelation = (name) => NEW_TABLES.some((table) => name === table || name.startsWith(`${table}_`) || name === `"${table}"`);
const withoutNew = (snapshot) => ({
    tables: snapshot.tables.filter((row) => !NEW_TABLES.includes(row.table_name)),
    columns: snapshot.columns.filter((row) => !NEW_TABLES.includes(row.table_name)),
    constraints: snapshot.constraints.filter((row) => !NEW_TABLES.includes(row.table_name)),
    indexes: snapshot.indexes.filter((row) => !NEW_TABLES.includes(row.tablename)),
    triggers: snapshot.triggers.filter((row) => !NEW_TABLES.includes(row.table_name)),
    rls: snapshot.rls.filter((row) => !isNewRelation(row.relname)),
    types: snapshot.types,
    functions: snapshot.functions,
});

const tableCounts = async (prisma) => {
    const counts = {};
    for (const table of NEW_TABLES) {
        const [row] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}"`);
        counts[table] = row.n;
    }
    return counts;
};

const allRows = async (prisma) => ({
    roles: await prisma.$queryRawUnsafe(`SELECT * FROM "access_role" ORDER BY "key"`),
    pairs: await prisma.$queryRawUnsafe(`SELECT * FROM "access_role_permission" ORDER BY "role_key", "permission_key"`),
    version: await prisma.$queryRawUnsafe(`SELECT * FROM "access_settings_version" ORDER BY "id"`),
});

const grantedByRole = async (prisma) => {
    const rows = await prisma.$queryRawUnsafe(`SELECT "role_key", "permission_key", "granted" FROM "access_role_permission"`);
    const result = {};
    for (const row of rows) {
        result[row.role_key] ??= { granted: new Set(), denied: new Set() };
        result[row.role_key][row.granted ? "granted" : "denied"].add(row.permission_key);
    }
    return result;
};

const seededDatabase = async () => {
    const database = await createTestDatabase();
    await seedAccessBaseline(database.prisma, { apply: true });
    return database;
};

describe(`migration ${MIGRATION}`, () => {
    test("(a) applies cleanly on PGlite and only adds the seven new tables; every pre-existing table, column, constraint, index, trigger, type, function, RLS flag and grant is unchanged; existing rows are untouched", async () => {
        const database = await createTestDatabase({ upTo: previousMigration() });
        try {
            const { pg } = database;
            await pg.exec(`
                INSERT INTO "user" ("admin_id","auth_user_id","name","email","role","status","created_date","updated_date")
                VALUES ('owner-1','00000000-0000-4000-8000-000000000001','Owner','owner@example.invalid','OWNER','ACTIVE','2026-09-01', '2026-09-01'),
                       ('tl-1','00000000-0000-4000-8000-000000000002','Lead','lead@example.invalid','TEAM_LEAD','ACTIVE','2026-09-02', '2026-09-02');
            `);
            const before = await schemaSnapshot(pg);
            const usersBefore = (await pg.query(`SELECT * FROM "user" ORDER BY "admin_id"`)).rows;
            assert.equal(before.tables.filter((row) => NEW_TABLES.includes(row.table_name)).length, 0, "no new table before the migration");

            await pg.exec(SQL);

            const after = await schemaSnapshot(pg);
            assert.deepEqual(withoutNew(after), before, "pre-existing schema objects are identical");
            assert.deepEqual(after.tables.filter((row) => !before.tables.some((old) => old.table_name === row.table_name)).map((row) => row.table_name), NEW_TABLES);
            assert.deepEqual((await pg.query(`SELECT * FROM "user" ORDER BY "admin_id"`)).rows, usersBefore, "existing rows unchanged");
            for (const table of NEW_TABLES) {
                assert.equal((await pg.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n, 0, `${table} is empty: the migration writes no row`);
            }
            // user.role stays TEXT, with no new constraint.
            const role = after.columns.find((row) => row.table_name === "user" && row.column_name === "role");
            assert.equal(role.data_type, "text");
            // No foreign key from a new table to an existing table.
            const foreignKeys = after.constraints.filter((row) => NEW_TABLES.includes(row.table_name) && row.contype === "f");
            assert.deepEqual(foreignKeys.map((row) => row.def.match(/REFERENCES (\S+)\(/)[1]).sort(), ["access_role", "notification_type_setting"]);
        } finally {
            await database.close();
        }
    });

    test("RLS is on and Supabase's API roles hold no privilege on the new tables or the revision sequence", async () => {
        const { pg, close } = await createTestDatabase();
        try {
            for (const table of NEW_TABLES) {
                const [row] = (await pg.query(`SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${table}`])).rows;
                assert.equal(row.relrowsecurity, true, `${table} has RLS`);
                for (const role of ["anon", "authenticated"]) {
                    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
                        const [grant] = (await pg.query(`SELECT has_table_privilege($1, $2, $3) AS ok`, [role, `public.${table}`, privilege])).rows;
                        assert.equal(grant.ok, false, `${role} ${privilege} ${table}`);
                    }
                }
            }
            for (const role of ["anon", "authenticated"]) {
                const [grant] = (await pg.query(`SELECT has_sequence_privilege($1, 'public.access_config_revision_id_seq', 'USAGE') AS ok`, [role])).rows;
                assert.equal(grant.ok, false);
            }
        } finally {
            await close();
        }
    });

    test("(f) is idempotent: applying it twice is harmless and changes nothing", async () => {
        const { pg, close } = await createTestDatabase();
        try {
            const once = await schemaSnapshot(pg);
            await pg.exec(SQL);
            await pg.exec(SQL);
            assert.deepEqual(await schemaSnapshot(pg), once);
        } finally {
            await close();
        }
    });

    test("runs on plain PostgreSQL without Supabase's API roles", async () => {
        const database = await createTestDatabase({ upTo: previousMigration() });
        try {
            const { pg } = database;
            await pg.exec(`
                DROP OWNED BY anon, authenticated;
                DROP ROLE anon;
                DROP ROLE authenticated;
            `);
            await pg.exec(SQL);
            await pg.exec(SQL);
            const [row] = (await pg.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`, [NEW_TABLES])).rows;
            assert.equal(row.n, NEW_TABLES.length);
        } finally {
            await database.close();
        }
    });

    test("check constraints refuse malformed rows (scope, effect, kind, single version row)", async () => {
        const { pg, close } = await createTestDatabase();
        try {
            await assert.rejects(pg.exec(`INSERT INTO "access_role" ("key","label","candidate_scope","unallocates_on_role_change") VALUES ('X','X','everything',false)`));
            await assert.rejects(pg.exec(`INSERT INTO "access_role" ("key","label","unallocates_on_role_change") VALUES ('','X',false)`));
            await assert.rejects(pg.exec(`INSERT INTO "user_permission_override" ("user_id","permission_key","effect","set_by") VALUES ('u','k','ALLOW','o')`));
            await assert.rejects(pg.exec(`INSERT INTO "access_settings_version" ("id","version") VALUES (2, 0)`));
            await assert.rejects(pg.exec(`INSERT INTO "access_settings_version" ("id","version") VALUES (1, -1)`));
            await pg.exec(`INSERT INTO "notification_type_setting" ("type_code") VALUES ('T')`);
            await assert.rejects(pg.exec(`INSERT INTO "notification_recipient_rule" ("type_code","kind","subject","effect") VALUES ('T','GROUP','X','INCLUDE')`));
            await assert.rejects(pg.exec(`INSERT INTO "notification_recipient_rule" ("type_code","kind","subject","effect") VALUES ('T','ROLE','X','ALLOW')`));
            await assert.rejects(pg.exec(`INSERT INTO "access_role_permission" ("role_key","permission_key","granted") VALUES ('NOPE','k',true)`), "pair needs an existing role");
        } finally {
            await close();
        }
    });
});

describe("access baseline seed (insert-only)", () => {
    test("the seed is built from the Phase 1 baseline: six system roles, every (role, key) pair, OWNER all true", () => {
        const seed = buildBaselineSeed();
        assert.equal(seed.roles.length, 6);
        assert.equal(seed.pairs.length, 6 * PERMISSION_KEYS.length);
        assert.equal(seed.version.version, ACCESS_SETTINGS_BASELINE_VERSION);
        assert.ok(seed.pairs.filter((pair) => pair.roleKey === "OWNER").every((pair) => pair.granted));
    });

    test("(b) seeded permissions equal the baseline for every pair; role attributes, labels, flags and the settings version equal the baseline", async () => {
        const { prisma, close } = await seededDatabase();
        try {
            const counts = await tableCounts(prisma);
            assert.equal(counts.access_role, 6);
            assert.equal(counts.access_role_permission, 6 * PERMISSION_KEYS.length);
            assert.equal(counts.access_settings_version, 1);
            for (const table of ["user_permission_override", "notification_type_setting", "notification_recipient_rule", "access_config_revision"]) {
                assert.equal(counts[table], 0, `${table} is not seeded (no override, no custom role, notifications later)`);
            }

            const byRole = await grantedByRole(prisma);
            assert.deepEqual(Object.keys(byRole).sort(), [...BASELINE_ROLES].sort());
            for (const role of BASELINE_ROLES) {
                const expected = new Set(BASELINE_ROLE_PERMISSIONS[role]);
                assert.deepEqual([...byRole[role].granted].sort(), [...expected].sort(), `${role} granted`);
                assert.deepEqual([...byRole[role].denied].sort(), PERMISSION_KEYS.filter((key) => !expected.has(key)).sort(), `${role} denied`);
            }
            assert.equal(byRole.OWNER.denied.size, 0);
            assert.equal(byRole.OWNER.granted.size, PERMISSION_KEYS.length);

            const roles = await prisma.$queryRawUnsafe(`SELECT * FROM "access_role"`);
            for (const row of roles) {
                assert.deepEqual(
                    { candidateScope: row.candidate_scope, allocationTarget: row.allocation_target },
                    { ...BASELINE_ROLE_ATTRIBUTES[row.key] },
                    `${row.key} attributes`
                );
                assert.equal(row.unallocates_on_role_change, BASELINE_UNALLOCATING_ROLES.includes(row.key), `${row.key} unallocates`);
                assert.equal(row.is_system, true);
                assert.equal(row.is_protected, ["OWNER", "ADMIN"].includes(row.key));
                assert.equal(row.label, SYSTEM_ROLE_LABELS[row.key]);
            }
            assert.deepEqual(roles.filter((row) => row.unallocates_on_role_change).map((row) => row.key).sort(), ["JOB_HANDLER", "REGISTRATION_DESK"]);

            const [version] = await prisma.$queryRawUnsafe(`SELECT "id", "version" FROM "access_settings_version"`);
            assert.equal(Number(version.id), 1);
            assert.equal(Number(version.version), ACCESS_SETTINGS_BASELINE_VERSION);
        } finally {
            await close();
        }
    });

    test("(c) re-running the seed changes nothing: counts and every row (timestamps included) are identical", async () => {
        const { prisma, close } = await seededDatabase();
        try {
            const before = await allRows(prisma);
            const result = await seedAccessBaseline(prisma, { apply: true });
            assert.deepEqual(result.inserted, {
                rolesInserted: [],
                pairsInserted: 0,
                pairsInsertedByRole: Object.fromEntries(BASELINE_ROLES.map((role) => [role, 0])),
                versionInserted: false,
            });
            await seedAccessBaseline(prisma, { apply: true });
            assert.deepEqual(await allRows(prisma), before);
        } finally {
            await close();
        }
    });

    test("(d) a pair set to granted=false, a renamed label, a changed attribute and a bumped version are never overwritten or re-added", async () => {
        const { prisma, close } = await seededDatabase();
        try {
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'ANALYST' AND "permission_key" = 'candidates.view'`);
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = true WHERE "role_key" = 'JOB_HANDLER' AND "permission_key" = 'reports.daily'`);
            await prisma.$executeRawUnsafe(`UPDATE "access_role" SET "label" = 'Senior Lead', "allocation_target" = false WHERE "key" = 'TEAM_LEAD'`);
            await prisma.$executeRawUnsafe(`UPDATE "access_settings_version" SET "version" = 7`);
            const before = await allRows(prisma);

            const result = await seedAccessBaseline(prisma, { apply: true });
            assert.equal(result.inserted.pairsInserted, 0);
            assert.deepEqual(result.inserted.rolesInserted, []);
            assert.equal(result.inserted.versionInserted, false);
            assert.equal(result.after.byRole.ANALYST.pairsDifferent, 1, "reported, not changed");
            assert.equal(result.after.byRole.JOB_HANDLER.pairsDifferent, 1);
            assert.equal(result.after.byRole.TEAM_LEAD.roleRowDifferent, true);
            assert.equal(result.after.version, 7);

            assert.deepEqual(await allRows(prisma), before, "nothing changed");
            const [pair] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n, bool_or("granted") AS granted FROM "access_role_permission" WHERE "role_key" = 'ANALYST' AND "permission_key" = 'candidates.view'`);
            assert.deepEqual({ n: pair.n, granted: pair.granted }, { n: 1, granted: false }, "still one row, still false");
        } finally {
            await close();
        }
    });

    test("(e) a deleted pair and a deleted version row are re-inserted from the baseline; no other row is altered; a partially seeded table is completed", async () => {
        const { prisma, close } = await seededDatabase();
        try {
            await prisma.$executeRawUnsafe(`UPDATE "access_role_permission" SET "granted" = false WHERE "role_key" = 'ADMIN' AND "permission_key" = 'audit_logs.export'`);
            const before = await allRows(prisma);
            await prisma.$executeRawUnsafe(`DELETE FROM "access_role_permission" WHERE "role_key" = 'JOB_HANDLER' AND "permission_key" IN ('jobs.view', 'reports.daily')`);

            const dryRun = await seedAccessBaseline(prisma);
            assert.equal(dryRun.before.byRole.JOB_HANDLER.pairsMissing, 2);
            assert.equal(dryRun.inserted, undefined, "dry run inserts nothing");
            assert.equal((await tableCounts(prisma)).access_role_permission, 6 * PERMISSION_KEYS.length - 2);

            const result = await seedAccessBaseline(prisma, { apply: true });
            assert.equal(result.inserted.pairsInserted, 2);
            assert.equal(result.inserted.pairsInsertedByRole.JOB_HANDLER, 2);
            const after = await allRows(prisma);
            const strip = (rows) => rows.map(({ created_at: _c, updated_at: _u, ...rest }) => rest);
            assert.deepEqual(strip(after.pairs), strip(before.pairs), "re-inserted with the baseline value (jobs.view true, reports.daily false)");
            const untouched = (rows) => rows.filter((row) => !(row.role_key === "JOB_HANDLER" && ["jobs.view", "reports.daily"].includes(row.permission_key)));
            assert.deepEqual(untouched(after.pairs), untouched(before.pairs), "other rows identical, timestamps included");
            assert.deepEqual(after.roles, before.roles);
            assert.equal(after.pairs.find((row) => row.role_key === "ADMIN" && row.permission_key === "audit_logs.export").granted, false, "admin change kept");

            // Partial seed: only some roles and pairs exist (an interrupted or older seed).
            await prisma.$executeRawUnsafe(`DELETE FROM "access_role" WHERE "key" IN ('ANALYST', 'REGISTRATION_DESK')`);
            await prisma.$executeRawUnsafe(`DELETE FROM "access_settings_version"`);
            const partial = await seedAccessBaseline(prisma, { apply: true });
            assert.deepEqual(partial.inserted.rolesInserted.sort(), ["ANALYST", "REGISTRATION_DESK"]);
            assert.equal(partial.inserted.pairsInserted, 2 * PERMISSION_KEYS.length);
            assert.equal(partial.inserted.versionInserted, true);
            const byRole = await grantedByRole(prisma);
            for (const role of ["ANALYST", "REGISTRATION_DESK"]) {
                assert.deepEqual([...byRole[role].granted].sort(), [...BASELINE_ROLE_PERMISSIONS[role]].sort());
            }
            assert.equal(Number((await prisma.$queryRawUnsafe(`SELECT "version" FROM "access_settings_version"`))[0].version), ACCESS_SETTINGS_BASELINE_VERSION);
        } finally {
            await close();
        }
    });

    test("dry run is read-only: on an empty schema it reports every row as missing and writes nothing", async () => {
        const { prisma, close } = await createTestDatabase();
        try {
            const result = await seedAccessBaseline(prisma);
            assert.equal(result.apply, false);
            for (const role of BASELINE_ROLES) {
                assert.equal(result.before.byRole[role].pairsMissing, PERMISSION_KEYS.length);
                assert.equal(result.before.byRole[role].baselineGranted, BASELINE_ROLE_PERMISSIONS[role].length);
                assert.equal(result.before.byRole[role].roleRowPresent, false);
            }
            assert.equal(result.before.versionRowPresent, false);
            assert.deepEqual(Object.values(await tableCounts(prisma)), NEW_TABLES.map(() => 0));
        } finally {
            await close();
        }
    });

    test("refuses with TABLES_MISSING (and writes nothing) when the migration has not been applied", async () => {
        const database = await createTestDatabase({ upTo: previousMigration() });
        try {
            for (const apply of [false, true]) {
                await assert.rejects(seedAccessBaseline(database.prisma, { apply }), (error) => error instanceof AccessSeedError && error.code === "TABLES_MISSING");
            }
            const [row] = (await database.pg.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)`, [NEW_TABLES])).rows;
            assert.equal(row.n, 0);
        } finally {
            await database.close();
        }
    });

    // PGlite is one session, so the two transactions run one after the other; on PostgreSQL a real race
    // is resolved by the primary keys and ON CONFLICT DO NOTHING.
    test("two seeds started together insert each row exactly once", async () => {
        const { prisma, close } = await createTestDatabase();
        try {
            await Promise.all([seedAccessBaseline(prisma, { apply: true }), seedAccessBaseline(prisma, { apply: true })]);
            const counts = await tableCounts(prisma);
            assert.equal(counts.access_role, 6);
            assert.equal(counts.access_role_permission, 6 * PERMISSION_KEYS.length);
            assert.equal(counts.access_settings_version, 1);
        } finally {
            await close();
        }
    });
});

describe("isolation: only createApp.js and routes/auth.js use src/access; nothing outside src/access names the new tables or the seed", () => {
    const sourceFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return /\.(m?js|ts)$/.test(entry.name) ? [full] : [];
    });

    // Phase 3: exactly these two files import src/access (shadow mode and /auth/me `permissions`); a third
    // importer fails. No file outside src/access names a new table or model (the SQL stays in src/access).
    // Phase 9: notificationService.js reads the notification recipient rules (src/access/notificationRecipientRules.js).
    // Phase 8 step 2-3: requireActiveUser, dailyReportService, retiredRoleService, userAccountService, userProvisioningService,
    // candidateAccess, candidateListFilters and workAllocationService read role validation / stored role attributes from roleValidation.js.
    const ALLOWED_ACCESS_IMPORTERS = [
        "src/createApp.js",
        "src/middleware/requireActiveUser.js",
        "src/routes/accessManagement.js",
        "src/routes/auth.js",
        "src/services/candidateAccess.js",
        "src/services/candidateListFilters.js",
        "src/services/dailyReportService.js",
        "src/services/notificationService.js",
        "src/services/retiredRoleService.js",
        "src/services/userAccountService.js",
        "src/services/userProvisioningService.js",
        "src/services/workAllocationService.js",
    ];
    test("only src/createApp.js and src/routes/auth.js import src/access; no file under src/ (outside src/access) or api/ names a new table", () => {
        const files = [...sourceFiles(path.join(ROOT, "src")), ...sourceFiles(path.join(ROOT, "api"))]
            .filter((file) => !file.startsWith(path.join(ROOT, "src", "access") + path.sep));
        const relative = (file) => path.relative(ROOT, file).split(path.sep).join("/");
        const importers = files.filter((file) => /from\s+["'][^"']*\/access\/|import\(\s*["'][^"']*\/access\//.test(fs.readFileSync(file, "utf8")));
        assert.deepEqual(importers.map(relative).sort(), ALLOWED_ACCESS_IMPORTERS);
        const naming = files.filter((file) => {
            const text = fs.readFileSync(file, "utf8");
            return NEW_TABLES.some((table) => text.includes(`"${table}"`) || text.includes(`'${table}'`))
                || /\b(accessRole|accessRolePermission|userPermissionOverride|notificationTypeSetting|notificationRecipientRule|accessConfigRevision|accessSettingsVersion)\b/.test(text);
        });
        assert.deepEqual(naming.map(relative), []);
    });

    // Phase 4a: src/access may write the F2 alert (through src/services/notificationEvents.js), but no file
    // under src/access except the seed module issues INSERT, UPDATE or DELETE against the seven access tables.
    // Phase 6a: plus the writer helper and the restore (accessConfigWriter.js, accessConfigRestore.js).
    test("no file under src/access except accessBaselineSeed.js, accessConfigRestore.js and accessConfigWriter.js writes the access tables", () => {
        const accessDir = path.join(ROOT, "src", "access");
        const writes = new RegExp(`(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+"?(${NEW_TABLES.join("|")})"?\\b`, "i");
        const writers = sourceFiles(accessDir).filter((file) => writes.test(fs.readFileSync(file, "utf8")));
        assert.deepEqual(writers.map((file) => path.relative(ROOT, file).split(path.sep).join("/")).sort(), ["src/access/accessBaselineSeed.js", "src/access/accessConfigRestore.js", "src/access/accessConfigWriter.js", "src/access/accessManagement.js", "src/access/accessRoles.js"]);
    });

    test("no npm script, Prisma config or deploy file runs the seed", () => {
        const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
        assert.equal(packageJson.prisma, undefined, "no prisma.seed hook");
        for (const command of Object.values(packageJson.scripts)) assert.doesNotMatch(command, /seedAccessBaseline|accessBaselineSeed/);
        for (const file of ["prisma7.config.ts", "vercel.json", "Dockerfile", "Dockerfile.worker"]) {
            const full = path.join(ROOT, file);
            if (fs.existsSync(full)) assert.doesNotMatch(fs.readFileSync(full, "utf8"), /seedAccessBaseline|accessBaselineSeed|seed/i, file);
        }
    });
});
