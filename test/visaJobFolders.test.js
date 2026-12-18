// Visa Submission Job folders: the path builders (VISA SUBMISSION/{date}/{JobCode}/[Plan B/]), the unsigned
// merged-file save ({passportId}_Unsigned.pdf: upload target, skips, finalize, audit, roles, browser), and the
// migration of the old day layout (VISA SUBMISSION/{date}/Plan B/) to Job folders: the dry-run plan, apply,
// idempotency, unmapped objects and failures. On a REAL PostgreSQL (PGlite, every migration applied) through the
// real Prisma client and the real admin router; the bucket is an in-memory fake that behaves like Supabase
// Storage (list pages of 100 with folders as id null, copy refusing an existing destination). SYNTHETIC data only.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import ExcelJS from "exceljs";

import { createTestDatabase } from "./helpers/pgliteDatabase.js";
import { noRateLimit } from "./helpers/fakeAdminDb.js";
import { createAdminRouter } from "../src/routes/admin.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { ALL_ROLES } from "../src/middleware/requireRole.js";
import { businessDateOf } from "../src/utils/businessDay.js";
import { categoryOf } from "../src/services/auditLogService.js";
import { VISA_UNSIGNED_MAX_FILE_SIZE } from "../src/config/visaSubmission.js";
import {
    extractionPdfPath, jobFolderNameOf, jobFolderPath, legacyPlanFolderPath, legacySignedPassportOf, parseBrowsePath, parseVisaObjectKey, planFolderPath, signedPdfFileName, unsignedPdfPath,
} from "../src/services/visaSubmissionStorage.js";
import { createUnsignedUploadTarget } from "../src/services/visaUnsignedService.js";
import { applyVisaFolderMigration, planVisaFolderMigration } from "../src/services/visaSubmissionFolderMigration.js";

const user = (role, n) => ({ adminId: `jf-${role.toLowerCase()}`, role, name: `${role} user`, email: `jf.${role.toLowerCase()}@example.invalid`, authUserId: `00000000-0000-4000-8000-${String(n + 500).padStart(12, "0")}`, status: "ACTIVE" });
const USERS = Object.fromEntries(ALL_ROLES.map((role, n) => [role, user(role, n + 1)]));
const ROOT = "VISA SUBMISSION";
const pdf = (tag) => Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(String(tag)), Buffer.alloc(32, 0x20)]);
const notFound = () => ({ statusCode: "404", message: "Object not found" });

function createBucket() {
    const objects = new Map();
    const signed = [];
    let id = 0;
    const bucket = {
        objects, signed, failCopy: new Set(), failUpload: new Set(), writes: [],
        store(path, bytes, { contentType = "application/pdf", size } = {}) { objects.set(path, { bytes, size: size ?? bytes.length, contentType, id: `obj-${++id}`, updatedAt: new Date().toISOString() }); },
        bytes: (path) => objects.get(path)?.bytes ?? null,
        async list(prefix, { limit = 100, offset = 0, search } = {}) {
            const base = prefix ? `${prefix}/` : "";
            const children = new Map();
            for (const [key, object] of objects) {
                if (!key.startsWith(base)) continue;
                const [name, ...deeper] = key.slice(base.length).split("/");
                if (deeper.length) children.set(name, { name, id: null, metadata: null });
                else children.set(name, { name, id: object.id, updated_at: object.updatedAt, created_at: object.updatedAt, metadata: { size: object.size } });
            }
            let entries = [...children.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            if (search) entries = entries.filter((e) => e.name.toLowerCase().startsWith(search.toLowerCase()));
            return { data: entries.slice(offset, offset + limit), error: null };
        },
        async copy(from, to) {
            if (bucket.failCopy.has(from) || !objects.has(from)) return { data: null, error: notFound() };
            if (objects.has(to)) return { data: null, error: { statusCode: "409", message: "The resource already exists" } };
            bucket.store(to, objects.get(from).bytes);
            bucket.writes.push(`copy:${to}`);
            return { data: { path: to }, error: null };
        },
        async remove(paths) { paths.forEach((p) => { objects.delete(p); bucket.writes.push(`remove:${p}`); }); return { data: [], error: null }; },
        async upload(path, bytes, { upsert = false, contentType } = {}) {
            if ([...bucket.failUpload].some((part) => path.includes(part))) return { data: null, error: { statusCode: "500", message: "storage unavailable" } };
            if (objects.has(path) && !upsert) return { data: null, error: { statusCode: "409", message: "The resource already exists" } };
            bucket.store(path, Buffer.from(bytes), { contentType });
            bucket.writes.push(`upload:${path}`);
            return { data: { path }, error: null };
        },
        async createSignedUploadUrl(path, options = {}) {
            signed.push({ path, upsert: options.upsert === true });
            return { data: { signedUrl: `https://storage.example.invalid/upload/sign/${signed.length}?token=t`, path, token: "t" }, error: null };
        },
        // The browser's PUT to a signed URL: an upsert URL replaces the object.
        browserPut(path, bytes, contentType = "application/pdf") {
            const grant = [...signed].reverse().find((s) => s.path === path);
            if (!grant) throw new Error("no signed upload URL for this path");
            if (objects.has(path) && !grant.upsert) throw new Error("exists");
            bucket.store(path, bytes, { contentType });
        },
        async info(path) {
            const object = objects.get(path);
            return object ? { data: { size: object.size, contentType: object.contentType }, error: null } : { data: null, error: notFound() };
        },
        download(path) {
            const answer = (body) => (objects.has(path) ? { data: body(objects.get(path).bytes), error: null } : { data: null, error: notFound() });
            return { then: (resolve, reject) => Promise.resolve(answer((b) => b)).then(resolve, reject), asStream: () => Promise.resolve(answer((b) => new Blob([b]).stream())) };
        },
    };
    return bucket;
}

let database;
let prisma;
let pg;
let server;
let baseUrl;
let bucket;
let sequence = 0;

before(async () => {
    database = await createTestDatabase();
    ({ prisma, pg } = database);
    for (const u of Object.values(USERS)) await prisma.user.create({ data: u });
    const app = express();
    app.use(express.json());
    const requireAdmin = async (req, res, next) => {
        req.user = await prisma.user.findUnique({ where: { adminId: req.get("x-test-user") }, select: { adminId: true, authUserId: true, email: true, name: true, role: true, status: true } });
        if (!req.user) return res.status(401).json({ message: "Invalid or Expired Token" });
        return next();
    };
    const bucketProxy = new Proxy({}, { get: (_, property) => (typeof bucket[property] === "function" ? bucket[property].bind(bucket) : bucket[property]) });
    app.use("/api/admin", createAdminRouter({ db: prisma, bucket: bucketProxy, requireAdmin, apiLimiter: noRateLimit }));
    app.use(errorHandler);
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin`;
});
after(async () => {
    server?.close();
    await database?.close();
});
beforeEach(async () => {
    await pg.exec(`
        ALTER TABLE "audit_logs" DISABLE TRIGGER USER; TRUNCATE "audit_logs"; ALTER TABLE "audit_logs" ENABLE TRIGGER USER;
        DELETE FROM "visa_submission_extraction"; DELETE FROM "visa_submission_extraction_lock";
        DELETE FROM "rate_limits"; DELETE FROM "job_candidate"; DELETE FROM "job_job_type"; DELETE FROM "job"; DELETE FROM "job_code_counter";
        DELETE FROM "agent_client"; DELETE FROM "client"; DELETE FROM "agent";
        DELETE FROM "documents"; DELETE FROM "candidate_additional_details"; DELETE FROM "candidate_allocation"; DELETE FROM "candidate_stages"; DELETE FROM "candidate";
    `);
    bucket = createBucket();
});

async function api(who, method, path, body) {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "x-test-user": who.adminId, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const isJson = (response.headers.get("content-type") ?? "").includes("application/json");
    return { status: response.status, headers: response.headers, bytes, body: isJson ? JSON.parse(bytes.toString("utf8")) : null };
}
const ok = (response, status = 200) => {
    assert.equal(response.status, status, JSON.stringify(response.body));
    return response.body;
};

async function createJob({ clientName = "Acme Builders", trade = "Mason" } = {}) {
    sequence += 1;
    const agent = await prisma.agent.create({ data: { name: `JF Agent ${sequence}`, countryCode: "RO" } });
    const client = await prisma.client.findFirst({ where: { name: clientName } }) ?? await prisma.client.create({ data: { name: clientName } });
    const job = await prisma.job.create({ data: { jobCode: `JOB-2026-${700000 + sequence}`, clientId: client.id, responsibleAgentId: agent.id, countryCode: "RO", createdById: USERS.ADMIN.adminId } });
    const type = await prisma.jobType.findFirst({ where: { name: { equals: trade, mode: "insensitive" } } }) ?? await prisma.jobType.create({ data: { code: `JF_TYPE_${sequence}`, name: trade } });
    await prisma.jobJobType.create({ data: { jobId: job.id, jobTypeId: type.id } });
    return job;
}
async function candidate(passportId, { job = null, firstName = "Nimal", otherName = "Perera", isActive = true } = {}) {
    sequence += 1;
    await prisma.candidate.create({ data: { passportId, uniqueId: `JF${sequence}`, firstName, otherName } });
    if (job) await prisma.jobCandidate.create({ data: { jobId: job.id, passportId, assignedBy: USERS.ADMIN.adminId, isActive } });
}
const today = () => businessDateOf(new Date());

// ---------------------------------------------------------------- the layout

describe("path builders", () => {
    test("{date}/{JobCode}/ for the Excel files, {date}/{JobCode}/Plan B/ for the PDFs, the unsigned name", () => {
        const folder = planFolderPath("2026-11-29", "JOB-2026-000123");
        assert.equal(jobFolderPath("2026-11-29", "JOB-2026-000123"), "VISA SUBMISSION/2026-11-29/JOB-2026-000123");
        assert.equal(folder, "VISA SUBMISSION/2026-11-29/JOB-2026-000123/Plan B");
        assert.equal(extractionPdfPath(folder, "N1234567"), "VISA SUBMISSION/2026-11-29/JOB-2026-000123/Plan B/N1234567_Signed.pdf");
        assert.equal(unsignedPdfPath(folder, "N1234567"), "VISA SUBMISSION/2026-11-29/JOB-2026-000123/Plan B/N1234567_Unsigned.pdf");
        assert.equal(legacyPlanFolderPath("2026-11-29"), "VISA SUBMISSION/2026-11-29/Plan B");
    });

    test("Job codes are folder names as they are; an unsafe one is cleaned, never a traversal, never 'Plan B'", () => {
        assert.equal(jobFolderNameOf("JOB-2026-000123"), "JOB-2026-000123");
        assert.equal(jobFolderNameOf("JOB-2026-112901"), "JOB-2026-112901");
        assert.equal(jobFolderNameOf("../../clients"), "clients");
        assert.equal(jobFolderNameOf("JOB/2026\\x"), "JOB 2026 x");
        assert.equal(jobFolderNameOf("Plan B", "8a1b2c3d-0000"), "Job 8a1b2c3d0000");
        assert.equal(jobFolderNameOf("שלום", "abc"), "Job abc");
    });

    test("both layouts are told apart; the deeper paths pass the browser's path check (depth limit 6)", () => {
        assert.deepEqual(parseVisaObjectKey("VISA SUBMISSION/2026-11-20/Plan B/N1.pdf"), { layout: "LEGACY", date: "2026-11-20", area: "PLAN", fileName: "N1.pdf" });
        assert.deepEqual(parseVisaObjectKey("VISA SUBMISSION/2026-11-20/JOB-2026-000001/Plan B/N1.pdf"), { layout: "JOB", date: "2026-11-20", jobFolder: "JOB-2026-000001", area: "PLAN", fileName: "N1.pdf" });
        assert.deepEqual(parseVisaObjectKey("VISA SUBMISSION/2026-11-20/JOB-2026-000001/Extra_Details_A.xlsx"), { layout: "JOB", date: "2026-11-20", jobFolder: "JOB-2026-000001", area: "JOB", fileName: "Extra_Details_A.xlsx" });
        for (const key of ["clients/N1/passport.pdf", "VISA SUBMISSION/not-a-date/Plan B/x.pdf", "VISA SUBMISSION/2026-11-20/x.pdf", "VISA SUBMISSION/2026-11-20/a/b/c/d.pdf"]) assert.equal(parseVisaObjectKey(key), null, key);
        assert.equal(parseBrowsePath("2026-11-20/JOB-2026-000001/Plan B/N1_Unsigned.pdf").segments.length, 4);
    });
});

// ---------------------------------------------------------------- the unsigned save

describe("unsigned merged file", () => {
    const targetPath = (passportId) => `/candidates/${passportId}/visa-submission/unsigned/upload-target`;
    const finalizePath = (passportId) => `/candidates/${passportId}/visa-submission/unsigned/finalize`;
    const body = (fileSize = 2048) => ({ fileSize, mimeType: "application/pdf" });

    test("upload target: today's folder of the active Job, {passportId}_Unsigned.pdf, an upsert URL; then finalize audits it", async () => {
        const job = await createJob();
        await candidate("U0000001", { job });
        const answer = ok(await api(USERS.TEAM_LEAD, "POST", targetPath("U0000001"), body()));
        const relative = `${today()}/${job.jobCode}/Plan B/U0000001_Unsigned.pdf`;
        assert.deepEqual(
            { ...answer, uploadUrl: undefined },
            { skipped: false, uploadUrl: undefined, path: relative, fileName: "U0000001_Unsigned.pdf", date: today(), job: { jobId: job.id, jobCode: job.jobCode }, maxFileSize: VISA_UNSIGNED_MAX_FILE_SIZE },
        );
        assert.match(answer.uploadUrl, /^https:\/\//);
        assert.deepEqual(bucket.signed, [{ path: `${ROOT}/${relative}`, upsert: true }], "exactly that object, allowed to overwrite");

        bucket.browserPut(`${ROOT}/${relative}`, pdf("merged-1"));
        const saved = ok(await api(USERS.TEAM_LEAD, "POST", finalizePath("U0000001"), { path: answer.path }), 201);
        assert.deepEqual(saved, { saved: true, path: relative, fileName: "U0000001_Unsigned.pdf", size: pdf("merged-1").length, date: today(), job: { jobId: job.id, jobCode: job.jobCode } });
        const [audit] = await prisma.auditLog.findMany({ where: { action: "VISA_SUBMISSION_UNSIGNED_SAVED" } });
        assert.deepEqual([audit.adminId, audit.passportId, audit.previousStatus, audit.newStatus], [USERS.TEAM_LEAD.adminId, "U0000001", "NONE", "SAVED"]);
        assert.deepEqual(JSON.parse(audit.newValue), { root: ROOT, path: relative, size: pdf("merged-1").length, jobId: job.id, jobCode: job.jobCode, date: today() });
        assert.doesNotMatch(audit.newValue, /https?:|token/);
        assert.equal(categoryOf("VISA_SUBMISSION_UNSIGNED_SAVED"), "DOCUMENT");

        // A second save the same day replaces it (same path, upsert again).
        const again = ok(await api(USERS.ADMIN, "POST", targetPath("U0000001"), body()));
        bucket.browserPut(`${ROOT}/${again.path}`, pdf("merged-2"));
        ok(await api(USERS.ADMIN, "POST", finalizePath("U0000001"), { path: again.path }), 201);
        assert.ok(bucket.bytes(`${ROOT}/${relative}`).equals(pdf("merged-2")));
    });

    test("the date is the Asia/Colombo day, not UTC", async () => {
        const job = await createJob();
        await candidate("U0000002", { job });
        const beforeMidnight = await createUnsignedUploadTarget({ db: prisma, bucket, passportId: "U0000002", fileSize: 10, now: new Date("2026-11-24T18:29:59Z") });
        const afterMidnight = await createUnsignedUploadTarget({ db: prisma, bucket, passportId: "U0000002", fileSize: 10, now: new Date("2026-11-24T18:30:00Z") });
        assert.deepEqual([beforeMidnight.path, afterMidnight.path], [`2026-11-24/${job.jobCode}/Plan B/U0000002_Unsigned.pdf`, `2026-11-25/${job.jobCode}/Plan B/U0000002_Unsigned.pdf`]);
    });

    test("skipped, with a reason and a message: no active Job (none, or only an inactive one), or a declared size above 50 MB; no URL issued", async () => {
        await candidate("U0000003");
        const none = ok(await api(USERS.ADMIN, "POST", targetPath("U0000003"), body()));
        assert.deepEqual([none.skipped, none.reason], [true, "NO_ACTIVE_JOB"]);
        assert.match(none.message, /no active Job/);
        const job = await createJob();
        await candidate("U0000004", { job, isActive: false });
        assert.equal(ok(await api(USERS.ADMIN, "POST", targetPath("U0000004"), body())).reason, "NO_ACTIVE_JOB");
        await candidate("U0000005", { job });
        const big = ok(await api(USERS.ADMIN, "POST", targetPath("U0000005"), body(VISA_UNSIGNED_MAX_FILE_SIZE + 1)));
        assert.deepEqual([big.skipped, big.reason, big.maxFileSize], [true, "TOO_LARGE", 50 * 1024 * 1024]);
        assert.match(big.message, /larger than 50 MB/);
        assert.equal(ok(await api(USERS.ADMIN, "POST", targetPath("U0000005"), body(VISA_UNSIGNED_MAX_FILE_SIZE))).skipped, false, "exactly 50 MB is allowed");
        assert.equal(bucket.signed.length, 1);
    });

    test("not gated by the signed upload's prerequisites (the candidate here has none of them)", async () => {
        const job = await createJob();
        await candidate("U0000006", { job });
        assert.equal(ok(await api(USERS.ADMIN, "POST", targetPath("U0000006"), body())).skipped, false);
    });

    test("finalize: only this candidate's unsigned file in a folder of their Job; missing 404; too large or not a PDF 422 and removed", async () => {
        const job = await createJob();
        const otherJob = await createJob();
        await candidate("U0000007", { job });
        await candidate("U0000008", { job: otherJob });
        const plan = `${today()}/${job.jobCode}/Plan B`;
        for (const path of [
            `${plan}/U0000008_Unsigned.pdf`, `${plan}/U0000007.pdf`, `${today()}/${otherJob.jobCode}/Plan B/U0000007_Unsigned.pdf`,
            `${today()}/${job.jobCode}/U0000007_Unsigned.pdf`, `not-a-date/${job.jobCode}/Plan B/U0000007_Unsigned.pdf`, "../clients/U0000007/x.pdf", "",
        ]) {
            const refused = await api(USERS.ADMIN, "POST", finalizePath("U0000007"), { path });
            assert.equal(refused.status, 400, path);
        }
        const missing = await api(USERS.ADMIN, "POST", finalizePath("U0000007"), { path: `${plan}/U0000007_Unsigned.pdf` });
        assert.deepEqual([missing.status, missing.body.code], [404, "UPLOAD_NOT_FOUND"]);

        bucket.store(`${ROOT}/${plan}/U0000007_Unsigned.pdf`, pdf("x"), { size: VISA_UNSIGNED_MAX_FILE_SIZE + 1 });
        const tooBig = await api(USERS.ADMIN, "POST", finalizePath("U0000007"), { path: `${plan}/U0000007_Unsigned.pdf` });
        assert.deepEqual([tooBig.status, tooBig.body.code], [422, "FILE_REJECTED"]);
        assert.equal(bucket.bytes(`${ROOT}/${plan}/U0000007_Unsigned.pdf`), null, "the oversize object is removed");
        bucket.store(`${ROOT}/${plan}/U0000007_Unsigned.pdf`, Buffer.from("PNG"), { contentType: "image/png" });
        assert.equal((await api(USERS.ADMIN, "POST", finalizePath("U0000007"), { path: `${plan}/U0000007_Unsigned.pdf` })).status, 422);
        assert.equal(await prisma.auditLog.count({ where: { action: "VISA_SUBMISSION_UNSIGNED_SAVED" } }), 0);
    });

    test("roles: ANALYST (even allocated), REGISTRATION_DESK and JOB_HANDLER 403 before anything; unknown candidate 404; bad body 400", async () => {
        const job = await createJob();
        await candidate("U0000009", { job });
        await prisma.candidateAllocation.create({ data: { passportId: "U0000009", analystId: USERS.ANALYST.adminId } });
        for (const role of ["ANALYST", "REGISTRATION_DESK", "JOB_HANDLER"]) {
            for (const [path, payload] of [[targetPath("U0000009"), body()], [finalizePath("U0000009"), { path: `${today()}/${job.jobCode}/Plan B/U0000009_Unsigned.pdf` }]]) {
                const response = await api(USERS[role], "POST", path, payload);
                assert.deepEqual([response.status, response.body], [403, { message: "Insufficient permissions" }], `${role} ${path}`);
            }
        }
        for (const role of ["OWNER", "ADMIN", "TEAM_LEAD"]) assert.equal((await api(USERS[role], "POST", targetPath("U0000009"), body())).status, 200, role);
        assert.equal((await api(USERS.ADMIN, "POST", targetPath("U9999999"), body())).status, 404);
        assert.equal((await api(USERS.ADMIN, "POST", targetPath("bad!id"), body())).status, 400);
        for (const bad of [{}, { fileSize: 0, mimeType: "application/pdf" }, { fileSize: 10, mimeType: "image/png" }, { fileSize: "10", mimeType: "application/pdf" }, []]) {
            assert.equal((await api(USERS.ADMIN, "POST", targetPath("U0000009"), bad)).status, 400, JSON.stringify(bad));
        }
        assert.equal((await api(USERS.ADMIN, "POST", finalizePath("U0000009"), {})).status, 400);
    });

    test("the browser lists and downloads the unsigned file next to the signed one (no signed-upload condition)", async () => {
        const job = await createJob();
        await candidate("U0000010", { job });
        const answer = ok(await api(USERS.ADMIN, "POST", targetPath("U0000010"), body()));
        bucket.browserPut(`${ROOT}/${answer.path}`, pdf("unsigned"));
        ok(await api(USERS.ADMIN, "POST", finalizePath("U0000010"), { path: answer.path }), 201);
        const listed = ok(await api(USERS.TEAM_LEAD, "GET", `/visa-submission/storage?path=${encodeURIComponent(`${today()}/${job.jobCode}/Plan B`)}`));
        assert.deepEqual(listed.entries.map((e) => [e.name, e.type]), [["U0000010_Unsigned.pdf", "file"]]);
        const file = await api(USERS.OWNER, "GET", `/visa-submission/storage/file?path=${encodeURIComponent(answer.path)}`);
        assert.equal(file.status, 200);
        assert.ok(file.bytes.equals(pdf("unsigned")));
        assert.match(file.headers.get("content-disposition"), /^attachment; filename="U0000010_Unsigned\.pdf"/);
        const zip = await api(USERS.ADMIN, "GET", `/visa-submission/storage/zip?path=${encodeURIComponent(`${today()}/${job.jobCode}`)}`);
        assert.equal(zip.status, 200);
    });
});

// ---------------------------------------------------------------- migration

describe("migration of the old day layout to Job folders", () => {
    const DAY = "2026-11-20";
    const legacy = (name) => `${legacyPlanFolderPath(DAY)}/${name}`;

    // Two Jobs of one Client extracted on DAY in the old layout (one folder, one Excel pair for the Client), a
    // third Job of another Client, and a stray object no record points to.
    async function seedLegacy() {
        const first = await createJob({ clientName: "Acme Builders", trade: "Mason" });
        const second = await createJob({ clientName: "Acme Builders", trade: "Carpenter" });
        const third = await createJob({ clientName: "Beta Steel", trade: "Welder" });
        const rows = [];
        for (const [passportId, job, minutes] of [["M0000001", first, 1], ["M0000002", second, 2], ["M0000003", first, 3], ["M0000004", third, 4]]) {
            await candidate(passportId, { job, firstName: `First${passportId.slice(-1)}` });
            bucket.store(legacy(`${passportId}.pdf`), pdf(`signed-${passportId}`));
            rows.push(await prisma.visaSubmissionExtraction.create({
                data: { passportId, jobId: job.id, clientName: job.clientId === third.clientId ? "Beta Steel" : "Acme Builders", storagePath: legacy(`${passportId}.pdf`), extractedAt: new Date(Date.UTC(2026, 10, 20, 4, minutes)), extractedById: USERS.ADMIN.adminId },
            }));
        }
        for (const name of ["Candidate_Details_Acme Builders.xlsx", "Extra_Details_Acme Builders.xlsx", "Candidate_Details_Beta Steel.xlsx", "Extra_Details_Beta Steel.xlsx"]) {
            bucket.store(legacy(name), Buffer.from("old workbook"), { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
        }
        bucket.store(legacy("STRAY0001.pdf"), pdf("stray"));
        bucket.store(legacy("Candidate_Details_Gone Client.xlsx"), Buffer.from("old"));
        return { first, second, third, rows };
    }
    const sheet = async (path) => {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(bucket.bytes(path));
        return workbook.worksheets[0];
    };

    test("dry run: the full plan (copies, records, Excel per Job, deletions, unmapped) and nothing written", async () => {
        const { first, second, third, rows } = await seedLegacy();
        const before = new Map([...bucket.objects].map(([k, v]) => [k, v.bytes]));
        const plan = await planVisaFolderMigration({ db: prisma, bucket });
        const to = (job, passportId) => extractionPdfPath(planFolderPath(DAY, job.jobCode), passportId);
        assert.deepEqual(plan.copies, [
            { from: legacy("M0000001.pdf"), to: to(first, "M0000001") }, { from: legacy("M0000002.pdf"), to: to(second, "M0000002") },
            { from: legacy("M0000003.pdf"), to: to(first, "M0000003") }, { from: legacy("M0000004.pdf"), to: to(third, "M0000004") },
        ]);
        assert.deepEqual(plan.rowUpdates.map((u) => [u.id, u.to]), rows.map((r, i) => [r.id, plan.copies[i].to]));
        assert.deepEqual(plan.excel.map((g) => [g.folder, g.files.map((f) => f.split("/").at(-1)), g.candidateCount]), [
            [jobFolderPath(DAY, first.jobCode), ["Candidate_Details_Acme Builders.xlsx", "Extra_Details_Acme Builders.xlsx"], 2],
            [jobFolderPath(DAY, second.jobCode), ["Candidate_Details_Acme Builders.xlsx", "Extra_Details_Acme Builders.xlsx"], 1],
            [jobFolderPath(DAY, third.jobCode), ["Candidate_Details_Beta Steel.xlsx", "Extra_Details_Beta Steel.xlsx"], 1],
        ]);
        assert.deepEqual(plan.deletes.sort(), [
            "Candidate_Details_Acme Builders.xlsx", "Candidate_Details_Beta Steel.xlsx", "Extra_Details_Acme Builders.xlsx", "Extra_Details_Beta Steel.xlsx",
            "M0000001.pdf", "M0000002.pdf", "M0000003.pdf", "M0000004.pdf",
        ].map(legacy).sort());
        assert.deepEqual(plan.unmapped.objects.map((o) => [o.key, o.reason]).sort(), [
            [legacy("Candidate_Details_Gone Client.xlsx"), "NO_RECORD_FOR_CLIENT"], [legacy("STRAY0001.pdf"), "NO_RECORD"],
        ]);
        assert.deepEqual([plan.records, plan.alreadyMigrated, plan.unmapped.records, plan.unmapped.missingSources], [4, 0, [], []]);
        // Read only.
        assert.deepEqual(new Map([...bucket.objects].map(([k, v]) => [k, v.bytes])), before);
        assert.deepEqual(bucket.writes, []);
        assert.deepEqual((await prisma.visaSubmissionExtraction.findMany({ orderBy: { extractedAt: "asc" } })).map((r) => r.storagePath), rows.map((r) => r.storagePath));
    });

    test("apply: copies, records, Excel rebuilt per Job from the records (same structure), old objects deleted last; a second run does nothing", async () => {
        const { first, second, third } = await seedLegacy();
        const plan = await planVisaFolderMigration({ db: prisma, bucket });
        const result = await applyVisaFolderMigration({ db: prisma, bucket, plan });
        assert.deepEqual([result.copied.length, result.copyFailed, result.updated, result.excelWritten.length, result.excelFailed, result.deleted.length, result.deleteFailed], [4, [], 4, 6, [], 8, []]);
        // The order: every copy before any record, every Excel write before any delete.
        const lastCopy = Math.max(...bucket.writes.map((w, i) => (w.startsWith("copy:") ? i : -1)));
        const firstRemoveOfOld = bucket.writes.findIndex((w) => w.startsWith(`remove:${legacyPlanFolderPath(DAY)}`));
        const lastUpload = Math.max(...bucket.writes.map((w, i) => (w.startsWith("upload:") ? i : -1)));
        assert.ok(lastCopy < lastUpload && lastUpload < firstRemoveOfOld, bucket.writes.join("\n"));

        const records = await prisma.visaSubmissionExtraction.findMany({ orderBy: { extractedAt: "asc" } });
        assert.deepEqual(records.map((r) => r.storagePath), [
            extractionPdfPath(planFolderPath(DAY, first.jobCode), "M0000001"), extractionPdfPath(planFolderPath(DAY, second.jobCode), "M0000002"),
            extractionPdfPath(planFolderPath(DAY, first.jobCode), "M0000003"), extractionPdfPath(planFolderPath(DAY, third.jobCode), "M0000004"),
        ]);
        for (const r of records) assert.ok(bucket.bytes(r.storagePath).equals(pdf(`signed-${r.passportId}`)), r.passportId);

        const details = await sheet(`${jobFolderPath(DAY, first.jobCode)}/Candidate_Details_Acme Builders.xlsx`);
        assert.deepEqual([1, 2, 3].map((r) => [1, 2, 3].map((c) => details.getRow(r).getCell(c).value)), [["First name", "Last name", "Passport number"], ["First1", "Perera", "M0000001"], ["First3", "Perera", "M0000003"]]);
        const extra = await sheet(`${jobFolderPath(DAY, first.jobCode)}/Extra_Details_Acme Builders.xlsx`);
        assert.equal(extra.getCell(1, 1).value, "EXTRA DETAIL FOR (Acme Builders)");
        assert.deepEqual([3, 4].map((r) => [extra.getRow(r).getCell(2).value, extra.getRow(r).getCell(5).value, extra.getRow(r).getCell(7).value]), [[1, "Mason", "M0000001"], [2, "Mason", "M0000003"]]);
        const secondExtra = await sheet(`${jobFolderPath(DAY, second.jobCode)}/Extra_Details_Acme Builders.xlsx`);
        assert.deepEqual([secondExtra.getRow(3).getCell(2).value, secondExtra.getRow(3).getCell(5).value, secondExtra.getRow(3).getCell(7).value], [1, "Carpenter", "M0000002"], "each Job its own Running No. and Primary Trade");

        assert.deepEqual([...bucket.objects.keys()].filter((k) => k.startsWith(legacyPlanFolderPath(DAY))).sort(), [legacy("Candidate_Details_Gone Client.xlsx"), legacy("STRAY0001.pdf")], "only the unmapped objects stay");

        const writes = bucket.writes.length;
        const again = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([again.copies, again.rowUpdates, again.excel, again.deletes, again.alreadyMigrated], [[], [], [], [], 4]);
        assert.equal(again.unmapped.objects.length, 2);
        assert.deepEqual(await applyVisaFolderMigration({ db: prisma, bucket, plan: again }), { copied: [], copyFailed: [], updated: 0, excelWritten: [], excelFailed: [], deleted: [], deleteFailed: [], keptBecauseOfFailures: [] });
        assert.equal(bucket.writes.length, writes, "nothing written the second time");
    });

    test("a failed copy: that record stays on its old path, its Job's Excel files are not rebuilt and nothing it depends on is deleted; the rerun finishes", async () => {
        const { first, third } = await seedLegacy();
        bucket.failCopy.add(legacy("M0000003.pdf"));
        const result = await applyVisaFolderMigration({ db: prisma, bucket, plan: await planVisaFolderMigration({ db: prisma, bucket }) });
        assert.deepEqual(result.copyFailed.map((c) => c.from), [legacy("M0000003.pdf")]);
        assert.equal(result.updated, 3);
        assert.deepEqual(result.excelFailed.map((e) => e.folder), [jobFolderPath(DAY, first.jobCode)]);
        assert.ok(bucket.bytes(legacy("M0000003.pdf")), "the source of the failed copy is kept");
        assert.ok(bucket.bytes(legacy("Candidate_Details_Acme Builders.xlsx")), "its day's old Excel files are kept");
        assert.ok(bucket.bytes(`${jobFolderPath(DAY, third.jobCode)}/Extra_Details_Beta Steel.xlsx`), "another Job is done");
        assert.equal((await prisma.visaSubmissionExtraction.findFirst({ where: { passportId: "M0000003" } })).storagePath, legacy("M0000003.pdf"));

        bucket.failCopy.clear();
        const rerun = await applyVisaFolderMigration({ db: prisma, bucket, plan: await planVisaFolderMigration({ db: prisma, bucket }) });
        assert.deepEqual([rerun.copyFailed, rerun.excelFailed], [[], []]);
        const details = await sheet(`${jobFolderPath(DAY, first.jobCode)}/Candidate_Details_Acme Builders.xlsx`);
        assert.deepEqual([details.getRow(2).getCell(3).value, details.getRow(3).getCell(3).value], ["M0000001", "M0000003"], "rebuilt from every record of the Job, the one moved before included");
        assert.equal(bucket.bytes(legacy("M0000003.pdf")), null);
        assert.equal(bucket.bytes(legacy("Extra_Details_Acme Builders.xlsx")), null);
        const final = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([final.copies.length, final.rowUpdates.length, final.deletes.length], [0, 0, 0]);
    });

    test("a record whose old file is gone: moved when its new file exists, else reported (FILE_MISSING) and left alone", async () => {
        const { first } = await seedLegacy();
        bucket.objects.delete(legacy("M0000001.pdf"));
        let plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual(plan.unmapped.missingSources.map((m) => m.storagePath), [legacy("M0000001.pdf")]);
        assert.ok(!plan.rowUpdates.some((u) => u.from === legacy("M0000001.pdf")));
        bucket.store(extractionPdfPath(planFolderPath(DAY, first.jobCode), "M0000001"), pdf("copied-earlier"));
        plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual(plan.unmapped.missingSources, []);
        assert.ok(plan.rowUpdates.some((u) => u.from === legacy("M0000001.pdf")) && !plan.copies.some((c) => c.from === legacy("M0000001.pdf")));
    });

    test("legacySignedPassportOf: only a bare {passportId}.pdf needs the rename", () => {
        assert.equal(legacySignedPassportOf("N1.pdf"), "N1");
        assert.equal(legacySignedPassportOf("N1_Signed.pdf"), null);
        assert.equal(legacySignedPassportOf("N1_Unsigned.pdf"), null);
        assert.equal(legacySignedPassportOf("Candidate_Details_X.xlsx"), null);
        assert.equal(signedPdfFileName("N1"), "N1_Signed.pdf");
    });

    // Signed PDFs already on the Job layout under the old name: renamed in place; new-name and unsigned files untouched.
    async function seedJobLayoutOldNames() {
        const job = await createJob({ clientName: "Acme Builders", trade: "Mason" });
        const folder = planFolderPath(DAY, job.jobCode);
        const rows = {};
        for (const [passportId, name] of [["R0000001", "R0000001.pdf"], ["R0000002", "R0000002_Signed.pdf"]]) {
            await candidate(passportId, { job });
            bucket.store(`${folder}/${name}`, pdf(`signed-${passportId}`));
            rows[passportId] = await prisma.visaSubmissionExtraction.create({
                data: { passportId, jobId: job.id, clientName: "Acme Builders", storagePath: `${folder}/${name}`, extractedAt: new Date(Date.UTC(2026, 10, 20, 4, 1)), extractedById: USERS.ADMIN.adminId },
            });
        }
        bucket.store(`${folder}/R0000001_Unsigned.pdf`, pdf("unsigned"));
        bucket.store(`${folder}/STRAY0002.pdf`, pdf("stray"));
        return { job, folder, rows };
    }

    test("job-layout rename: {passportId}.pdf -> _Signed.pdf; _Signed and _Unsigned untouched; strays reported; dry run writes nothing", async () => {
        const { folder, rows } = await seedJobLayoutOldNames();
        const before = new Map([...bucket.objects].map(([k, v]) => [k, v.bytes]));
        const plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual(plan.copies, [{ from: `${folder}/R0000001.pdf`, to: `${folder}/R0000001_Signed.pdf` }]);
        assert.deepEqual(plan.rowUpdates.map((u) => [u.id, u.from, u.to]), [[rows.R0000001.id, `${folder}/R0000001.pdf`, `${folder}/R0000001_Signed.pdf`]]);
        assert.deepEqual(plan.deletes, [`${folder}/R0000001.pdf`]);
        assert.deepEqual(plan.excel, [], "no Excel rebuild for a pure rename");
        assert.equal(plan.signedRenames, 1);
        assert.deepEqual(plan.unmapped.objects, [{ key: `${folder}/STRAY0002.pdf`, reason: "NO_RECORD" }]);
        assert.deepEqual(new Map([...bucket.objects].map(([k, v]) => [k, v.bytes])), before);
        assert.deepEqual(bucket.writes, []);
    });

    test("job-layout rename apply: copy, record updated only while it still matches, old deleted last; the second run does nothing", async () => {
        const { folder, rows } = await seedJobLayoutOldNames();
        const plan = await planVisaFolderMigration({ db: prisma, bucket });
        const result = await applyVisaFolderMigration({ db: prisma, bucket, plan });
        assert.deepEqual([result.copied.length, result.updated, result.deleted, result.copyFailed, result.deleteFailed], [1, 1, [`${folder}/R0000001.pdf`], [], []]);
        assert.ok(bucket.writes.findIndex((w) => w.startsWith("copy:")) < bucket.writes.findIndex((w) => w.startsWith(`remove:${folder}/R0000001.pdf`)));
        assert.ok(bucket.bytes(`${folder}/R0000001_Signed.pdf`).equals(pdf("signed-R0000001")));
        assert.equal(bucket.bytes(`${folder}/R0000001.pdf`), null);
        assert.ok(bucket.bytes(`${folder}/R0000001_Unsigned.pdf`) && bucket.bytes(`${folder}/R0000002_Signed.pdf`) && bucket.bytes(`${folder}/STRAY0002.pdf`));
        assert.equal((await prisma.visaSubmissionExtraction.findUnique({ where: { id: rows.R0000001.id } })).storagePath, `${folder}/R0000001_Signed.pdf`);
        assert.equal((await prisma.visaSubmissionExtraction.findUnique({ where: { id: rows.R0000002.id } })).storagePath, `${folder}/R0000002_Signed.pdf`);
        const writes = bucket.writes.length;
        const again = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([again.copies, again.rowUpdates, again.deletes, again.signedRenames], [[], [], [], 0]);
        await applyVisaFolderMigration({ db: prisma, bucket, plan: again });
        assert.equal(bucket.writes.length, writes);
    });

    test("job-layout rename after an interrupted run: new file exists, record still old -> record updated; both missing -> reported", async () => {
        const { folder, rows } = await seedJobLayoutOldNames();
        bucket.store(`${folder}/R0000001_Signed.pdf`, pdf("signed-R0000001"));
        let plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([plan.copies.length, plan.rowUpdates.length], [1, 1], "the old file is still there: copied over the new one");
        bucket.objects.delete(`${folder}/R0000001.pdf`);
        plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([plan.copies, plan.deletes, plan.rowUpdates.map((u) => u.id)], [[], [], [rows.R0000001.id]]);
        bucket.objects.delete(`${folder}/R0000001_Signed.pdf`);
        plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([plan.rowUpdates, plan.unmapped.missingSources.map((m) => m.id)], [[], [rows.R0000001.id]]);
    });

    test("one pass: the old day layout and the job-layout old names are renamed together", async () => {
        const { first } = await seedLegacy();
        const { folder } = await seedJobLayoutOldNames();
        const plan = await planVisaFolderMigration({ db: prisma, bucket });
        assert.equal(plan.copies.length, 5);
        assert.ok(plan.copies.every((c) => c.to.endsWith("_Signed.pdf")));
        assert.ok(plan.copies.some((c) => c.from === `${folder}/R0000001.pdf`) && plan.copies.some((c) => c.from === legacy("M0000001.pdf") && c.to === `${planFolderPath(DAY, first.jobCode)}/M0000001_Signed.pdf`));
        await applyVisaFolderMigration({ db: prisma, bucket, plan });
        const rows = await prisma.visaSubmissionExtraction.findMany();
        assert.ok(rows.every((r) => r.storagePath.endsWith("_Signed.pdf")));
        const again = await planVisaFolderMigration({ db: prisma, bucket });
        assert.deepEqual([again.copies, again.rowUpdates, again.deletes], [[], [], []]);
    });
});
