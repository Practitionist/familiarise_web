-- Erasure clears the text of a seller's reply that staff removed: such a reply keeps its removal
-- and when it was written, without its words. Only that pair is newly allowed; the rest of the
-- check is unchanged. Added NOT VALID; the next folder validates it.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "DigitalProductReview" DROP CONSTRAINT IF EXISTS "digital_product_review_state";
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "digital_product_review_state"
  CHECK (("removedAt" IS NULL) = ("removalReason" IS NULL)
      AND (("replyBody" IS NULL) = ("repliedAt" IS NULL)
        OR ("replyBody" IS NULL AND "replyRemovedAt" IS NOT NULL))
      AND ("replyRemovedAt" IS NULL OR "repliedAt" IS NOT NULL)
      AND ("reportReason" IS NULL) = ("reportedAt" IS NULL)
      AND ("reportResolvedAt" IS NULL OR "reportedAt" IS NOT NULL)) NOT VALID;

COMMIT;
