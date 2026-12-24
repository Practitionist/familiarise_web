-- When a 1:1 learner first said no to a session whose recording had started. Additive; nothing is backfilled.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Meeting" ADD COLUMN "recordingDiscardDecidedAt" TIMESTAMPTZ(3);
COMMIT;
