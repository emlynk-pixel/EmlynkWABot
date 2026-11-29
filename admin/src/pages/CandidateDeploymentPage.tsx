import { useEffect, useState } from "react";
import { Navigate, useLocation, useParams, useSearchParams } from "react-router";
import { CANDIDATE_STAGES, STAGE_LABELS, activeJobsOf, getAdditionalDetails, getCandidate, getFormSubmission, type AdditionalDetailsView, type CandidateDetails, type CandidateStageKey, type FailedUpload } from "../api/candidates";
import { useAdminResource } from "../api/useAdminResource";
import { canConfirmSubmittedChanges, canManageCandidates, useAuth } from "../auth/AuthProvider";
import { canWorkFollowUps } from "../auth/roles";
import { useBreadcrumbLabel } from "../components/Breadcrumbs";
import { CONFLICT_FIELD_PARAM, useConflictFocus } from "../components/candidate/formConflicts";
import { AdditionalDetailsPanel } from "../components/candidate/AdditionalDetailsPanel";
import { additionalDetailsComplete } from "../components/candidate/additionalDetailsCompletion";
import { CallLogDialog } from "../components/candidate/CallLogDialog";
import { CandidateStepper, type StepperStep } from "../components/candidate/CandidateStepper";
import { CandidateStatusPanel } from "../components/candidate/CandidateStatusPanel";
import { SubmittedChangesProvider } from "../components/candidate/submittedChanges";
import { JobAssignmentPanel } from "../components/candidate/JobAssignmentPanel";
import { CandidateDetailsStage, DocumentSubmissionStage, NotesStage } from "../components/candidate/StagePanels";
import { secondaryButton } from "../components/Dialog";
import { documentTypeLabel, formatDateTime } from "../components/format";
import { Icon } from "../components/Icon";
import { Card, ErrorState, LoadingState } from "../components/States";
import { isFromNotification, RECORD_GONE } from "../notifications/targets";

const isStage = (value: string | null): value is CandidateStageKey => CANDIDATE_STAGES.includes(value as CandidateStageKey);

// Which content shows under the stepper: a deployment stage, or the
// Additional details form (?tab=additional, opened from its step).
type TabKey = "deployment" | "additional";

// The progress stepper shows every stage, with Additional details right
// after Candidate details.
const ADDITIONAL_STEP = "ADDITIONAL_DETAILS";

// A candidate's page: who they are, the progress stepper, then the selected
// step's content: a stage (?stage=…, default the first incomplete one in
// the stepper) or the Additional details form (?tab=additional).
export function CandidateDeploymentPage() {
    const { passportId = "" } = useParams();
    const { user, token } = useAuth();
    const location = useLocation();
    const [searchParams, setSearchParams] = useSearchParams();
    const resource = useAdminResource(`candidate:${passportId}`, (token, signal) => getCandidate(token, passportId, signal));
    // The additional details: the Additional details step's circle and its form
    // (fetched once, here). savedAdditional: the copy from the last save, which
    // is newer than the loaded one until the next reload.
    const additional = useAdminResource(`candidate-additional:${passportId}`, (token, signal) => getAdditionalDetails(token, passportId, signal));
    const [savedAdditional, setSavedAdditional] = useState<AdditionalDetailsView | null>(null);
    // What the candidate submitted through the Candidate Form: feeds the submission panel and the
    // "Candidate submitted: ... [Confirm]" hints under the record's fields.
    const submission = useAdminResource(`form-submission:${passportId}`, (token, signal) => getFormSubmission(token, passportId, signal));
    const [updated, setUpdated] = useState<CandidateDetails | null>(null);
    const [callLogOpen, setCallLogOpen] = useState(false);
    const failedUploads = (location.state as { failedUploads?: FailedUpload[] } | null)?.failedUploads ?? [];

    // A reload (Sync) replaces any locally updated copy.
    useEffect(() => setUpdated(null), [resource.data]);
    useEffect(() => setSavedAdditional(null), [additional.data]);

    // Reset local state when the route parameter changes.
    useEffect(() => {
        setUpdated(null);
        setSavedAdditional(null);
        setCallLogOpen(false);
    }, [passportId]);

    // The additional details of THIS candidate: while another candidate's are
    // still held from the previous page, there are none yet.
    const ofThisCandidate = (view: AdditionalDetailsView | null) => (view && view.passportId.toUpperCase() === passportId.toUpperCase() ? view : null);
    const additionalView = ofThisCandidate(savedAdditional) ?? ofThisCandidate(additional.data);

    const details = updated ?? resource.data;
    const loaded = details && details.candidate.passportId.toUpperCase() === passportId.toUpperCase() ? details.candidate : null;
    useBreadcrumbLabel(loaded ? loaded.name ?? loaded.passportId : null);
    // Opened from the Candidates list's "!" (?field=<form field>): scroll to and focus that field once the
    // record, the Candidate Form review state and (for Additional details) its form are on screen.
    const focusField = searchParams.get(CONFLICT_FIELD_PARAM);
    const additionalReady = searchParams.get("tab") !== "additional" || Boolean(ofThisCandidate(savedAdditional) ?? ofThisCandidate(additional.data));
    useConflictFocus(focusField, Boolean(loaded) && Boolean(submission.data) && additionalReady);
    if (!details || details.candidate.passportId.toUpperCase() !== passportId.toUpperCase()) {
        // Opened from a notification whose candidate is gone (or no longer theirs): on to the list, with a message.
        if (resource.status === "error" && isFromNotification(location.state) && (resource.error.status === 404 || resource.error.status === 403)) {
            return <Navigate to="/candidates" replace state={{ notificationNotice: RECORD_GONE.candidate }} />;
        }
        return resource.status === "error"
            ? <Card><ErrorState message={resource.error.message} onRetry={resource.reload} /></Card>
            : <Card><LoadingState label="Loading candidate…" /></Card>;
    }

    // Only the stages this app knows (a newer or older server's other stages are not shown).
    const stepperStages = details.stages.filter((s) => isStage(s.stage));
    const requested = searchParams.get("stage");
    const current: CandidateStageKey = isStage(requested) ? requested : (stepperStages.find((s) => !s.completed)?.stage ?? stepperStages[0]?.stage ?? CANDIDATE_STAGES[0]);
    const tab: TabKey = searchParams.get("tab") === "additional" ? "additional" : "deployment";
    const selectTab = (next: TabKey) => setSearchParams(next === "additional" ? { tab: next } : {}, { replace: true });
    const select = (key: string) => (key === ADDITIONAL_STEP ? selectTab("additional") : setSearchParams({ stage: key }, { replace: true }));
    const steps: StepperStep[] = stepperStages.flatMap((s) => {
        const step = { key: s.stage, label: STAGE_LABELS[s.stage], completed: s.completed };
        return s.stage === "CANDIDATE_DETAILS"
            ? [step, { key: ADDITIONAL_STEP, label: "Additional details", completed: additionalDetailsComplete(additionalView?.details) }]
            : [step];
    });
    const canEdit = canManageCandidates(user);
    const c = details.candidate;
    const panelProps = { details, canEdit, onChange: setUpdated };
    // Files registration couldn't upload, as long as they're still missing:
    // the message goes once each one has been uploaded here.
    const stillMissing = failedUploads.filter((failed) => !details.documents[failed.documentType]);

    const submittedAt = submission.data && submission.data.passportId.toUpperCase() === passportId.toUpperCase() && submission.data.formStatus === "SUBMITTED" ? submission.data.submittedAt : null;
    const pendingChanges = submission.data && submission.data.passportId.toUpperCase() === passportId.toUpperCase() ? submission.data.pending ?? [] : [];
    const rejectedFields = submission.data && submission.data.passportId.toUpperCase() === passportId.toUpperCase()
        ? (submission.data.reviews ?? []).filter((review) => review.status === "REJECTED").map((review) => review.field)
        : [];
    // Fields the candidate answered "N/A" (the record stays empty): shown as "N/A", not as missing.
    const notApplicableFields = submission.data && submission.data.passportId.toUpperCase() === passportId.toUpperCase()
        ? (submission.data as { notApplicable?: string[] }).notApplicable ?? []
        : [];
    const afterConfirm = () => {
        resource.reload();
        additional.reload();
        submission.reload();
    };

    return (
        <SubmittedChangesProvider pending={pendingChanges} rejected={rejectedFields} notApplicable={notApplicableFields} canConfirm={canConfirmSubmittedChanges(user)} passportId={c.passportId} token={token} onConfirmed={afterConfirm} focusField={focusField}>
        <section aria-labelledby="page-title" className="space-y-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
                <div className="min-w-0">
                    <h1 id="page-title" className="truncate text-headline-lg text-ink">{c.name ?? c.passportId}</h1>
                    <p className="text-body-sm text-ink-muted">{[c.passportId, c.nic].filter(Boolean).join(" • ")}</p>
                    <div className="mt-2"><CandidateStatusPanel details={details} onChange={setUpdated} /></div>
                </div>
                <button type="button" onClick={() => setCallLogOpen(true)} className={`${secondaryButton} inline-flex items-center gap-1.5`}>
                    <Icon name="call" className="size-4" />Call log
                </button>
            </div>

            {stillMissing.length > 0 && (
                <p role="alert" className="rounded-lg border border-review-border bg-review-bg px-3 py-2 text-body-sm text-review">
                    The candidate was registered, but these files were not uploaded — {stillMissing.map((failed) => `${documentTypeLabel(failed.documentType)}: ${failed.message}`).join("; ")}
                </p>
            )}

            <JobAssignmentPanel
                assignments={details.jobAssignments}
                candidate={{ passportId: c.passportId, name: c.name }}
                testPassed={details.stages.find((s) => s.stage === "TEST_DETAILS")?.testResult === "PASS"}
                onChanged={setUpdated}
            />

            <Card className="px-4 py-5">
                <CandidateStepper steps={steps} current={tab === "additional" ? ADDITIONAL_STEP : current} onSelect={select} />
            </Card>

            {tab === "deployment" ? (
                <Card className="p-6">
                    {current === "CANDIDATE_DETAILS" && <CandidateDetailsStage key={current} {...panelProps} />}
                    {current === "DOCUMENT_SUBMISSION" && <DocumentSubmissionStage key={current} {...panelProps} />}
                    {current !== "CANDIDATE_DETAILS" && current !== "DOCUMENT_SUBMISSION" && <NotesStage key={current} stage={current} {...panelProps} />}
                </Card>
            ) : (
                <Card className="p-6">
                    {submittedAt && <p data-testid="form-status" className="mb-3 text-label-sm text-ink-muted">Candidate Form submitted: {formatDateTime(submittedAt)}</p>}
                    <AdditionalDetailsPanel
                        resource={{ data: additionalView, status: additional.status, errorMessage: additional.status === "error" ? additional.error.message : null, reload: additional.reload }}
                        canEdit={canEdit}
                        currentJob={details.jobAssignments.current}
                        activeJobs={activeJobsOf(details.jobAssignments)}
                        onSaved={setSavedAdditional}
                        distanceToBucharestKm={submittedAt ? submission.data?.submitted?.["contact.distanceToBucharestKm"] ?? null : null}
                    />
                </Card>
            )}

            {callLogOpen && <CallLogDialog passportId={c.passportId} candidate={c} canEdit={canEdit} canFlag={canWorkFollowUps(user)} onClose={() => setCallLogOpen(false)} />}
        </section>
        </SubmittedChangesProvider>
    );
}
