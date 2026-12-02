// Phase 1 parity (access-notification-audit.md sections 4.2, 4.4, 4.5, 8.2): the code baseline in
// src/access/ equals what the code does today, for every role, with no database.
//
// The route x role matrix is GENERATED from the real Express routers: the routers are walked (the
// mount path of every router.use is recorded by wrapping Router.prototype.use in this process only),
// every requireRole gate on the way to each route is found by its source text, and each gate is
// called with a fake req.user per role. Nothing in src/ is changed or tagged for this.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";

import { createAdminRouter } from "../src/routes/admin.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { createAuthenticateIdentity, createRequireActiveUser } from "../src/middleware/requireActiveUser.js";
import { ALL_ROLES, RETIRED_ROLES, USER_MANAGER_ROLES, hasRole, isValidRole, requireRole } from "../src/middleware/requireRole.js";
import { candidateScope, isCandidateScoped } from "../src/services/candidateAccess.js";
import { resolveOverviewView } from "../src/services/overviewService.js";
import { canSeeAllocatedTo, visibleAllocatedTo } from "../src/services/candidateAllocationVisibility.js";
import { filterAccess, listCandidateFilterOptions } from "../src/services/candidateListFilters.js";
import { DOCUMENTS_VERIFIER_ROLES, DETAILS_VERIFIER_ROLES, mayVerify as codeMayVerify } from "../src/services/candidateVerificationService.js";
import { VISA_SUBMISSION_DOCUMENT_TYPE, VISA_SUBMISSION_ROLES } from "../src/config/visaSubmission.js";
import { CANDIDATE_STAGES, REGISTRATION_DOCUMENT_TYPES as CODE_REGISTRATION_DOCUMENT_TYPES } from "../src/services/candidateService.js";
import { SUFFIX_EDITOR_ROLES } from "../src/services/importJobGroups.js";
import { UNALLOCATING_ROLES, allocationTargetRoles, unallocateForRoleChange } from "../src/services/workAllocationService.js";
import { previewRollback } from "../src/services/candidateImportRollback.js";
import { CANDIDATE_IMPORT_ROLES } from "../src/routes/candidateImport.js";

import { COVERAGE, PERMISSIONS, PERMISSION_KEYS, canGrant, coveredKeys, covers } from "../src/access/permissionCatalog.js";
import {
    BASELINE_ROLES, BASELINE_ROLE_ATTRIBUTES, BASELINE_ROLE_PERMISSIONS, BASELINE_UNALLOCATING_ROLES, IMPORT_ROLLBACK_OVERRIDE_ROLE, baselineAttributes, baselinePermissions,
} from "../src/access/permissionBaseline.js";
import { ADMIN_ROUTE_PERMISSIONS, AUTH_ROUTE_ACCESS, ROUTE_ACCESS, meetsRequirements } from "../src/access/routePermissions.js";
import {
    REGISTRATION_DOCUMENT_TYPES, REGISTRATION_STAGE, VISA_DOCUMENT_TYPE, allocatedToRolesFor, candidatePagePermissionsFor, candidateScopeFor, candidateViewFor, documentUploadFor,
    filterAccessFor, mayUpdateStage, mayVerify, overviewViewFor,
} from "../src/access/permissionRules.js";

// The six roles, a retired one and an unknown one: the last two must be refused everywhere.
const UNKNOWN_ROLE = "SUPERVISOR";
const ROLES_UNDER_TEST = [...ALL_ROLES, RETIRED_ROLES.MANAGER, UNKNOWN_ROLE];
const userOf = (role) => ({ adminId: `u-${role.toLowerCase()}`, authUserId: `auth-${role}`, email: `${role}@example.invalid`, name: role, role, status: "ACTIVE" });

// ---------------------------------------------------------------- router introspection

const GATE_SOURCE = requireRole([]).toString();
const isRoleGate = (fn) => typeof fn === "function" && fn.toString() === GATE_SOURCE;
const [AUTHENTICATE_SOURCE, LOAD_ACTIVE_USER_SOURCE] = createRequireActiveUser({}).map((fn) => fn.toString());
const isLoadActiveUser = (fn) => typeof fn === "function" && fn.toString() === LOAD_ACTIVE_USER_SOURCE;
const isAuthenticate = (fn) => typeof fn === "function" && fn.toString() === AUTHENTICATE_SOURCE && createAuthenticateIdentity({}).toString() === AUTHENTICATE_SOURCE;

const routerProto = express.Router.prototype;
const originalUse = routerProto.use;
function recordMountPaths() {
    routerProto.use = function use(...args) {
        const mountPath = typeof args[0] === "string" ? args[0] : "/";
        const before = this.stack.length;
        const result = originalUse.apply(this, args);
        for (const layer of this.stack.slice(before)) layer.mountPath = mountPath;
        return result;
    };
}
const restoreUse = () => { routerProto.use = originalUse; };

const joinPath = (...parts) => {
    const joined = parts.join("/").replace(/\/+/g, "/");
    return joined.length > 1 ? joined.replace(/\/$/, "") : joined;
};
const under = (path, mount) => mount === "/" || path === mount || path.startsWith(`${mount}/`);

// Every route of `router` (recursing into mounted routers): { method, path, gates, guards }. `gates`:
// every requireRole on the way, in order; `guards`: every other middleware/handler function on the way.
function walk(router, prefix = "", inherited = { gates: [], guards: [] }) {
    const routes = [];
    const scoped = [];
    const applying = (path) => scoped.filter((s) => under(path, s.mount));
    for (const layer of router.stack) {
        if (layer.route) {
            const own = layer.route.stack.map((l) => l.handle);
            const from = applying(layer.route.path);
            const gates = [...inherited.gates, ...from.filter((s) => s.gate).map((s) => s.fn), ...own.filter(isRoleGate)];
            const guards = [...inherited.guards, ...from.filter((s) => !s.gate).map((s) => s.fn), ...own.filter((fn) => !isRoleGate(fn))];
            for (const method of Object.keys(layer.route.methods).filter((m) => m !== "_all")) {
                routes.push({ method: method.toUpperCase(), path: joinPath(prefix, layer.route.path), gates, guards });
            }
        } else if (Array.isArray(layer.handle?.stack)) {
            const from = applying(layer.mountPath);
            routes.push(...walk(layer.handle, joinPath(prefix, layer.mountPath), {
                gates: [...inherited.gates, ...from.filter((s) => s.gate).map((s) => s.fn)],
                guards: [...inherited.guards, ...from.filter((s) => !s.gate).map((s) => s.fn)],
            }));
        } else {
            scoped.push({ mount: layer.mountPath ?? "/", fn: layer.handle, gate: isRoleGate(layer.handle) });
        }
    }
    return routes;
}

// Calls one middleware the way Express would; resolves { next: true } or { status, body }.
function invoke(fn, req) {
    return new Promise((resolve, reject) => {
        const res = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(body) { resolve({ status: this.statusCode, body }); return this; },
        };
        Promise.resolve(fn(req, res, (error) => (error ? reject(error) : resolve({ next: true })))).catch(reject);
    });
}

// Today's answer for (route, role): every requireRole gate on the way lets the user through.
async function codeAllows(route, role) {
    for (const gate of route.gates) {
        const outcome = await invoke(gate, { user: userOf(role) });
        if (!outcome.next) {
            assert.equal(outcome.status, 403, `${route.method} ${route.path}: a gate refused ${role} with ${outcome.status}`);
            return false;
        }
    }
    return true;
}
const baselineAllows = (requirements, role) => meetsRequirements(baselinePermissions(role), requirements);

const usersDb = (users) => ({ user: { findUnique: async ({ where }) => users.find((u) => u.authUserId === where.authUserId) ?? null } });
const noLimit = (req, res, next) => next();

let adminRoutes;
let authRoutes;
before(() => {
    recordMountPaths();
    try {
        // The real requireActiveUser (no Supabase: a fake verifier; no database: a fake user lookup).
        const db = usersDb(ROLES_UNDER_TEST.map(userOf));
        const verifyAccessToken = async () => null;
        adminRoutes = walk(createAdminRouter({ db, bucket: {}, verifyAccessToken, apiLimiter: noLimit }), "/api/admin");
        authRoutes = walk(createAuthRouter({ db, verifyAccessToken, apiLimiter: noLimit }), "/auth");
    } finally {
        restoreUse();
    }
});
after(restoreUse);

const routeKey = (route) => `${route.method} ${route.path}`;

describe("generated route x role matrix (/api/admin)", () => {
    test("the walk found the routers and their gates", () => {
        assert.ok(adminRoutes.length >= 100, `found ${adminRoutes.length} routes`);
        const keys = adminRoutes.map(routeKey);
        assert.equal(new Set(keys).size, keys.length, "no route is registered twice");
        for (const sample of ["GET /api/admin/users", "PUT /api/admin/settings/sheet-sync/destination", "POST /api/admin/settings/sheet-sync/import/:importId/rollback", "PUT /api/admin/settings/form-branding"]) {
            assert.ok(keys.includes(sample), `${sample} found`);
        }
    });

    test("every route sits behind requireActiveUser (so a retired or unknown role reaches none)", () => {
        for (const route of adminRoutes) assert.ok(route.guards.some(isLoadActiveUser), `${routeKey(route)} has no requireActiveUser`);
    });

    test("every route applies a role check and has a permission mapping; no mapping is stale", () => {
        const unprotected = adminRoutes.filter((route) => route.gates.length === 0).map(routeKey);
        assert.deepEqual(unprotected, [], "routes without any requireRole");
        const unmapped = adminRoutes.map(routeKey).filter((key) => !Object.hasOwn(ADMIN_ROUTE_PERMISSIONS, key));
        assert.deepEqual(unmapped, [], "routes without a permission mapping");
        const live = new Set(adminRoutes.map(routeKey));
        assert.deepEqual(Object.keys(ADMIN_ROUTE_PERMISSIONS).filter((key) => !live.has(key)), [], "mappings without a route");
        for (const [key, requirements] of Object.entries(ADMIN_ROUTE_PERMISSIONS)) {
            for (const permission of requirements.flat()) assert.ok(Object.hasOwn(PERMISSIONS, permission), `${key}: ${permission} is not in the catalog`);
        }
    });

    test("for every route and every role, the baseline gives exactly today's requireRole result", async () => {
        const mismatches = [];
        for (const route of adminRoutes) {
            for (const role of ROLES_UNDER_TEST) {
                const code = await codeAllows(route, role);
                const baseline = baselineAllows(ADMIN_ROUTE_PERMISSIONS[routeKey(route)] ?? [["<unmapped>"]], role);
                if (code !== baseline) mismatches.push(`${routeKey(route)} ${role}: code ${code ? "allows" : "denies"}, baseline ${baseline ? "allows" : "denies"}`);
            }
        }
        assert.deepEqual(mismatches, []);
    });

    test("a retired MANAGER and an unknown role are refused on every route by the role gates too", async () => {
        for (const route of adminRoutes) {
            for (const role of [RETIRED_ROLES.MANAGER, UNKNOWN_ROLE]) assert.equal(await codeAllows(route, role), false, `${routeKey(route)} ${role}`);
        }
    });
});

describe("requireActiveUser and /auth", () => {
    test("every /auth route is classified; ACTIVE_USER routes run requireActiveUser, IDENTITY_ONLY ones only the identity", () => {
        const found = Object.fromEntries(authRoutes.map((route) => [routeKey(route), route.guards.some(isLoadActiveUser) ? ROUTE_ACCESS.ACTIVE_USER : route.guards.some(isAuthenticate) ? ROUTE_ACCESS.IDENTITY_ONLY : "NONE"]));
        assert.deepEqual(found, { ...AUTH_ROUTE_ACCESS });
        for (const route of authRoutes) assert.deepEqual(route.gates, [], `${routeKey(route)} applies no role tier`);
    });

    test("the requireActiveUser on /auth/me and on /api/admin admits the six roles and refuses MANAGER, unknown and inactive accounts", async () => {
        const users = [...ROLES_UNDER_TEST.map(userOf), { ...userOf("ADMIN"), authUserId: "auth-inactive", status: "INACTIVE" }];
        const db = usersDb(users);
        const routers = [
            ["/auth/me", walk(createAuthRouter({ db, verifyAccessToken: async () => null, apiLimiter: noLimit }), "/auth").find((r) => routeKey(r) === "GET /auth/me")],
            ["/api/admin", { guards: createRequireActiveUser({ db, verifyAccessToken: async () => null }) }],
        ];
        for (const [label, route] of routers) {
            const loadActiveUser = route.guards.find(isLoadActiveUser);
            for (const role of ROLES_UNDER_TEST) {
                const outcome = await invoke(loadActiveUser, { identity: { authUserId: `auth-${role}` } });
                const expected = BASELINE_ROLES.includes(role);
                assert.equal(Boolean(outcome.next), expected, `${label} ${role}`);
                assert.equal(baselinePermissions(role).size > 0, expected, `baseline ${role}`);
                assert.equal(isValidRole(role), expected);
                if (!expected) assert.deepEqual([outcome.status, outcome.body.code], [403, "ROLE_NOT_SUPPORTED"], `${label} ${role}`);
            }
            const inactive = await invoke(loadActiveUser, { identity: { authUserId: "auth-inactive" } });
            assert.deepEqual([inactive.status, inactive.body.code], [403, "ACCOUNT_NOT_ACTIVE"]);
        }
    });
});

// ---------------------------------------------------------------- rules that are not plain allow/deny

describe("multi-level rules: baseline versus code, for every role", () => {
    test("baseline roles are exactly the supported roles", () => {
        assert.deepEqual([...BASELINE_ROLES].sort(), [...ALL_ROLES].sort());
        assert.deepEqual(Object.keys(BASELINE_ROLE_PERMISSIONS).sort(), [...ALL_ROLES].sort());
        assert.deepEqual(Object.keys(BASELINE_ROLE_ATTRIBUTES).sort(), [...ALL_ROLES].sort());
        assert.equal(baselinePermissions(RETIRED_ROLES.MANAGER).size, 0);
        assert.equal(baselineAttributes(UNKNOWN_ROLE), null);
    });

    test("candidate scope (candidateAccess.js) equals the candidate_scope attribute; unknown roles get none", () => {
        const codeScope = (user) => {
            if (!isCandidateScoped(user)) return "all";
            const where = candidateScope(user);
            return where.allocation ? (assert.deepEqual(where, { allocation: { is: { analystId: user.adminId } } }), "allocated") : (assert.deepEqual(where, { passportId: { in: [] } }), "none");
        };
        for (const role of ROLES_UNDER_TEST) assert.equal(codeScope(userOf(role)), candidateScopeFor(baselineAttributes(role)), role);
    });

    test("Overview: system, full, own and 403 (overviewService.js resolveOverviewView)", () => {
        for (const role of ROLES_UNDER_TEST) {
            for (const requested of [null, "mine", "full"]) {
                assert.deepEqual(overviewViewFor(baselinePermissions(role), requested), resolveOverviewView(userOf(role), requested), `${role} view=${requested}`);
            }
        }
    });

    test("Allocated To: all, staff, analysts and none (candidateAllocationVisibility.js)", () => {
        const holders = [...ROLES_UNDER_TEST].map((role) => ({ adminId: `h-${role}`, name: role, role }));
        for (const role of ROLES_UNDER_TEST) {
            const roles = allocatedToRolesFor(baselinePermissions(role));
            assert.equal(canSeeAllocatedTo(role), roles !== undefined, `${role} gets the field`);
            const expected = roles === undefined ? undefined : holders.filter((h) => roles === null || roles.includes(h.role));
            assert.deepEqual(visibleAllocatedTo(role, holders), expected, role);
        }
        assert.equal(allocatedToRolesFor(baselinePermissions("OWNER")), null);
        assert.equal(allocatedToRolesFor(baselinePermissions("ADMIN")), null);
        assert.deepEqual(allocatedToRolesFor(baselinePermissions("TEAM_LEAD")), ["ANALYST", "TEAM_LEAD"]);
        assert.deepEqual(allocatedToRolesFor(baselinePermissions("ANALYST")), ["ANALYST"]);
    });

    test("list filters (candidateListFilters.js filterAccess)", () => {
        for (const role of ROLES_UNDER_TEST) assert.deepEqual(filterAccessFor(baselinePermissions(role)), filterAccess(userOf(role)), role);
    });

    test("documents versus details verification, and the candidate page's permission flags", () => {
        for (const role of ROLES_UNDER_TEST) {
            const perms = baselinePermissions(role);
            for (const kind of ["DOCUMENTS", "DETAILS", "OTHER"]) assert.equal(mayVerify(perms, kind), codeMayVerify(userOf(role), kind), `${role} ${kind}`);
            assert.equal(perms.has("candidates.verify_documents"), hasRole(role, DOCUMENTS_VERIFIER_ROLES), role);
            assert.equal(perms.has("candidates.verify_details"), hasRole(role, DETAILS_VERIFIER_ROLES), role);
            assert.deepEqual(candidatePagePermissionsFor(perms), {
                verifyDocuments: codeMayVerify(userOf(role), "DOCUMENTS"), verifyDetails: codeMayVerify(userOf(role), "DETAILS"), visaSubmission: hasRole(role, VISA_SUBMISSION_ROLES),
            }, role);
        }
    });

    test("visa type: visa.submit equals VISA_SUBMISSION_ROLES; the rules' constants equal the code's", () => {
        for (const role of ROLES_UNDER_TEST) assert.equal(baselinePermissions(role).has("visa.submit"), hasRole(role, VISA_SUBMISSION_ROLES), role);
        assert.equal(VISA_DOCUMENT_TYPE, VISA_SUBMISSION_DOCUMENT_TYPE);
        assert.deepEqual(REGISTRATION_DOCUMENT_TYPES, [...CODE_REGISTRATION_DOCUMENT_TYPES]);
        assert.ok(CANDIDATE_STAGES.includes(REGISTRATION_STAGE));
    });

    test("RD registration view and details-stage limit (route behaviour is in permissionParityRoutes.test.js)", () => {
        assert.equal(candidateViewFor(baselinePermissions("REGISTRATION_DESK")), "registration");
        for (const role of ["OWNER", "ADMIN", "TEAM_LEAD", "ANALYST", "JOB_HANDLER"]) assert.equal(candidateViewFor(baselinePermissions(role)), "full", role);
        for (const stage of CANDIDATE_STAGES) assert.equal(mayUpdateStage(baselinePermissions("REGISTRATION_DESK"), stage), stage === REGISTRATION_STAGE, stage);
        for (const type of [...REGISTRATION_DOCUMENT_TYPES, "MEDICAL", "SCAN", VISA_DOCUMENT_TYPE]) {
            assert.equal(documentUploadFor(baselinePermissions("REGISTRATION_DESK"), type), REGISTRATION_DOCUMENT_TYPES.includes(type) ? "allowed" : "forbidden", type);
        }
    });

    test("import suffix editors (importJobGroups.js) and user managers (requireRole.js)", () => {
        for (const role of ROLES_UNDER_TEST) {
            assert.equal(baselinePermissions(role).has("jobs.edit_import_suffix"), hasRole(role, SUFFIX_EDITOR_ROLES), role);
            assert.equal(baselinePermissions(role).has("users.manage"), USER_MANAGER_ROLES.includes(role), role);
            assert.equal(baselinePermissions(role).has("candidate_import.manage"), hasRole(role, CANDIDATE_IMPORT_ROLES), role);
        }
    });

    test("allocation targets and the Officers filter equal the allocation_target attribute", async () => {
        const targets = BASELINE_ROLES.filter((role) => baselineAttributes(role).allocationTarget);
        assert.deepEqual([...allocationTargetRoles()].sort(), [...targets].sort());
        let officerWhere;
        const db = {
            jobType: { findMany: async () => [] },
            user: { findMany: async ({ where }) => { officerWhere = where; return []; } },
            client: { findMany: async () => [] },
            agent: { findMany: async () => [] },
        };
        await listCandidateFilterOptions({ db, user: userOf("ADMIN") });
        assert.deepEqual([...officerWhere.OR[0].role.in].sort(), [...targets].sort());
    });

    test("a role change unallocates only for RD and JH (ADMIN keeps allocations although it is no allocation target)", async () => {
        assert.deepEqual([...UNALLOCATING_ROLES].sort(), [...BASELINE_UNALLOCATING_ROLES].sort());
        for (const role of ROLES_UNDER_TEST) {
            let touched = false;
            const tx = { candidateAllocation: { findMany: async () => { touched = true; return []; } } };
            await unallocateForRoleChange(tx, { actor: userOf("OWNER"), holder: userOf("ANALYST"), newRole: role });
            assert.equal(touched, BASELINE_UNALLOCATING_ROLES.includes(role), role);
        }
        // Recorded difference from the section 4.4 generalisation ("no allocation_target -> unallocate"):
        const withoutTarget = BASELINE_ROLES.filter((role) => !baselineAttributes(role).allocationTarget);
        assert.deepEqual(withoutTarget.filter((role) => !BASELINE_UNALLOCATING_ROLES.includes(role)), ["OWNER", "ADMIN"]);
    });

    test("import rollback: the importer or an OWNER (candidateImportRollback.js), never another admin", async () => {
        const PASSED = new Error("passed the access check");
        const db = {
            candidateImport: { findUnique: async () => ({ importId: "imp-1", adminId: "u-importer", status: "COMPLETED" }) },
            candidateImportChange: { findMany: async () => { throw PASSED; } },
        };
        const actors = [{ ...userOf("ADMIN"), adminId: "u-importer" }, ...ROLES_UNDER_TEST.map(userOf)];
        for (const actor of actors) {
            const outcome = await previewRollback({ db, actor, importId: "imp-1", keyring: null }).then(() => "passed", (error) => (error === PASSED ? "passed" : `${error.status} ${error.code}`));
            const expected = actor.adminId === "u-importer" || actor.role === IMPORT_ROLLBACK_OVERRIDE_ROLE;
            assert.equal(outcome, expected ? "passed" : "403 NOT_YOUR_IMPORT", `${actor.adminId} ${actor.role}`);
        }
    });
});

// ---------------------------------------------------------------- catalog and coverage (section 4.5)

describe("catalog", () => {
    test("every baseline key is in the catalog; OWNER holds every key", () => {
        for (const [role, keys] of Object.entries(BASELINE_ROLE_PERMISSIONS)) {
            for (const key of keys) assert.ok(Object.hasOwn(PERMISSIONS, key), `${role}: ${key}`);
            assert.equal(new Set(keys).size, keys.length, `${role} lists no key twice`);
        }
        assert.deepEqual([...baselinePermissions("OWNER")].sort(), [...PERMISSION_KEYS].sort());
    });

    test("access.manage and users.manage: OWNER and ADMIN only, not grantable", () => {
        for (const key of ["access.manage", "users.manage"]) {
            assert.equal(PERMISSIONS[key].grantable, false);
            assert.deepEqual(BASELINE_ROLES.filter((role) => baselinePermissions(role).has(key)), ["OWNER", "ADMIN"]);
        }
        assert.deepEqual(PERMISSION_KEYS.filter((key) => !PERMISSIONS[key].grantable).sort(), ["access.manage", "users.manage"]);
    });

    test("every key is enforced by a mapped route or a rule (access.manage: Phase 6b, /settings/access)", () => {
        const RULE_ONLY = ["candidates.filter_allocation", "candidates.filter_job_relations", "candidates.see_allocated_to_all", "candidates.see_allocated_to_staff", "candidates.see_allocated_to_analysts"];
        const used = new Set([...Object.values(ADMIN_ROUTE_PERMISSIONS).flat(2), ...RULE_ONLY]);
        assert.deepEqual(PERMISSION_KEYS.filter((key) => !used.has(key)), []);
    });
});

describe("grant-ceiling coverage (section 4.5)", () => {
    const NARROWER = [...new Set(Object.values(COVERAGE).flat())];

    test("the coverage table names grantable catalog keys only and has no cycle", () => {
        for (const [broad, narrow] of Object.entries(COVERAGE)) {
            for (const key of [broad, ...narrow]) assert.ok(PERMISSIONS[key]?.grantable, key);
            for (const key of narrow) assert.ok(!coveredKeys(key).has(broad), `${key} must not cover ${broad}`);
        }
    });

    test("OWNER and ADMIN can grant every narrower key, transitively", () => {
        for (const role of ["OWNER", "ADMIN"]) {
            for (const key of NARROWER) assert.ok(canGrant(baselinePermissions(role), key), `${role} grants ${key}`);
        }
        assert.ok(!baselinePermissions("ADMIN").has("candidates.see_allocated_to_analysts"));
        assert.ok(canGrant(["candidates.see_allocated_to_all"], "candidates.see_allocated_to_analysts"));
        assert.ok(canGrant(["overview.view_system"], "overview.view_own"));
    });

    test("a holder of a narrower key cannot grant the broader one", () => {
        for (const [broad, narrow] of Object.entries(COVERAGE)) {
            for (const key of narrow) assert.ok(!canGrant([key], broad), `${key} must not grant ${broad}`);
        }
        assert.ok(!canGrant(baselinePermissions("REGISTRATION_DESK"), "candidates.view"));
        assert.ok(!canGrant(baselinePermissions("TEAM_LEAD"), "overview.view_system"));
        assert.ok(!canGrant(baselinePermissions("ANALYST"), "candidates.see_allocated_to_staff"));
    });

    test("access.manage and users.manage are never covered or grantable, not even by OWNER", () => {
        for (const key of ["access.manage", "users.manage"]) {
            assert.ok(!canGrant(baselinePermissions("OWNER"), key), key);
            for (const held of PERMISSION_KEYS.filter((k) => k !== key)) assert.ok(!covers([held], key), `${held} covers ${key}`);
        }
        assert.ok(!canGrant(PERMISSION_KEYS, "not.a_key"));
    });

    test("coverage is not used in evaluation: no baseline changes and ADMIN has no view_registration", () => {
        assert.ok(!baselinePermissions("ADMIN").has("candidates.view_registration"));
        assert.ok(covers(baselinePermissions("ADMIN"), "candidates.view_registration"));
        for (const role of BASELINE_ROLES) {
            const perms = baselinePermissions(role);
            const widened = new Set([...perms].flatMap((key) => [...coveredKeys(key)]));
            assertSameRules(perms, widened, `${role} with its covered keys added`);
            for (const route of Object.values(ADMIN_ROUTE_PERMISSIONS)) assert.equal(meetsRequirements(widened, route), meetsRequirements(perms, route), role);
        }
    });

    test("granting a covered key to a holder of the covering key has no effect", () => {
        for (const [broad, narrow] of Object.entries(COVERAGE)) {
            for (const key of narrow) assertSameRules(new Set([broad]), new Set([broad, key]), `${broad} + ${key}`);
        }
    });

    test("a custom role holding only a narrower key behaves as the narrower rule", () => {
        assert.equal(candidateViewFor(new Set(["candidates.view_registration"])), "registration");
        for (const stage of CANDIDATE_STAGES) assert.equal(mayUpdateStage(new Set(["candidates.stage_details"]), stage), stage === REGISTRATION_STAGE);
        assert.equal(documentUploadFor(new Set(["candidate_documents.upload_registration"]), "NIC"), "allowed");
        assert.equal(documentUploadFor(new Set(["candidate_documents.upload_registration"]), "MEDICAL"), "forbidden");
        assert.equal(documentUploadFor(new Set(["candidate_documents.upload_registration", "visa.submit"]), VISA_DOCUMENT_TYPE), "forbidden");
        assert.deepEqual(allocatedToRolesFor(new Set(["candidates.see_allocated_to_staff"])), ["ANALYST", "TEAM_LEAD"]);
        assert.deepEqual(allocatedToRolesFor(new Set(["candidates.see_allocated_to_analysts"])), ["ANALYST"]);
        assert.deepEqual(overviewViewFor(new Set(["overview.view_own"]), "full"), { forbidden: true });
        assert.deepEqual(overviewViewFor(new Set(["overview.view_own"]), null), { view: "mine", canChooseView: false });
    });
});

// The same answer from every rule for two permission sets.
function assertSameRules(a, b, label) {
    assert.equal(candidateViewFor(b), candidateViewFor(a), label);
    assert.deepEqual(allocatedToRolesFor(b), allocatedToRolesFor(a), label);
    assert.deepEqual(filterAccessFor(b), filterAccessFor(a), label);
    assert.deepEqual(candidatePagePermissionsFor(b), candidatePagePermissionsFor(a), label);
    for (const requested of [null, "mine", "full"]) assert.deepEqual(overviewViewFor(b, requested), overviewViewFor(a, requested), label);
    for (const stage of CANDIDATE_STAGES) assert.equal(mayUpdateStage(b, stage), mayUpdateStage(a, stage), label);
    for (const type of [...REGISTRATION_DOCUMENT_TYPES, "MEDICAL", "POLICE_REPORT", "SCAN", VISA_DOCUMENT_TYPE]) assert.equal(documentUploadFor(b, type), documentUploadFor(a, type), label);
}
