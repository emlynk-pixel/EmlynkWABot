import crypto from "node:crypto";

import { completeAdditionalDetailsData } from "./completeAdditionalDetails.js";

// A candidate who may complete the visa stages and upload Scans (candidateService.js
// requireVisaPrerequisites / requireJobForScan): a saved Test details result PASS and an active Job.
// For tests on a real database (PGlite) whose subject is something else (audit, Sheet sync, roles, ...)
// but that complete a visa stage on the way. SYNTHETIC Agent, Client and Job only.
let sequence = 0;

// adminId: an existing user (the Job's creator and the assigner); left out, one synthetic admin is used.
export async function giveTestPassAndJob(prisma, passportId, adminId = null) {
    sequence += 1;
    if (!adminId) {
        adminId = "synth-visa-admin";
        await prisma.user.upsert({
            where: { adminId },
            create: { adminId, authUserId: "00000000-0000-4000-8000-0000000000ff", name: "Synth Visa Admin", email: "synth-visa-admin@example.invalid", role: "ADMIN" },
            update: {},
        });
    }
    await prisma.candidateStage.upsert({
        where: { passportId_stage: { passportId, stage: "TEST_DETAILS" } },
        // Only the result counts for the visa rule; left not completed so it shows as no completed stage.
        create: { passportId, stage: "TEST_DETAILS", testResult: "PASS", completed: false },
        update: { testResult: "PASS" },
    });
    const agent = await prisma.agent.create({ data: { name: `Synth Visa Agent ${sequence}` }, select: { id: true } });
    const client = await prisma.client.create({ data: { name: `Synth Visa Client ${sequence}` }, select: { id: true } });
    const job = await prisma.job.create({
        data: { jobCode: `JOB-2026-${900000 + sequence}`, clientId: client.id, responsibleAgentId: agent.id, countryCode: "RO", createdById: adminId },
        select: { id: true },
    });
    await prisma.jobCandidate.create({ data: { jobId: job.id, passportId, assignedBy: adminId, isActive: true } });
    return job.id;
}

const ensureSynthAdmin = async (prisma) => {
    const adminId = "synth-visa-admin";
    await prisma.user.upsert({
        where: { adminId },
        create: { adminId, authUserId: "00000000-0000-4000-8000-0000000000ff", name: "Synth Visa Admin", email: "synth-visa-admin@example.invalid", role: "ADMIN" },
        update: {},
    });
    return adminId;
};

// A candidate who may upload the SIGNED Visa Submission (candidateService.js visaUploadReadiness): Candidate
// Details complete (the required details and a passport on record), Additional Details complete, and the
// documents verified (candidate_verification.documents_verified_at; written last, because a new required
// document clears it). Values already on the candidate are kept. SYNTHETIC data only.
export async function giveVisaUploadPrerequisites(prisma, passportId, adminId = null) {
    const verifier = adminId ?? (await ensureSynthAdmin(prisma));
    const current = await prisma.candidate.findUnique({ where: { passportId } });
    const digits = crypto.createHash("sha256").update(passportId).digest("hex").replace(/\D/g, "").padEnd(9, "7").slice(0, 9);
    await prisma.candidate.update({
        where: { passportId },
        data: {
            firstName: current.firstName || "Nimal",
            otherName: current.otherName || "Perera",
            nic: current.nic || `19${digits}1`,
            passportIssueDate: current.passportIssueDate ?? new Date("2020-01-01"),
            passportExpiryDate: current.passportExpiryDate ?? new Date("2030-01-01"),
            job: current.job || "Mason",
            jobExperience: current.jobExperience || "5 years",
            whatsappNumber: current.whatsappNumber || `+947${digits.slice(0, 8)}`,
        },
    });
    const hasPassport = await prisma.document.count({ where: { passportId, documentType: "PASSPORT", verificationStatus: { not: "SUPERSEDED" } } });
    if (!hasPassport) {
        const bytes = Buffer.from(`%PDF-1.7 prerequisite passport ${passportId} ${crypto.randomUUID()}`);
        await prisma.document.create({
            data: {
                documentId: crypto.randomUUID(), passportId, documentType: "PASSPORT", originalFilename: "passport.pdf", storedFilename: "passport_prereq.pdf",
                storagePath: `clients/${passportId}/passport/passport_prereq.pdf`, mimeType: "application/pdf", fileSize: BigInt(bytes.length),
                receivedDate: new Date(), processingStatus: "STORED", verificationStatus: "VERIFIED", fileSha256: crypto.createHash("sha256").update(bytes).digest("hex"),
            },
        });
    }
    await prisma.candidateAdditionalDetails.upsert({ where: { passportId }, create: { passportId, ...completeAdditionalDetailsData() }, update: completeAdditionalDetailsData() });
    await prisma.candidateVerification.upsert({
        where: { passportId },
        create: { passportId, documentsVerifiedAt: new Date(), documentsVerifiedById: verifier },
        update: { documentsVerifiedAt: new Date(), documentsVerifiedById: verifier },
    });
}
