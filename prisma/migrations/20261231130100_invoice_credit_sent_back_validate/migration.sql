-- Validates what the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "InvoiceCreditUse" VALIDATE CONSTRAINT "invoice_credit_use_invoice_or_transfer";
COMMIT;
