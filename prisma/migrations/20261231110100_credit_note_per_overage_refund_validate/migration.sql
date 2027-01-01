-- Validates what the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "CreditNote" VALIDATE CONSTRAINT "CreditNote_overageRefundId_fkey";
ALTER TABLE "CreditNote" VALIDATE CONSTRAINT "credit_note_overage_refund_names_overage";
COMMIT;
