-- Credit no next invoice will use is sent back by bank transfer, so a use names either the later invoice it paid or
-- that transfer, never both and never neither. A transfer keeps the bank's reference and the day staff sent it, and is
-- never released. One reference is recorded once by its journal's own unique key. Additive: every row there is names an
-- invoice. The next folder validates the check added NOT VALID here.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "InvoiceCreditUse" ALTER COLUMN "targetInvoiceId" DROP NOT NULL;
ALTER TABLE "InvoiceCreditUse" ADD COLUMN "transferReference" VARCHAR(35);
ALTER TABLE "InvoiceCreditUse" ADD COLUMN "transferredOn" DATE;
ALTER TABLE "InvoiceCreditUse" ADD CONSTRAINT "invoice_credit_use_invoice_or_transfer" CHECK (
  ("targetInvoiceId" IS NOT NULL AND "transferReference" IS NULL AND "transferredOn" IS NULL)
  OR ("targetInvoiceId" IS NULL AND "transferReference" IS NOT NULL AND "transferredOn" IS NOT NULL AND "releasedAt" IS NULL)
) NOT VALID;

COMMIT;
