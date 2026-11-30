import { useEffect, useState, type ReactNode } from "react";
import { useAuth } from "../../auth/AuthProvider";
import { ApiError } from "../../api/client";
import { getVisaSubmissionFile, getVisaSubmissionManifest, recordVisaSubmissionDownload, saveUnsignedVisaSubmission, type VisaSubmissionManifest } from "../../api/candidates";
import { ConfirmDialog } from "../ConfirmDialog";
import { secondaryButton } from "../Dialog";
import { Icon } from "../Icon";
import { VisaMergeError, mergeVisaSubmission, saveVisaSubmissionPdf, verifiedSlots, visaSubmissionFileName, type MergeProgress } from "../../utils/visaSubmissionMerge";

export const NO_VERIFIED_DOCUMENT = "None of the visa submission documents is verified yet, so there is nothing to download.";

// The slots that will be left out, as the manifest orders them: "Medical (missing)".
const gapsOf = (manifest: VisaSubmissionManifest) =>
    [...manifest.slots]
        .sort((a, b) => a.order - b.order)
        .filter((slot) => slot.status !== "VERIFIED")
        .map((slot) => `${slot.label} (${slot.status === "MISSING" ? "missing" : "not verified"})`);

const apiMessage = (caught: unknown, fallback: string) => (caught instanceof ApiError ? caught.message : fallback);

// Download of the unsigned Visa Submission file (roles.ts VISA_SUBMISSION_ROLES; the server checks
// every request): the manifest, a confirmation when a document will be left out, the merge in this
// browser, the audit entry, then the local download. Afterwards (saveCopy: the user holds the visaSubmission
// permission) a copy goes to VISA SUBMISSION/{date}/{JobCode}/Plan B/ straight from the browser to storage;
// that copy is best effort: a skip (no active Job, over 50 MB) or a failure never undoes the download.
// `button` sits beside the document's Upload; `panel` (progress, errors, the dialog) below the row.
export function useVisaSubmissionDownload(passportId: string, { saveCopy = true }: { saveCopy?: boolean } = {}): { button: ReactNode; panel: ReactNode } {
    const { token } = useAuth();
    const [phase, setPhase] = useState<"idle" | "checking" | "merging" | "recording" | "storing">("idle");
    const [progress, setProgress] = useState<MergeProgress | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [done, setDone] = useState<string | null>(null);
    // The storage copy after the download: saved (where), skipped (a plain notice), or failed (a warning).
    const [copy, setCopy] = useState<{ kind: "saved" | "skipped" | "failed"; text: string } | null>(null);
    const [confirming, setConfirming] = useState<VisaSubmissionManifest | null>(null);
    const busy = phase !== "idle";
    const merging = phase === "merging" || phase === "recording";

    // Warn before the tab is closed or reloaded, but only while the file is being prepared: leaving then
    // loses the merge. Not while the manifest loads or the dialog is open (nothing is lost yet). The
    // cleanup removes it on every exit: saved, failed, or the component unmounting.
    useEffect(() => {
        if (!merging) return;
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [merging]);

    const build = async (manifest: VisaSubmissionManifest) => {
        if (!token) return;
        setConfirming(null);
        setPhase("merging");
        try {
            const { bytes, includedSlots } = await mergeVisaSubmission(
                manifest.slots,
                (slot) => getVisaSubmissionFile(token, passportId, slot.document!.documentId),
                setProgress,
            );
            setPhase("recording");
            try {
                await recordVisaSubmissionDownload(token, passportId, includedSlots);
            } catch (caught) {
                if (caught instanceof ApiError && caught.code === "SLOT_NOT_VERIFIED") {
                    const fresh = await getVisaSubmissionManifest(token, passportId).catch(() => null);
                    const gaps = fresh ? gapsOf(fresh) : [];
                    setError(`The documents changed while the file was being prepared${gaps.length ? ` (now: ${gaps.join(", ")})` : ""}. Nothing was downloaded. Click Download to try again.`);
                } else {
                    // The download is audited: without the entry, the file is not saved.
                    setError(`The download could not be recorded, so the file was not saved. ${apiMessage(caught, "Please try again.")}`);
                }
                return;
            }
            const fileName = visaSubmissionFileName(passportId);
            saveVisaSubmissionPdf(bytes, fileName);
            setDone(`Downloaded ${fileName}`);
            if (saveCopy) {
                setPhase("storing");
                try {
                    const result = await saveUnsignedVisaSubmission(token, passportId, bytes);
                    setCopy(result.status === "SAVED"
                        ? { kind: "saved", text: `Saved to VISA SUBMISSION/${result.saved.date}/${result.saved.job.jobCode}/Plan B/` }
                        : { kind: "skipped", text: `The file was downloaded, but no copy was saved to VISA SUBMISSION. ${result.message}` });
                } catch (caught) {
                    // Never blocking: the local download already happened (a 403 included).
                    const reason = caught instanceof ApiError && caught.status >= 400 && caught.status < 500 ? caught.message : "Please try again later.";
                    setCopy({ kind: "failed", text: `The file was downloaded, but the copy could not be saved to VISA SUBMISSION. ${reason}` });
                }
            }
        } catch (caught) {
            setError(caught instanceof VisaMergeError ? `${caught.message} Nothing was downloaded.` : "The visa submission file could not be prepared. Nothing was downloaded.");
        } finally {
            setPhase("idle");
            setProgress(null);
        }
    };

    const start = async () => {
        if (!token || busy) return;
        setError(null);
        setDone(null);
        setCopy(null);
        setPhase("checking");
        let manifest: VisaSubmissionManifest;
        try {
            manifest = await getVisaSubmissionManifest(token, passportId);
        } catch (caught) {
            setError(apiMessage(caught, "The visa submission documents could not be loaded."));
            setPhase("idle");
            return;
        }
        if (verifiedSlots(manifest.slots).length === 0) {
            setError(NO_VERIFIED_DOCUMENT);
            setPhase("idle");
            return;
        }
        if (gapsOf(manifest).length > 0) {
            setConfirming(manifest);
            setPhase("idle");
            return;
        }
        await build(manifest);
    };

    const button = (
        <button type="button" disabled={busy} onClick={start} className={`${secondaryButton} inline-flex items-center gap-1.5`}>
            <Icon name="picture_as_pdf" className="size-4" />{busy ? "Preparing…" : "Download"}
        </button>
    );

    const panel = (
        <>
            {merging ? (
                <div role="status" className="mt-2 rounded-lg border border-review-border bg-review-bg px-3 py-2 text-label-sm text-review">
                    <p>{progress ? `Preparing document ${progress.current}/${progress.total}…` : "Preparing…"}</p>
                    <p className="font-medium">Do not close this tab until the download starts.</p>
                </div>
            ) : done ? (
                <p role="status" className="mt-2 inline-flex items-center gap-1 text-label-sm text-verified"><Icon name="check" className="size-3.5" />{done}</p>
            ) : null}
            {phase === "storing" && <p role="status" className="mt-2 text-label-sm text-ink-muted">Saving a copy to VISA SUBMISSION…</p>}
            {copy?.kind === "saved" && <p role="status" className="mt-2 inline-flex items-center gap-1 text-label-sm text-verified"><Icon name="check" className="size-3.5" />{copy.text}</p>}
            {copy?.kind === "skipped" && <p role="status" className="mt-2 text-label-sm text-ink-muted">{copy.text}</p>}
            {copy?.kind === "failed" && <p role="status" className="mt-2 rounded-lg border border-review-border bg-review-bg px-3 py-2 text-label-sm text-review">{copy.text}</p>}
            {error && <p role="alert" className="mt-2 text-label-sm text-critical">{error}</p>}
            {confirming && (
                <ConfirmDialog
                    title="Download with documents left out?"
                    variant="warning"
                    confirmLabel="Download anyway"
                    onConfirm={() => { void build(confirming); }}
                    onCancel={() => setConfirming(null)}
                >
                    <p>These documents are missing or not verified, and will be left out of the file:</p>
                    <ul className="mt-2 list-disc pl-5" aria-label="Documents left out">
                        {gapsOf(confirming).map((gap) => <li key={gap}>{gap}</li>)}
                    </ul>
                </ConfirmDialog>
            )}
        </>
    );

    return { button, panel };
}
