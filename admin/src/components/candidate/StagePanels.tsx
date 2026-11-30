import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { canVerifyCandidate, canVerifyDocuments, useAuth } from "../../auth/AuthProvider";
import { ApiError } from "../../api/client";
import {
    POLICE_REPORT_VARIANTS,
    STAGE_LABELS,
    TEST_RESULT_OPTIONS,
    activeJobsOf,
    missingOf,
    setCandidateVerification,
    updateCandidate,
    updateCandidateStage,
    type CandidateDetails,
    type CandidateDetailsInput,
    type CandidateStageKey,
    type StageCompletion,
    type StageState,
    type TestResult,
    type UploadedCandidate,
    type VariantDocumentType,
} from "../../api/candidates";
import { canUseVisaSubmission } from "../../auth/roles";
import { DatePicker } from "../DatePicker";
import { Icon } from "../Icon";
import { DialogError, primaryButton, secondaryButton } from "../Dialog";
import { CandidateFields, completionGaps, detailsFrom, Field, fieldControl, isSameAsContactError, SAME_AS_CONTACT, textAreaControl, validateDetails } from "./CandidateFields";
import { DocumentRow, VIDEO_ACCEPT } from "./DocumentRow";
import { exportDocumentSubmissionPdf } from "./exportPdf";
import { FormChangesButtons, mergeRefreshed, useTakeConfirmed } from "./submittedChanges";
import { useVisaSubmissionDownload } from "./VisaSubmissionDownload";

type PanelProps = { details: CandidateDetails; canEdit: boolean; onChange: (details: CandidateDetails) => void };

const NOT_ASSIGNED = "Not assigned";
// Shown under Job ID when the displayed Job is the latest earlier one (the candidate has no current Job).
const HISTORICAL_JOB_NOTE: Record<NonNullable<StageState["jobStatus"]>, string> = {
    PROCESSING: "Previous job",
    COMPLETED: "Completed job (not current)",
    CANCELLED: "Cancelled job (not current)",
    REMOVED: "Candidate was removed from this job (not current)",
};

const stageOf = (details: CandidateDetails, stage: CandidateStageKey) => details.stages.find((s) => s.stage === stage)!;

function PanelHeading({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
    return (
        <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
                <h2 className="text-headline-sm text-ink">{title}</h2>
                {description && <p className="mt-1 text-body-sm text-ink-muted">{description}</p>}
            </div>
            {action}
        </div>
    );
}

// Completion (a checkbox, or the automatic status), error, and Cancel / Save changes.
// actions: more buttons left of Cancel (Candidate details: Confirm All / Reject All), shown even when
// the form itself is read-only.
function PanelFooter({ status, canEdit, busy, dirty, error, onCancel, actions }: {
    status: ReactNode;
    canEdit: boolean;
    busy: boolean;
    dirty: boolean;
    error: string | null;
    onCancel?: () => void;
    actions?: ReactNode;
}) {
    return (
        <div className="mt-6 border-t border-border pt-4">
            {status}
            <DialogError message={error} />
            <div className="mt-4 flex flex-wrap justify-end gap-2 empty:hidden">
                {actions}
                {canEdit && onCancel && (
                    <>
                        <button type="button" onClick={onCancel} disabled={busy || !dirty} className={secondaryButton}>Cancel</button>
                        <button type="submit" disabled={busy || !dirty} className={primaryButton}>{busy ? "Saving…" : "Save changes"}</button>
                    </>
                )}
            </div>
        </div>
    );
}

// lockedReason: the stage can't be completed yet (it stays un-tickable; a completed stage can still be unticked).
function CompletedCheckbox({ completed, onChange, disabled, lockedReason = null }: { completed: boolean; onChange: (value: boolean) => void; disabled: boolean; lockedReason?: string | null }) {
    const id = useId();
    const locked = Boolean(lockedReason) && !completed;
    return (
        <div>
            <label htmlFor={id} className="inline-flex items-center gap-2 text-body-sm text-ink">
                <input id={id} type="checkbox" checked={completed} disabled={disabled || locked} onChange={(event) => onChange(event.target.checked)} className="size-4 accent-primary" />
                Stage completed
            </label>
            {locked && <p className="mt-1 text-label-sm text-ink-muted">{lockedReason}</p>}
        </div>
    );
}

// The candidate holds an active Job, and their saved Test details result is PASS: what the visa stages and the
// Scans need (the server checks the same, candidateService.js requireVisaPrerequisites / requireJobForScan).
const hasActiveJob = (details: CandidateDetails) => activeJobsOf(details.jobAssignments).length > 0;
const testPassed = (details: CandidateDetails) => details.stages.find((s) => s.stage === "TEST_DETAILS")?.testResult === "PASS";
const VISA_STAGES: readonly CandidateStageKey[] = ["VISA_SUBMISSION", "VISA_APPROVAL"];
// Why a visa stage can't be completed yet, or null.
export function visaLockReason(details: CandidateDetails): string | null {
    if (!testPassed(details)) return "The candidate must pass the test before this stage can be completed.";
    if (!hasActiveJob(details)) return "Assign the candidate to a Job before completing this stage.";
    return null;
}
// Why the signed Visa submission document can't be uploaded yet (the server's gate, shown up front from
// the candidate's visaSubmissionUpload): each missing prerequisite (Candidate Details, Additional Details,
// Document Submission verified), or null. The server checks again (409 VISA_PREREQUISITES_MISSING).
export function visaUploadLockReason(details: CandidateDetails): string | null {
    const gate = details.visaSubmissionUpload;
    if (!gate || gate.ready) return null;
    return gate.missing.length
        ? `The signed document can't be uploaded yet: ${gate.missing.map((m) => m.message).join("; ")}.`
        : "The signed document can't be uploaded yet.";
}
export const SCAN_LOCK_REASON = "Scans can be uploaded once the candidate is assigned to a Job.";

// Test details and Job details complete themselves on the server when their required fields are filled
// (src/services/stageCompletion.js); the panel only shows the result.
const AUTO_COMPLETION_HINT: Partial<Record<CandidateStageKey, string>> = {
    TEST_DETAILS: "Completes when the agent name, test ID, test date and a PASS result are filled in.",
    JOB_DETAILS: "Completes when a Job is assigned and the date is filled in.",
};

// Stages completed by their data: done, or what is still missing.
function AutomaticStatus({ stage, completedLabel = "Stage completed" }: { stage: StageState; completedLabel?: string }) {
    return stage.completed ? (
        <p className="inline-flex items-center gap-1.5 text-body-sm text-verified"><Icon name="check" className="size-4" />{completedLabel}</p>
    ) : (
        <p className="text-body-sm text-ink-muted">Missing: {stage.missing.join(", ")}</p>
    );
}

function AutoCompletionStatus({ stage, completed }: { stage: CandidateStageKey; completed: boolean }) {
    return completed ? (
        <p className="inline-flex items-center gap-1.5 text-body-sm text-verified"><Icon name="check" className="size-4" />Stage completed</p>
    ) : (
        <p className="text-body-sm text-ink-muted">{AUTO_COMPLETION_HINT[stage]}</p>
    );
}

// Document Submission completes by verification only: verified, all five on record and waiting for it, or what is missing.
function DocumentSubmissionStatus({ details, stage }: { details: CandidateDetails; stage: StageState }) {
    const submission = details.documentSubmission;
    if (stage.completed) {
        return <p className="inline-flex items-center gap-1.5 text-body-sm text-verified"><Icon name="check" className="size-4" />Documents verified: Document submission is completed</p>;
    }
    if (submission?.ready) return <p className="text-body-sm text-ink-muted">All five required documents are on record. Document submission is completed when the documents are verified.</p>;
    const missing = submission ? submission.missing.map((m) => m.label) : stage.missing;
    return <p className="text-body-sm text-ink-muted">Missing: {missing.join(", ")}</p>;
}

// "Verify details" (ADMIN, OWNER) / "Verify documents" (ADMIN, OWNER, TEAM_LEAD, ANALYST on allocated candidates):
// an explicit manual action behind the Candidate list Status. The buttons follow the candidate's `permissions`
// (a convenience; the server checks every request). Saving or completing the stage never verifies it, and the server
// also refuses to verify an incomplete stage. Document Submission completes ONLY by this verification, and any
// change to a required document resets it.
function VerifyBar({ details, kind, onChange }: { details: CandidateDetails; kind: "DETAILS" | "DOCUMENTS"; onChange: (details: CandidateDetails) => void }) {
    const { user, token } = useAuth();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [missing, setMissing] = useState<{ key: string; label: string }[]>([]);
    const state = kind === "DETAILS" ? details.verification.details : details.verification.documents;
    const noun = kind === "DETAILS" ? "details" : "documents";
    const docs = kind === "DOCUMENTS";
    // Something to verify: the Candidate details stage is complete / all five required documents are on record.
    const ready = !docs
        ? Boolean(details.stages.find((s) => s.stage === "CANDIDATE_DETAILS")?.completed)
        : details.documentSubmission ? details.documentSubmission.ready : details.requiredDocuments.length > 0 && details.requiredDocuments.every((r) => r.included);
    const missingDocuments = details.documentSubmission?.missing ?? details.requiredDocuments.filter((r) => !r.included).map((r) => ({ key: r.key, label: r.label }));
    const permissions = details.permissions;
    const canVerify = docs
        ? (permissions ? permissions.verifyDocuments : canVerifyDocuments(user))
        : (permissions ? permissions.verifyDetails : canVerifyCandidate(user));
    if (!state && !canVerify) return null;
    const change = async (verified: boolean) => {
        if (!token) return;
        setBusy(true);
        setError(null);
        setMissing([]);
        try {
            onChange(await setCandidateVerification(token, details.candidate.passportId, kind, verified));
        } catch (caught) {
            if (caught instanceof ApiError && caught.code === "DOCUMENTS_MISSING") {
                // A document was removed since this page was read: say which ones, from the server's own list.
                const list = missingOf(caught);
                setMissing(list);
                setError(list.length ? "The documents could not be verified: required documents are missing." : caught.message);
            } else {
                setError(message(caught));
            }
        } finally {
            setBusy(false);
        }
    };
    const disabledReason = state ? undefined : !ready ? (docs ? "Add all five required documents first" : "Complete the details first") : undefined;
    return (
        <div className="mt-6 rounded-lg border border-border px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className={`inline-flex items-center gap-1.5 text-body-sm ${state ? "text-verified" : "text-ink-muted"}`}>
                    {state && <Icon name="check" className="size-4" />}
                    {state ? `Verified${state.by ? ` by ${state.by}` : ""} on ${state.at.slice(0, 10)}` : `Not verified yet`}
                </p>
                {canVerify && (
                    <button type="button" disabled={busy || (!state && !ready)} title={disabledReason} onClick={() => change(!state)} className={state ? secondaryButton : primaryButton}>
                        {busy ? "Saving…" : state ? `Remove ${noun} verification` : `Verify ${noun}`}
                    </button>
                )}
            </div>
            {docs && canVerify && (
                <>
                    <p className="mt-2 text-label-sm text-ink-muted">
                        Document submission is completed by verifying the documents, not automatically: uploading them is not enough.
                        Changing, replacing or removing a required document resets the verification.
                    </p>
                    {!state && !ready && missingDocuments.length > 0 && (
                        <div className="mt-2">
                            <p className="text-label-sm text-ink-muted">Add these documents before verifying:</p>
                            <ul aria-label="Documents still missing" className="mt-1 list-disc pl-5 text-label-sm text-ink">
                                {missingDocuments.map((m) => <li key={m.key}>{m.label}</li>)}
                            </ul>
                        </div>
                    )}
                </>
            )}
            <DialogError message={error} />
            {missing.length > 0 && (
                <ul aria-label="Missing documents" className="mt-1 list-disc pl-5 text-label-sm text-ink">
                    {missing.map((m) => <li key={m.key}>{m.label}</li>)}
                </ul>
            )}
        </div>
    );
}

const message = (caught: unknown) => (caught instanceof ApiError ? caught.message : "The changes could not be saved.");

const VISA_SUBMISSION_READ_ONLY = "Only an Admin or Team Lead can upload or remove the visa submission document.";
const rejectNonPdf = (file: File) => (file.type === "application/pdf" ? null : "Only PDF files can be uploaded as the visa submission document.");

// The signed Visa submission document (PDF only) and the Download of the unsigned file to sign:
// both for roles.ts VISA_SUBMISSION_ROLES only. Another candidate role sees the row read only.
function VisaSubmissionDocument({ details, canEdit, onChange }: PanelProps) {
    const { user } = useAuth();
    const passportId = details.candidate.passportId;
    // The server's permission for this candidate; the role list is the fallback (an older answer).
    const allowed = details.permissions ? details.permissions.visaSubmission : canUseVisaSubmission(user);
    const download = useVisaSubmissionDownload(passportId, { saveCopy: allowed });
    const [completion, setCompletion] = useState<StageCompletion | null>(null);
    const uploaded = ({ stageCompletion, ...next }: UploadedCandidate) => {
        setCompletion(stageCompletion ?? null);
        onChange(next);
    };
    return (
        <>
            <DocumentRow
                passportId={passportId}
                documentType="VISA_SUBMISSION"
                label="Visa submission document"
                description="Signed visa submission. Accepted format: PDF."
                accept="application/pdf"
                rejectFile={rejectNonPdf}
                document={details.documents.VISA_SUBMISSION}
                readOnly={!canEdit}
                removable={allowed}
                lockedReason={canEdit ? (allowed ? visaUploadLockReason(details) : VISA_SUBMISSION_READ_ONLY) : null}
                actions={allowed ? download.button : undefined}
                onUploaded={uploaded}
            />
            {allowed && download.panel}
            {completion && (
                completion.completed ? (
                    <p role="status" className="mt-2 inline-flex items-center gap-1 text-label-sm text-verified"><Icon name="check" className="size-3.5" />Document saved. The Visa submission stage is now completed.</p>
                ) : (
                    <p role="status" className="mt-2 rounded-lg border border-review-border bg-review-bg px-3 py-2 text-label-sm text-review">
                        Document saved, but the stage was not completed: {completion.reason ?? "its requirements are not met yet."}
                    </p>
                )
            )}
        </>
    );
}

// Test details and Job details (completion follows their data) and the stages completed by an admin
// (Visa submission, Visa approval): notes and completion. Test details also
// shows the candidate's job (from the Job assignment, read-only) and records the
// test's result and the date it was sat; the client name shown with them comes
// from the candidate's record.
export function NotesStage({ details, canEdit, onChange, stage }: PanelProps & { stage: CandidateStageKey }) {
    const { token } = useAuth();
    const saved = stageOf(details, stage);
    const isTest = stage === "TEST_DETAILS";
    const isJob = stage === "JOB_DETAILS";
    const [notes, setNotes] = useState(saved.notes ?? "");
    const [completed, setCompleted] = useState(saved.completed);
    const [agentName, setAgentName] = useState(saved.testAgentName ?? "");
    const [testRef, setTestRef] = useState(saved.testId ?? "");
    const [jobDate, setJobDate] = useState(saved.jobDate ?? "");
    const [testResult, setTestResult] = useState<TestResult | "">(saved.testResult ?? "");
    const [testDate, setTestDate] = useState(saved.testDate ?? "");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const notesId = useId();
    const testId = useId();
    const autoCompleted = isTest || isJob;
    const dirty = notes !== (saved.notes ?? "") || (!autoCompleted && completed !== saved.completed)
        || (isTest && (agentName !== (saved.testAgentName ?? "") || testRef !== (saved.testId ?? "") || testResult !== (saved.testResult ?? "") || testDate !== (saved.testDate ?? "")))
        || (isJob && jobDate !== (saved.jobDate ?? ""));

    const showSaved = (state: StageState) => {
        setNotes(state.notes ?? "");
        setCompleted(state.completed);
        setAgentName(state.testAgentName ?? "");
        setTestRef(state.testId ?? "");
        setJobDate(state.jobDate ?? "");
        setTestResult(state.testResult ?? "");
        setTestDate(state.testDate ?? "");
    };

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!token) return;
        setBusy(true);
        setError(null);
        try {
            const next = await updateCandidateStage(token, details.candidate.passportId, stage, {
                notes: notes.trim() || null,
                ...(autoCompleted ? {} : { completed }),
                ...(isTest ? { testAgentName: agentName.trim() || null, testId: testRef.trim() || null, testResult: testResult || null, testDate: testDate || null } : {}),
                ...(isJob ? { jobDate: jobDate || null } : {}),
            });
            showSaved(stageOf(next, stage));
            onChange(next);
        } catch (caught) {
            setError(message(caught));
        } finally {
            setBusy(false);
        }
    };

    const notesAndFooter = (
        <>
            <div className="mt-4">
                <label htmlFor={notesId} className="mb-1 block text-label-sm text-ink-muted">{isJob ? "Note" : "Notes"}</label>
                <textarea id={notesId} rows={5} maxLength={2000} value={notes} disabled={!canEdit || busy} onChange={(event) => setNotes(event.target.value)} className={textAreaControl} />
            </div>
            <PanelFooter
                status={autoCompleted ? <AutoCompletionStatus stage={stage} completed={saved.completed} /> : <CompletedCheckbox completed={completed} onChange={setCompleted} disabled={!canEdit || busy} lockedReason={VISA_STAGES.includes(stage) && !saved.completed && canEdit ? visaLockReason(details) : null} />}
                canEdit={canEdit}
                busy={busy}
                dirty={dirty}
                error={error}
                onCancel={() => { showSaved(saved); setError(null); }}
            />
        </>
    );

    // Visa submission also takes its document. The upload row saves on its own
    // and sits outside the notes form (its remove dialog has a form of its own),
    // like the uploads in Candidate details. Uploading the signed document can
    // complete the stage on the server, and removing it reopens the stage; the
    // manual completion below still works.
    if (stage === "VISA_SUBMISSION") {
        return (
            <div>
                <PanelHeading title={STAGE_LABELS[stage]} />
                <div className="mt-4">
                    <VisaSubmissionDocument
                        details={details}
                        canEdit={canEdit}
                        onChange={(next) => {
                            // The server's completion replaces the checkbox's; typed notes stay.
                            setCompleted(stageOf(next, stage).completed);
                            onChange(next);
                        }}
                    />
                </div>
                <form onSubmit={submit}>{notesAndFooter}</form>
            </div>
        );
    }

    return (
        <form onSubmit={submit}>
            <PanelHeading title={STAGE_LABELS[stage]} />
            {isTest && (
                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                    <Field label="Agent name" htmlFor={`${testId}-agent`}>
                        <input id={`${testId}-agent`} value={agentName} maxLength={120} disabled={!canEdit || busy} onChange={(event) => setAgentName(event.target.value)} className={fieldControl} />
                    </Field>
                    <Field label="Test ID" htmlFor={`${testId}-test`}>
                        <input id={`${testId}-test`} value={testRef} maxLength={50} disabled={!canEdit || busy} onChange={(event) => setTestRef(event.target.value)} className={fieldControl} />
                    </Field>
                    <Field label="Test result" htmlFor={`${testId}-result`}>
                        <select
                            id={`${testId}-result`}
                            value={testResult}
                            disabled={!canEdit || busy}
                            onChange={(event) => setTestResult(TEST_RESULT_OPTIONS.find((o) => o.value === event.target.value)?.value ?? "")}
                            className={fieldControl}
                        >
                            <option value="">Select result…</option>
                            {TEST_RESULT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                    </Field>
                    <Field label="Test date" htmlFor={`${testId}-date`}>
                        <DatePicker id={`${testId}-date`} value={testDate} disabled={!canEdit || busy} onChange={setTestDate} className={fieldControl} />
                    </Field>
                </div>
            )}
            {isJob && (
                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                    {/* Job and Client come from the Job assignment (Jobs): shown, never typed here. */}
                    <Field label="Job ID" htmlFor={`${testId}-jobcode`}>
                        <input id={`${testId}-jobcode`} value={saved.jobCode ?? NOT_ASSIGNED} readOnly className={`${fieldControl} bg-canvas text-ink-muted`} />
                        {saved.jobSource === "HISTORICAL" && saved.jobStatus && <p className="mt-1 text-label-sm text-ink-muted">{HISTORICAL_JOB_NOTE[saved.jobStatus]}</p>}
                    </Field>
                    <Field label="Client name" htmlFor={`${testId}-jobclient`}>
                        <input id={`${testId}-jobclient`} value={saved.clientName ?? NOT_ASSIGNED} readOnly className={`${fieldControl} bg-canvas text-ink-muted`} />
                    </Field>
                    <Field label="Date" htmlFor={`${testId}-jobdate`}>
                        <DatePicker id={`${testId}-jobdate`} value={jobDate} disabled={!canEdit || busy} onChange={setJobDate} className={fieldControl} />
                    </Field>
                </div>
            )}
            {notesAndFooter}
        </form>
    );
}

const sameDetails = (a: CandidateDetailsInput, b: CandidateDetailsInput) => JSON.stringify(a) === JSON.stringify(b);

// Stage 2: the candidate's details, passport / NIC / skill video, and the
// comment for admins and analysts.
export function CandidateDetailsStage({ details, canEdit, onChange }: PanelProps) {
    const { token } = useAuth();
    const saved = stageOf(details, "CANDIDATE_DETAILS");
    const [form, setForm] = useState<CandidateDetailsInput>(() => detailsFrom(details.candidate));
    // When the record is refreshed (a confirmed Candidate Form value, Sync), fields the Admin has not touched follow
    // it and the confirmed field takes its new value; whatever else is being typed stays.
    const baseline = useRef(detailsFrom(details.candidate));
    const takeConfirmed = useTakeConfirmed();
    useEffect(() => {
        const next = detailsFrom(details.candidate);
        const previous = baseline.current;
        if (JSON.stringify(previous) === JSON.stringify(next)) return;
        baseline.current = next;
        const forced = takeConfirmed(Object.keys(next));
        setForm((current) => mergeRefreshed(current, previous, next, forced));
    }, [details.candidate, takeConfirmed]);
    const [comment, setComment] = useState(saved.notes ?? "");
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const commentId = useId();
    const passportId = details.candidate.passportId;
    const dirty = !sameDetails(form, detailsFrom(details.candidate)) || comment !== (saved.notes ?? "");

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!token) return;
        // Missing address / WhatsApp number don't block the save (the stage
        // just stays incomplete); they are shown under their fields.
        const errors = validateDetails(form, "details", { whatsappLocked: Boolean(details.candidate.whatsappNumber), original: detailsFrom(details.candidate) });
        setFieldErrors({ ...completionGaps(form), ...errors });
        if (Object.keys(errors).length) return;
        setBusy(true);
        setError(null);
        try {
            let next = details;
            if (!sameDetails(form, detailsFrom(details.candidate))) {
                next = await updateCandidate(token, passportId, form);
                onChange(next);
            }
            if (comment !== (saved.notes ?? "")) {
                next = await updateCandidateStage(token, passportId, "CANDIDATE_DETAILS", { notes: comment.trim() || null });
                onChange(next);
            }
            setForm(detailsFrom(next.candidate));
            setComment(stageOf(next, "CANDIDATE_DETAILS").notes ?? "");
        } catch (caught) {
            if (isSameAsContactError(caught)) setFieldErrors((current) => ({ ...current, contactNumber: SAME_AS_CONTACT }));
            else setError(message(caught));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div>
            <form onSubmit={submit}>
                <PanelHeading title="Candidate details" />
                <div className="mt-4">
                    <CandidateFields value={form} onChange={setForm} errors={fieldErrors} disabled={!canEdit || busy} passportId={{ value: passportId }} whatsappLocked={Boolean(details.candidate.whatsappNumber)} />
                </div>
            </form>
            <div className="mt-6 space-y-2">
                <DocumentRow passportId={passportId} documentType="PASSPORT" label="Passport" required document={details.documents.PASSPORT} readOnly={!canEdit} onUploaded={onChange} />
                <DocumentRow passportId={passportId} documentType="NIC" label="NIC document" document={details.documents.NIC} readOnly={!canEdit} onUploaded={onChange} />
                <DocumentRow passportId={passportId} documentType="SKILL_VIDEO" label="Skill video" document={details.documents.SKILL_VIDEO} accept={VIDEO_ACCEPT} readOnly={!canEdit} onUploaded={onChange} />
            </div>
            <form onSubmit={submit}>
                <div className="mt-6">
                    <label htmlFor={commentId} className="mb-1 block text-label-sm text-ink-muted">Comment</label>
                    <textarea id={commentId} rows={3} maxLength={2000} value={comment} disabled={!canEdit || busy} onChange={(event) => setComment(event.target.value)} placeholder="Internal note for admins and analysts" className={textAreaControl} />
                </div>
                <PanelFooter
                    status={<AutomaticStatus stage={saved} />}
                    canEdit={canEdit}
                    busy={busy}
                    dirty={dirty}
                    error={error}
                    onCancel={() => { setForm(detailsFrom(details.candidate)); setComment(saved.notes ?? ""); setFieldErrors({}); setError(null); }}
                    actions={<FormChangesButtons />}
                />
            </form>
            <VerifyBar details={details} kind="DETAILS" onChange={onChange} />
        </div>
    );
}

// A police report or an affidavit: one row per variant, each with its own
// file, so any or all of them can be on record (one is required). A stored
// one with no known variant (e.g. received on WhatsApp) is listed too; it can
// be removed, and a typed one uploaded beside it.
function VariantDocumentGroup({ passportId, documentType, label, variants, details, readOnly, onUploaded, required = false, requiredVariants = [] }: {
    passportId: string;
    documentType: VariantDocumentType;
    label: string;
    variants: readonly { value: string; label: string }[];
    details: CandidateDetails;
    readOnly: boolean;
    onUploaded: (details: CandidateDetails) => void;
    required?: boolean;
    requiredVariants?: readonly string[];
}) {
    const stored = details.variantDocuments[documentType];
    return (
        <section aria-label={label} className="space-y-2">
            <p className="text-label-md text-ink">{label}{required && <span className="text-critical"> *</span>}</p>
            <div className="space-y-2 border-l-2 border-border pl-3">
                {variants.map((option) => (
                    <DocumentRow
                        key={option.value}
                        passportId={passportId}
                        documentType={documentType}
                        label={option.label}
                        removeTitle={`${label} (${option.label})`}
                        variant={option.value}
                        document={stored.byVariant[option.value] ?? null}
                        readOnly={readOnly}
                        onUploaded={onUploaded}
                        required={requiredVariants?.includes(option.value)}
                    />
                ))}
                {stored.untyped && (
                    <DocumentRow
                        passportId={passportId}
                        documentType={documentType}
                        label="Type not set"
                        removeTitle={`${label} (type not set)`}
                        document={stored.untyped}
                        uploadable={false}
                        readOnly={readOnly}
                        onUploaded={onUploaded}
                    />
                )}
            </div>
        </section>
    );
}

// Stage 3: medical, the three police reports (SL Normal, SL Verified, Romania) and the scans, the five-document
// check, Verify documents, and the PDF export.
// Each upload saves on its own. The stage completes only when the documents are verified (not by uploading).
export function DocumentSubmissionStage({ details, canEdit, onChange }: PanelProps) {
    const saved = stageOf(details, "DOCUMENT_SUBMISSION");
    const [error, setError] = useState<string | null>(null);
    const passportId = details.candidate.passportId;

    const exportPdf = () => {
        setError(exportDocumentSubmissionPdf(details) ? null : "The browser blocked the export window. Allow pop-ups for this site and try again.");
    };

    return (
        <div>
            <PanelHeading
                title="Document submission"
                description="Accepted formats: PDF, JPG, PNG."
                action={(
                    <button type="button" onClick={exportPdf} className={`${secondaryButton} inline-flex items-center gap-1.5`}>
                        <Icon name="picture_as_pdf" className="size-4" />Export PDF
                    </button>
                )}
            />
            <ul className="mt-4 flex flex-wrap items-center gap-2 border-b border-border pb-4" aria-label="Required documents">
                <li className="text-label-sm text-ink-muted">Required checklist:</li>
                {details.requiredDocuments.map((r) => (
                    <li key={r.key} className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-label-sm ${r.included ? "border-verified-border bg-verified-bg text-verified" : "border-border text-ink-muted"}`}>
                        {r.included && <Icon name="check" className="size-3.5" />}
                        {r.label}
                        <span className="sr-only">{r.included ? "included" : "missing"}</span>
                    </li>
                ))}
            </ul>
            <div className="mt-4 space-y-3">
                <DocumentRow passportId={passportId} documentType="MEDICAL" label="Medical" required document={details.documents.MEDICAL} readOnly={!canEdit} onUploaded={onChange} />
                <DocumentRow passportId={passportId} documentType="POLICE_SLIP" label="Police slip" document={details.documents.POLICE_SLIP} readOnly={!canEdit} onUploaded={onChange} />
                <VariantDocumentGroup passportId={passportId} documentType="POLICE_REPORT" label="Police report" variants={POLICE_REPORT_VARIANTS} details={details} readOnly={!canEdit} onUploaded={onChange} required={true} requiredVariants={["SL_NORMAL", "SL_VERIFIED", "ROMANIA"]} />
                <DocumentRow passportId={passportId} documentType="SCAN" label="Scans" required description="Combined scanned documents" title="Please ensure this file contains: Agreement, English Affidavit, Sinhala Affidavit" document={details.documents.SCAN} readOnly={!canEdit} lockedReason={canEdit && !hasActiveJob(details) ? SCAN_LOCK_REASON : null} onUploaded={onChange} />
            </div>
            <PanelFooter
                status={<DocumentSubmissionStatus details={details} stage={saved} />}
                canEdit={canEdit}
                busy={false}
                dirty={false}
                error={error}
            />
            <VerifyBar details={details} kind="DOCUMENTS" onChange={onChange} />
        </div>
    );
}
