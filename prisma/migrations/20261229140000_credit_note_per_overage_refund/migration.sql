-- A refund of a booking credits an unpaid overage base its invoice already bills, so one overage event can carry a
-- note for each refund, beside the one note for a member who pays late. Additive: the column is empty on every row,
-- and the old unique is replaced by the same one over the notes no refund triggered. The next folder validates
-- the two constraints added NOT VALID here.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "CreditNote" ADD COLUMN "overageRefundId" UUID;
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_overageRefundId_fkey" FOREIGN KEY ("overageRefundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "CreditNote" ADD CONSTRAINT "credit_note_overage_refund_names_overage"
  CHECK ("overageRefundId" IS NULL OR "overageEventId" IS NOT NULL) NOT VALID;

DROP INDEX "CreditNote_overageEventId_key";
CREATE UNIQUE INDEX "CreditNote_overageEventId_key" ON "CreditNote"("overageEventId") WHERE "overageRefundId" IS NULL;
CREATE UNIQUE INDEX "CreditNote_overageEventId_overageRefundId_key" ON "CreditNote"("overageEventId", "overageRefundId");

COMMIT;
