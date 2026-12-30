-- A refund of a booking credits the charge past the limit that an issued invoice bills on its own line, so one overage
-- event can carry a note for each refund, beside one note no refund triggered. Additive: the column is empty on every
-- row. The next folder validates the two constraints added NOT VALID here; the three after it build the two new
-- uniques, then drop the old one, so an event never lacks a unique for the note no refund triggered.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "CreditNote" ADD COLUMN "overageRefundId" UUID;
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_overageRefundId_fkey" FOREIGN KEY ("overageRefundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CreditNote" ADD CONSTRAINT "credit_note_overage_refund_names_overage"
  CHECK ("overageRefundId" IS NULL OR "overageEventId" IS NOT NULL) NOT VALID;

COMMIT;
