-- Each outbox row keeps the headers and tags it sent to Resend, so a retry sends the same request.
-- Two nullable columns without a default: a catalogue change, no table rewrite. Additive.
-- The body scrub's index covers rows that still hold stored headers. "status" is a key, not part of the
-- condition: Prisma casts it from text, which the planner cannot match to a condition on the enum.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "EmailOutbox" ADD COLUMN "headers" JSONB,
ADD COLUMN "tags" JSONB;

-- The ALTER TABLE above already holds the table's exclusive lock until COMMIT, so neither statement adds one,
-- and the build reads only what retention keeps: sent rows for 30 days, dead letters for 90.
-- squawk-ignore require-concurrent-index-deletion
DROP INDEX "FailedEmail_sent_unscrubbed_updatedAt_idx";
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "FailedEmail_sent_unscrubbed_updatedAt_idx"
  ON "EmailOutbox" ("status", "updatedAt")
  WHERE "htmlBody" <> '' OR "textBody" IS NOT NULL OR "headers" IS NOT NULL;

COMMIT;
