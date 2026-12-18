import type { CallOutcome } from "../../api/candidates";
import { WhatsAppIcon } from "../Icon";

// A WhatsApp call, in words (Candidate History and Need Attention): the
// message follows from the outcome, and only an answered call has a note.
// started: its result is being asked for right now.
export function WhatsAppCallSummary({ outcome, note, started = false, className = "text-ink-soft" }: {
    outcome?: CallOutcome; note: string; started?: boolean; className?: string;
}) {
    const message = outcome === "NO_ANSWER" ? "WhatsApp call - no answer"
        : outcome === "NOT_RECORDED" ? (started ? "WhatsApp call started" : "WhatsApp opened - call result not recorded")
            : "WhatsApp call answered";
    return (
        <div className={`mt-1 text-body-sm ${className}`}>
            <p className="flex items-center gap-1.5 font-medium">
                <WhatsAppIcon className="size-3.5" />
                {message}
            </p>
            {note && <p className="mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{note}</p>}
        </div>
    );
}
