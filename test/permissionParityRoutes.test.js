// Phase 1 parity for the rules decided INSIDE a handler or a service (access-notification-audit.md
// sections 4.4 and 8.2), end to end through the real admin router, services and Prisma client on a
// throwaway PGlite database (no shared or production database). For every role, today's response is
// compared with what src/access/permissionRules.js gives for the role's baseline permissions:
// RD registration view and details-stage limit, RD document types, visa type on upload and removal,
// documents versus details verification, police date, Overview views, Allocated To, list filters,
// allocation targets and the import suffix scope.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createFakeAuthAdmin } from "./helpers/fakeSupabaseAuth.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { ALL_ROLES, RETIRED_ROLES } from "../src/middleware/requireRole.js";
import { CANDIDATE_STAGES } from "../src/services/candidateService.js";

import { baselineAttributes, baselinePermissions } from "../src/access/permissionBaseline.js";
import { ADMIN_ROUTE_PERMISSIONS, meetsRequirements } from "../src/access/routePermissions.js";
import {
    REGISTRATION_DOCUMENT_TYPES, VISA_DOCUMENT_TYPE, allocatedToRolesFor, candidatePagePermissionsFor, candidateScopeFor, candidateViewFor, documentRemoveFor, documentUploadFor,
    filterAccessFor, mayEnterPoliceDate, mayUpdateStage, mayVerify, overviewViewFor,
} from "../src/access/permissionRules.js";

const ROLES = [...ALL_ROLES, RETIRED_ROLES.MANAGER];
const userOf = (role, n) => ({ adminId: `u-${role.toLowerCase()}`, role, name: `${role} user`, email: `${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ROLES.map((role, n) => [role, userOf(role, n + 1)]));

// C_<ROLE>: allocated to that role's user (the import may allocate to any role). FREE: unallocated.
const pid = (tag) => `PP${tag}`.slice(0, 20);
const ALLOCATED = Object.fromEntries(ALL_ROLES.map((role, n) => [role, pid(`00000${n + 1}`)]));
const C_AN = ALLOCATED.ANALYST;
const FREE = pid("000099");
const FREE_2 = pid("000098");

const route = (key) => ADMIN_ROUTE_PERMISSIONS[key];
const passesRoute = (role, key) => meetsRequirements(baselinePermissions(role), route(key));
const inScope = (role, passportId) => {
    const scope = candidateScopeFor(baselineAttributes(role));
    return scope === "all" || (scope === "allocated" && passportId === ALLOCATED[role]);
};

let database;
let prisma;
let server;
let baseUrl;
let ids;

// Every storage call fails: a request that got past the access rules ends in a storage error, never 403.
// (Not a thenable: resolveBucket awaits it.) remove succeeds, so an allowed removal completes quietly.
const failingBucket = new Proxy({}, {
    get: (target, name) => {
        if (name === "then") return undefined;
        if (name === "remove") return async () => ({ data: [], error: null });
        return async () => ({ data: null, error: { statusCode: "500", message: "storage unavailable in this test" } });
    },
});

before(async () => {
    database = await createTestDatabase();
    ({ prisma } = database);
    for (const u of Object.values(USERS)) await prisma.user.create({ data: u });
    let n = 0;
    for (const [role, passportId] of [...Object.entries(ALLOCATED), ["", FREE], ["", FREE_2]]) {
        n += 1;
        await prisma.candidate.create({ data: { passportId, uniqueId: `91${String(n).padStart(2, "0")}`, firstName: `Name${n}`, otherName: "Perera", nic: `19901234${String(n).padStart(4, "0")}` } });
        await prisma.candidateStage.create({ data: { passportId, stage: "TEST_DETAILS", testResult: "PASS" } });
        if (role) await prisma.candidateAllocation.create({ data: { passportId, analystId: USERS[role].adminId } });
    }
    const jobType = await prisma.jobType.upsert({ where: { code: "WELDER" }, update: { isActive: true }, create: { code: "WELDER", name: "Welder" } });
    const agent = await prisma.agent.create({ data: { name: "Ion Popescu", countryCode: "RO" } });
    const client = await prisma.client.create({ data: { name: "Acme Construction", agentLinks: { create: { agentId: agent.id } } } });
    ids = { jobType: jobType.id, client: client.id };

    const app = express();
    app.use(express.json());
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    app.use("/api/admin", createAdminRouter({ db: prisma, bucket: failingBucket, requireAdmin, authAdmin: createFakeAuthAdmin(), apiLimiter: noRateLimit }));
    app.use((error, req, res, next) => (error?.message?.includes("storage") ? res.status(502).json({ message: "storage" }) : errorHandler(error, req, res, next)));
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin`;
});
after(async () => {
    server?.close();
    await database?.close();
});

async function api(role, method, path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "x-test-user": USERS[role].adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
}
// "forbidden" (403), "visa_forbidden" (403 VISA_SUBMISSION_FORBIDDEN) or "allowed" (anything else).
const outcomeOf = (response) => (response.status !== 403 ? "allowed" : response.body?.code === "VISA_SUBMISSION_FORBIDDEN" ? "visa_forbidden" : "forbidden");

async function seedDocument(passportId, documentType) {
    const documentId = crypto.randomUUID();
    await prisma.document.create({
        data: {
            documentId, passportId, documentType, originalFilename: "f.pdf", storedFilename: "f.pdf", storagePath: `clients/${passportId}/${documentId}.pdf`, mimeType: "application/pdf",
            fileSize: BigInt(10), receivedDate: new Date(), processingStatus: "STORED", verificationStatus: "VERIFIED", ...(documentType === "POLICE_REPORT" ? { documentVariant: "ROMANIA" } : {}),
        },
    });
    return documentId;
}

const DOCUMENT_TYPES = [...REGISTRATION_DOCUMENT_TYPES, "MEDICAL", "POLICE_SLIP", "POLICE_REPORT", "SCAN", VISA_DOCUMENT_TYPE];
const describedUpload = (type) => ({ type, ...(type === "POLICE_REPORT" ? { variant: "ROMANIA" } : {}), mimeType: type === "SKILL_VIDEO" ? "video/mp4" : "application/pdf", fileName: "file" });

describe("candidate page: view kind, permission flags and Allocated To, for every role", () => {
    test("GET /candidates/:passportId", async () => {
        const holderRole = Object.fromEntries(Object.entries(ALLOCATED).map(([role, passportId]) => [passportId, role]));
        for (const role of ROLES) {
            const perms = baselinePermissions(role);
            for (const passportId of [...Object.values(ALLOCATED), FREE]) {
                const label = `${role} -> ${passportId}`;
                const response = await api(role, "GET", `/candidates/${passportId}`);
                if (!passesRoute(role, "GET /api/admin/candidates/:passportId")) {
                    assert.equal(response.status, 403, label);
                    continue;
                }
                if (!inScope(role, passportId)) {
                    assert.equal(response.status, 404, label);
                    continue;
                }
                assert.equal(response.status, 200, label);
                const kind = candidateViewFor(perms);
                assert.equal(response.body.permissions === undefined ? "registration" : "full", kind, label);
                if (kind === "registration") assert.deepEqual(response.body.stages.map((s) => s.stage), ["CANDIDATE_DETAILS"], label);
                else assert.deepEqual(response.body.permissions, candidatePagePermissionsFor(perms), label);
                const roles = allocatedToRolesFor(perms);
                const holder = holderRole[passportId];
                const expected = roles === undefined ? undefined : holder && (roles === null || roles.includes(holder)) ? [{ adminId: USERS[holder].adminId, name: USERS[holder].name, role: holder }] : [];
                assert.deepEqual(response.body.allocatedTo, expected, `${label}: Allocated To`);
            }
        }
    });
});

describe("stage updates: RD the Candidate Details stage only", () => {
    test("PUT /candidates/:passportId/stages/:stage (an invalid body: 400 once the access rules pass)", async () => {
        for (const role of ROLES) {
            for (const stage of CANDIDATE_STAGES) {
                const response = await api(role, "PUT", `/candidates/${ALLOCATED.ANALYST}/stages/${stage}`, { completed: "not a boolean" });
                const expected = passesRoute(role, "PUT /api/admin/candidates/:passportId/stages/:stage") && mayUpdateStage(baselinePermissions(role), stage);
                assert.equal(response.status !== 403, expected, `${role} ${stage}: ${response.status}`);
                if (expected) assert.equal(response.status, 400, `${role} ${stage}`);
            }
        }
    });
});

describe("document upload and removal: RD types and the visa type", () => {
    test("upload-target and finalize, every role and type", async () => {
        for (const role of ROLES) {
            for (const type of DOCUMENT_TYPES) {
                const expected = documentUploadFor(baselinePermissions(role), type);
                const target = await api(role, "POST", `/candidates/${C_AN}/documents/upload-target`, { ...describedUpload(type), fileSize: 100 });
                assert.equal(outcomeOf(target), expected, `${role} upload-target ${type}: ${target.status} ${JSON.stringify(target.body)}`);
                const finalize = await api(role, "POST", `/candidates/${C_AN}/documents/finalize`, { ...describedUpload(type), uploadId: crypto.randomUUID() });
                assert.equal(outcomeOf(finalize), expected, `${role} finalize ${type}: ${finalize.status} ${JSON.stringify(finalize.body)}`);
            }
        }
    });

    test("remove: the route tier, then the stored record's type", async () => {
        for (const role of ROLES) {
            for (const type of ["MEDICAL", VISA_DOCUMENT_TYPE]) {
                const documentId = await seedDocument(C_AN, type);
                const response = await api(role, "POST", `/candidates/${C_AN}/documents/${documentId}/remove`, { reason: "Parity test removal" });
                assert.equal(outcomeOf(response), documentRemoveFor(baselinePermissions(role), type), `${role} ${type}: ${response.status} ${JSON.stringify(response.body)}`);
                await prisma.document.deleteMany({ where: { documentId } });
            }
        }
    });
});

describe("verification, police date", () => {
    test("POST /candidates/:passportId/verification: documents versus details", async () => {
        for (const role of ROLES) {
            for (const kind of ["DOCUMENTS", "DETAILS"]) {
                const response = await api(role, "POST", `/candidates/${C_AN}/verification`, { kind, verified: false });
                const expected = passesRoute(role, "POST /api/admin/candidates/:passportId/verification") && mayVerify(baselinePermissions(role), kind);
                assert.equal(response.status !== 403, expected, `${role} ${kind}: ${response.status} ${JSON.stringify(response.body)}`);
            }
        }
    });

    test("a review approval that enters a police slip date", async () => {
        for (const role of ROLES) {
            const response = await api(role, "POST", `/review/pending-${crypto.randomUUID()}/approve`, { policeSubmittedDate: "2026-01-05" });
            const perms = baselinePermissions(role);
            const expected = !passesRoute(role, "POST /api/admin/review/:reviewId/approve") ? "403" : mayEnterPoliceDate(perms) ? "passed" : "403 POLICE_DATE_ADMIN_ONLY";
            const actual = response.status !== 403 ? "passed" : response.body?.code === "POLICE_DATE_ADMIN_ONLY" ? "403 POLICE_DATE_ADMIN_ONLY" : "403";
            assert.equal(actual, expected, `${role}: ${response.status}`);
        }
    });
});

describe("Overview views and list filters", () => {
    test("GET /overview?view=: system, full, mine and 403", async () => {
        for (const role of ROLES) {
            for (const requested of [null, "mine", "full"]) {
                const response = await api(role, "GET", `/overview${requested ? `?view=${requested}` : ""}`);
                const expected = passesRoute(role, "GET /api/admin/overview") ? overviewViewFor(baselinePermissions(role), requested) : { forbidden: true };
                if (expected.forbidden) assert.equal(response.status, 403, `${role} ${requested}`);
                else assert.deepEqual({ view: response.body.view, canChooseView: response.body.canChooseView }, expected, `${role} ${requested}: ${response.status}`);
            }
        }
    });

    test("GET /candidates with the allocation and job-relation filters", async () => {
        for (const role of ROLES) {
            const listed = passesRoute(role, "GET /api/admin/candidates");
            const access = filterAccessFor(baselinePermissions(role));
            for (const [filter, query] of [["allocation", `analystId=${USERS.ANALYST.adminId}`], ["jobRelations", `clientId=${ids.client}`]]) {
                const response = await api(role, "GET", `/candidates?${query}`);
                const expected = !listed ? 403 : access[filter] ? 200 : 400;
                assert.equal(response.status, expected, `${role} ${filter}`);
            }
        }
    });
});

describe("allocation targets and the import suffix scope", () => {
    test("Work Allocation assigns only to holders of allocation_target", async () => {
        for (const role of ALL_ROLES) {
            const response = await api("ADMIN", "POST", "/work-allocation/assign", { candidateIds: [FREE], allocations: [{ analystId: USERS[role].adminId, count: 1 }] });
            if (baselineAttributes(role).allocationTarget) {
                assert.equal(response.status, 200, `${role}: ${JSON.stringify(response.body)}`);
                assert.equal((await api("ADMIN", "POST", "/work-allocation/unassign", { candidateIds: [FREE], confirm: true })).status, 200, `${role}: unassign`);
            } else {
                assert.deepEqual([response.status, response.body.code], [409, "NOT_AN_ANALYST"], role);
            }
        }
    });

    test("PATCH /jobs/:jobId/import-suffix: permission plus candidate scope", async () => {
        const created = async (passportId) => {
            const response = await api("ADMIN", "POST", "/jobs", { jobTypeId: ids.jobType, clientId: ids.client, candidateIds: [passportId] });
            assert.equal(response.status, 201, JSON.stringify(response.body));
            return response.body.jobId;
        };
        const jobs = { own: await created(C_AN), other: await created(FREE_2) };
        for (const role of ROLES) {
            for (const [which, jobId] of Object.entries(jobs)) {
                const response = await api(role, "PATCH", `/jobs/${jobId}/import-suffix`, { suffix: "05" });
                const holder = which === "own" ? C_AN : FREE_2;
                const expected = !passesRoute(role, "PATCH /api/admin/jobs/:jobId/import-suffix") ? 403 : inScope(role, holder) ? 409 : 404;
                assert.equal(response.status, expected, `${role} ${which}: ${JSON.stringify(response.body)}`);
                if (expected === 409) assert.equal(response.body.code, "NOT_AN_IMPORT_JOB");
            }
        }
    });
});
