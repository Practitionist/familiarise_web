BEGIN;
SET LOCAL lock_timeout = '3s';
-- An expert may drop at most two sessions of one plan back to it, the learner's return cap.
ALTER TABLE "Mentorship" ADD COLUMN "sessionsDroppedByExpert" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Mentorship" ADD CONSTRAINT "mentorship_sessions_dropped_by_expert_range" CHECK ("sessionsDroppedByExpert" BETWEEN 0 AND 2) NOT VALID;
COMMIT;
