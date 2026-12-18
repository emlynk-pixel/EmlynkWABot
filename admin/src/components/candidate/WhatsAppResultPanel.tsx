import { useEffect, useId, useRef, useState } from "react";
import { DialogError, buttonBase, primaryButton, secondaryButton } from "../Dialog";
import { Icon } from "../Icon";
import { Field, textAreaControl } from "./CandidateFields";

export type WhatsAppResult = { result: "ANSWERED" | "NO_ANSWER"; note?: string; needsAttention?: true };

// The result of one WhatsApp call, in place of the add-call form.
// phase: the call log is being saved, could not be saved, or is saved and
// waiting for its result. fresh: WhatsApp was just opened (not "Record result"
// on an earlier call). canFlag: offer Need Attention (the same toggle as a
// manual call: it applies to the result being saved).
export function WhatsAppResultPanel({ phase, fresh, canFlag, busy, error, onRetry, onSave, onSkip }: {
    phase: "saving" | "failed" | "ready"; fresh: boolean; canFlag: boolean; busy: boolean; error: string | null;
    onRetry: () => void; onSave: (result: WhatsAppResult) => void; onSkip: () => void;
}) {
    const [answered, setAnswered] = useState(false);
    const [note, setNote] = useState("");
    const [needsAttention, setNeedsAttention] = useState(false);
    const sectionRef = useRef<HTMLElement>(null);
    const titleId = useId();
    const noteId = useId();

    // The button that opened this is hidden now: keep the focus in the drawer.
    useEffect(() => sectionRef.current?.focus(), []);

    const save = (result: WhatsAppResult["result"]) => onSave({
        result,
        ...(result === "ANSWERED" && note.trim() ? { note: note.trim() } : {}),
        ...(needsAttention ? { needsAttention: true as const } : {}),
    });
    const iconButton = `${secondaryButton} inline-flex items-center gap-1.5`;

    return (
        <section ref={sectionRef} tabIndex={-1} aria-labelledby={titleId} className="shrink-0 space-y-2 border-t border-border bg-surface px-4 pt-2.5 pb-3 outline-none sm:px-5">
            <h3 id={titleId} className="text-body-lg font-semibold text-ink">WhatsApp call result</h3>
            <p role="status" className="text-body-sm text-ink-muted">
                {phase === "saving" && "WhatsApp call started. Saving…"}
                {phase === "failed" && "WhatsApp opened, but the call log was not saved."}
                {phase === "ready" && (fresh ? "WhatsApp call started. What was the result?" : "What was the result of this call?")}
            </p>
            {phase === "ready" && answered && (
                <Field label="Note (optional)" htmlFor={noteId}>
                    <textarea id={noteId} rows={2} maxLength={500} autoFocus value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} placeholder="Short note…" className={`${textAreaControl.replace("py-2", "py-1.5")} block min-h-14 resize-y`} />
                </Field>
            )}
            <DialogError message={error} />
            <div className="flex flex-wrap justify-end gap-2 pt-0.5">
                {phase !== "saving" && <button type="button" onClick={onSkip} disabled={busy} className={secondaryButton}>Skip</button>}
                {phase === "failed" && <button type="button" onClick={onRetry} className={primaryButton}>Retry</button>}
                {phase === "ready" && (
                    <>
                        <button type="button" onClick={() => save("NO_ANSWER")} disabled={busy} className={iconButton}>
                            <Icon name="phone_missed" className="size-4" />
                            No Answer
                        </button>
                        {canFlag && (
                            <button
                                type="button"
                                aria-pressed={needsAttention}
                                onClick={() => setNeedsAttention((on) => !on)}
                                disabled={busy}
                                title={needsAttention ? "This call will be marked as needs attention" : "Mark this call as needs attention"}
                                className={`${buttonBase} inline-flex items-center gap-1.5 border ${needsAttention ? "border-review-border bg-review-bg text-review" : "border-border-strong bg-surface text-ink-soft hover:border-border-focus hover:bg-canvas"}`}
                            >
                                <Icon name={needsAttention ? "flag_fill" : "flag"} className="size-4" />
                                Need Attention
                            </button>
                        )}
                        {answered
                            ? <button type="button" onClick={() => save("ANSWERED")} disabled={busy} className={primaryButton}>{busy ? "Saving…" : "Save"}</button>
                            : <button type="button" onClick={() => setAnswered(true)} disabled={busy} className={primaryButton}>Answered</button>}
                    </>
                )}
            </div>
        </section>
    );
}
