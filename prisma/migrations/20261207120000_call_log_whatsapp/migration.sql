-- Contact with WhatsApp: a call log can be a WhatsApp call, saved when the
-- staff member opens the chat, before any result is known.
--   channel       PHONE | WHATSAPP
--   call_outcome  also NOT_RECORDED, for WhatsApp rows only
-- No row is changed: every existing call log takes the default, PHONE, which
-- is what it was. The two existing CHECKs are replaced because they forbid the
-- new values; for PHONE rows they allow exactly what they did before. A
-- WhatsApp row holds a note only when it was answered.
-- One statement, so it applies completely or not at all.

ALTER TABLE "candidate_call_logs"
    ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'PHONE',
    ADD CONSTRAINT "candidate_call_logs_channel_check"
        CHECK ("channel" IN ('PHONE', 'WHATSAPP')),
    DROP CONSTRAINT "candidate_call_logs_call_outcome_check",
    ADD CONSTRAINT "candidate_call_logs_call_outcome_check"
        CHECK ("call_outcome" IN ('ANSWERED', 'NO_ANSWER')
            OR ("channel" = 'WHATSAPP' AND "call_outcome" = 'NOT_RECORDED')),
    DROP CONSTRAINT "candidate_call_logs_note_required_check",
    ADD CONSTRAINT "candidate_call_logs_note_required_check"
        CHECK ("channel" = 'WHATSAPP' OR "call_outcome" = 'NO_ANSWER' OR btrim("note") <> ''),
    ADD CONSTRAINT "candidate_call_logs_whatsapp_note_check"
        CHECK ("channel" = 'PHONE' OR "call_outcome" = 'ANSWERED' OR "note" = '');
