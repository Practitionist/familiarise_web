-- Each outbox row keeps the headers and tags it sent to Resend, so a retry sends the same request.
-- Two nullable columns without a default: a catalogue change, no table rewrite. Additive.
-- The body scrub's index covers rows that still hold stored headers. "status" is a key, not part of the
-- condition: Prisma casts it from text, which the planner cannot match to a condition on the enum.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "EmailOutbox" ADD COLUMN "headers" JSONB,
ADD COLUMN "tags" JSONB;

DROP INDEX "FailedEmail_sent_unscrubbed_updatedAt_idx";
CREATE INDEX "FailedEmail_sent_unscrubbed_updatedAt_idx"
  ON "EmailOutbox" ("status", "updatedAt")
  WHERE "htmlBody" <> '' OR "textBody" IS NOT NULL OR "headers" IS NOT NULL;

COMMIT;
