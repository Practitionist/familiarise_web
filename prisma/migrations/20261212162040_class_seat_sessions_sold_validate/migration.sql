BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "AppointmentParticipant" VALIDATE CONSTRAINT "participant_sessions_sold_match_count";
COMMIT;
