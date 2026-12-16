-- An erasure request holds the address its completion notice goes to until that notice is staged;
-- the delivery webhook finds a message's outbox row by its provider id; and erasure may clear the
-- text of a review's past version, the one change a revision row accepts. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "ErasureRequest" ADD COLUMN "noticeEmail" TEXT;

CREATE INDEX "EmailOutbox_resendId_idx" ON "EmailOutbox"("resendId");

CREATE OR REPLACE FUNCTION assert_review_revision_immutable() RETURNS trigger AS $$
BEGIN
  -- Erasure clears the text and leaves every other column as it was.
  IF TG_OP = 'UPDATE'
    AND NEW."reviewDescription" IS NULL
    AND (NEW."id", NEW."reviewId", NEW."revisionNo", NEW."rating", NEW."supersededAt", NEW."afterPublicReply")
      IS NOT DISTINCT FROM
      (OLD."id", OLD."reviewId", OLD."revisionNo", OLD."rating", OLD."supersededAt", OLD."afterPublicReply")
  THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'ConsultantReviewRevision % is immutable', OLD."id";
  END IF;
  IF EXISTS (SELECT 1 FROM "ExpertReview" WHERE "id" = OLD."reviewId") THEN
    RAISE EXCEPTION
      'ConsultantReviewRevision % cannot be deleted while review % exists',
      OLD."id", OLD."reviewId";
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

COMMIT;
