BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Mentorship" VALIDATE CONSTRAINT "mentorship_sessions_dropped_by_expert_range";
COMMIT;
