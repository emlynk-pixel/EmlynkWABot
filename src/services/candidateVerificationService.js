import crypto from "node:crypto";

import { ROLES, hasRole } from "../middleware/requireRole.js";
import { CandidateError, DOCUMENT_SUBMISSION_REQUIREMENTS, getCandidate, missingSubmissionRequirements } from "./candidateService.js";
import { candidateScope, isCandidateScoped, resolveUserCandidateScope } from "./candidateAccess.js";

// Explicit, manual verification of a candidate's details and documents (candidate_verification).
// Completing or saving data, an OCR-accepted document, or an upload never verifies anything.
//
// DOCUMENTS ("Verify documents") is the ONLY way the Document Submission stage completes: the stage is
// complete iff documents_verified_at is set (candidateService.js automaticStageCompleted). It needs the five
// requirements on record (candidateService.js DOCUMENT_SUBMISSION_REQUIREMENTS: Medical, SL Normal, SL
// Verified and Romania police reports, Scan; any status but SUPERSEDED, VERIFIED not required; the police
// slip optional, the passport not part of it). Who: DOCUMENTS_VERIFIER_ROLES (ADMIN, OWNER through hasRole,
// TEAM_LEAD, and an ANALYST for the candidates allocated to them); never REGISTRATION_DESK or JOB_HANDLER.
// Removing it (verified: false) takes the same permission.
// DETAILS needs the Candidate details stage complete; ADMIN (and OWNER) only, as before.
// Both are audited, in the same transaction. The route checks the role and resolves the candidate within
// the user's scope; this service checks both again (a caller that skipped the route can't widen them).
//
// Reset: a verification is cleared AUTOMATICALLY, in the same transaction as the change, when the
// data it covered changes (database triggers, migration 20261022120000_candidate_verification_reset;
// audited as DETAILS_VERIFICATION_RESET / DOCUMENTS_VERIFICATION_RESET when a signed-in user made the
// change). The documents trigger fires on PASSPORT, MEDICAL, POLICE_REPORT (every variant) and SCAN rows,
// so a passport change also clears Verify documents (the trigger is unchanged; see the Visa Submission docs).

export const VERIFICATION_KIND = Object.freeze({ DETAILS: "DETAILS", DOCUMENTS: "DOCUMENTS" });

// Verify / unverify documents. An OWNER is admitted through hasRole (a tier naming ADMIN admits OWNER).
export const DOCUMENTS_VERIFIER_ROLES = Object.freeze([ROLES.ADMIN, ROLES.TEAM_LEAD, ROLES.ANALYST]);
export const DETAILS_VERIFIER_ROLES = Object.freeze([ROLES.ADMIN]);
export const VERIFIER_ROLES = Object.freeze({ DETAILS: DETAILS_VERIFIER_ROLES, DOCUMENTS: DOCUMENTS_VERIFIER_ROLES });
export const mayVerify = (user, kind) => hasRole(user?.role, VERIFIER_ROLES[kind] ?? []);

export const VERIFICATION_AUDIT_ACTION = Object.freeze({
    DETAILS_VERIFICATION_RESET: "DETAILS_VERIFICATION_RESET",
    DOCUMENTS_VERIFICATION_RESET: "DOCUMENTS_VERIFICATION_RESET",
    VERIFY_DETAILS: "VERIFY_DETAILS",
    UNVERIFY_DETAILS: "UNVERIFY_DETAILS",
    VERIFY_DOCUMENTS: "VERIFY_DOCUMENTS",
    UNVERIFY_DOCUMENTS: "UNVERIFY_DOCUMENTS",
});

const CONFIG = {
    DETAILS: { stage: "CANDIDATE_DETAILS", at: "detailsVerifiedAt", by: "detailsVerifiedById", verify: "VERIFY_DETAILS", unverify: "UNVERIFY_DETAILS", code: "DETAILS_INCOMPLETE", message: "Complete the candidate details before verifying them." },
    DOCUMENTS: { at: "documentsVerifiedAt", by: "documentsVerifiedById", verify: "VERIFY_DOCUMENTS", unverify: "UNVERIFY_DOCUMENTS", code: "DOCUMENTS_MISSING", message: "Add every required document before verifying the documents" },
};

// POST /api/admin/candidates/:passportId/verification { kind: "DETAILS" | "DOCUMENTS", verified: boolean }
export function parseVerificationBody(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { errors: [{ field: "body", message: "must be a JSON object" }] };
    const errors = [];
    if (!Object.hasOwn(VERIFICATION_KIND, body.kind)) errors.push({ field: "kind", message: "must be DETAILS or DOCUMENTS" });
    if (typeof body.verified !== "boolean") errors.push({ field: "verified", message: "must be true or false" });
    return errors.length ? { errors } : { values: { kind: body.kind, verified: body.verified } };
}

// 409 DOCUMENTS_MISSING with `missing`: [{ key, label }] of the requirements not on record.
function documentsMissingError(missing) {
    const error = new CandidateError(409, CONFIG.DOCUMENTS.code, `${CONFIG.DOCUMENTS.message}: ${missing.map((m) => m.label).join(", ")}.`);
    error.missing = missing.map(({ key, label }) => ({ key, label }));
    return error;
}

// Sets or removes one verification. Repeating the current state changes and audits nothing.
// actor: the signed-in user (req.user: adminId and role, read from the database).
export async function setCandidateVerification({ db, actor, passportId, kind, verified, mayVerify: mayVerifyOverride = null, now = new Date() }) {
    const config = CONFIG[kind];
    if (!config) throw new CandidateError(400, "INVALID_KIND", "Unknown verification");
    const allowed = typeof mayVerifyOverride === "function" ? mayVerifyOverride(kind) : mayVerify(actor, kind);
    if (!allowed) throw new CandidateError(403, "VERIFICATION_FORBIDDEN", "Insufficient permissions");
    await db.$transaction(async (tx) => {
        // Within the user's scope (an Analyst: allocated to them), exactly like the route: otherwise 404.
        const scopedActor = await resolveUserCandidateScope(tx, actor);
        const inScope = isCandidateScoped(scopedActor)
            ? await tx.candidate.findFirst({ where: { AND: [{ passportId }, candidateScope(scopedActor)] }, select: { passportId: true } })
            : true;
        if (!inScope) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");
        const locked = await tx.$queryRaw`SELECT "passport_id" FROM "candidate" WHERE "passport_id" = ${passportId} FOR UPDATE`;
        if (!locked.length) throw new CandidateError(404, "NOT_FOUND", "Candidate not found");
        const row = await tx.candidateVerification.findUnique({ where: { passportId }, select: { [config.at]: true } });
        const already = Boolean(row?.[config.at]);
        if (already === verified) return;
        if (verified && kind === "DETAILS") {
            const ready = (await getCandidate({ db: tx, passportId })).stages.find((s) => s.stage === config.stage)?.completed;
            if (!ready) throw new CandidateError(409, config.code, config.message);
        }
        if (verified && kind === "DOCUMENTS") {
            // Read under the candidate row lock, in the same transaction as the write.
            const documents = await tx.document.findMany({
                where: { passportId, documentType: { in: [...new Set(DOCUMENT_SUBMISSION_REQUIREMENTS.map((r) => r.documentType))] } },
                select: { documentType: true, documentVariant: true, verificationStatus: true },
            });
            const missing = missingSubmissionRequirements(documents);
            if (missing.length) throw documentsMissingError(missing);
        }
        const data = verified ? { [config.at]: now, [config.by]: actor.adminId } : { [config.at]: null, [config.by]: null };
        await tx.candidateVerification.upsert({ where: { passportId }, create: { passportId, ...data }, update: data });
        await tx.auditLog.create({
            data: {
                auditId: crypto.randomUUID(), adminId: actor.adminId, action: verified ? config.verify : config.unverify, passportId,
                previousStatus: verified ? "NOT_VERIFIED" : "VERIFIED", newStatus: verified ? "VERIFIED" : "NOT_VERIFIED",
                reason: `${kind === "DETAILS" ? "Candidate details" : "Documents"} ${verified ? "verified" : "verification removed"}`,
            },
        });
    });
    return getCandidate({ db, passportId });
}
