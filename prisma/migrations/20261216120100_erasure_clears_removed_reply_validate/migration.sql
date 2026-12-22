BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "DigitalProductReview" VALIDATE CONSTRAINT "digital_product_review_state";
COMMIT;
