-- Validates what the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "WalletTopUp" VALIDATE CONSTRAINT "wallet_topup_returned_within_amount";
ALTER TABLE "OrganizationInvoiceReceipt" VALIDATE CONSTRAINT "organization_invoice_receipt_returned_within_amount";
ALTER TABLE "ParkedCapture" VALIDATE CONSTRAINT "parked_capture_amounts";
ALTER TABLE "ParkedCapture" VALIDATE CONSTRAINT "parked_capture_closed_iff_refunded";
ALTER TABLE "Dispute" VALIDATE CONSTRAINT "Dispute_walletTopUpId_fkey";
ALTER TABLE "Dispute" VALIDATE CONSTRAINT "Dispute_invoiceReceiptId_fkey";
ALTER TABLE "Dispute" VALIDATE CONSTRAINT "Dispute_parkedCaptureId_fkey";
ALTER TABLE "Dispute" VALIDATE CONSTRAINT "Dispute_organizationId_fkey";
ALTER TABLE "Dispute" VALIDATE CONSTRAINT "dispute_one_receipt";
ALTER TABLE "Dispute" VALIDATE CONSTRAINT "dispute_wallet_amounts";
COMMIT;
