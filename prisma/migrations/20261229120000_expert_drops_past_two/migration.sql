BEGIN;
SET LOCAL lock_timeout = '3s';
-- An expert may drop any number of a plan's sessions back to it; the application records a strike from the third.
ALTER TABLE "Mentorship"
  DROP CONSTRAINT "mentorship_sessions_dropped_by_expert_range";
ALTER TABLE "Mentorship"
  ADD CONSTRAINT "mentorship_sessions_dropped_by_expert_range" CHECK ("sessionsDroppedByExpert" >= 0) NOT VALID;
COMMIT;
