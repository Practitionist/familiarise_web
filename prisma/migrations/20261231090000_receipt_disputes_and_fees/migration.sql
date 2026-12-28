-- A bank dispute can name an organisation's top-up, its invoice payment or a parked capture, not only a booking's
-- payment; its fees are booked once per phase; money the bank took twice has an account of its own. Additive:
-- every new constraint is NOT VALID and the next folder validates it, and the two folders after build the indexes.
-- The new enum values are first used by the code, never here.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TYPE "LedgerAccountKind" ADD VALUE 'GATEWAY_RECEIVABLE';
ALTER TYPE "LedgerAccountKind" ADD VALUE 'DISPUTE_COST';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'DISPUTE_FEE';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'GATEWAY_RECEIVABLE';
CREATE TYPE "DisputeFeePhase" AS ENUM ('PRE_ARBITRATION', 'ARBITRATION');

ALTER TABLE "WalletTopUp" ADD COLUMN "returnedPaise" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "WalletTopUp" ADD CONSTRAINT "wallet_topup_returned_within_amount"
  CHECK ("returnedPaise" >= 0 AND "returnedPaise" <= "amountPaise") NOT VALID;

ALTER TABLE "OrganizationInvoiceReceipt" ADD COLUMN "returnedPaise" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "organization_invoice_receipt_returned_within_amount"
  CHECK ("returnedPaise" >= 0 AND "returnedPaise" <= "amountPaise") NOT VALID;

ALTER TABLE "ParkedCapture" ADD COLUMN "takenBackMinor" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "ParkedCapture" DROP CONSTRAINT "parked_capture_amounts";
ALTER TABLE "ParkedCapture" ADD CONSTRAINT "parked_capture_amounts"
  CHECK ("amountMinor" > 0 AND "refundedMinor" >= 0 AND "takenBackMinor" >= 0
    AND "refundedMinor" + "takenBackMinor" <= "amountMinor") NOT VALID;
ALTER TABLE "ParkedCapture" DROP CONSTRAINT "parked_capture_closed_iff_refunded";
ALTER TABLE "ParkedCapture" ADD CONSTRAINT "parked_capture_closed_iff_refunded"
  CHECK (("status" = 'REFUNDED') = ("refundedMinor" + "takenBackMinor" = "amountMinor")
    AND ("status" = 'REFUNDED') = ("closedAt" IS NOT NULL)) NOT VALID;

ALTER TABLE "Dispute" ALTER COLUMN "paymentId" DROP NOT NULL,
ADD COLUMN "walletTopUpId" UUID,
ADD COLUMN "invoiceReceiptId" UUID,
ADD COLUMN "parkedCaptureId" UUID,
ADD COLUMN "organizationId" UUID,
ADD COLUMN "walletHeldPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "walletOwedPaise" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_walletTopUpId_fkey" FOREIGN KEY ("walletTopUpId") REFERENCES "WalletTopUp"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_invoiceReceiptId_fkey" FOREIGN KEY ("invoiceReceiptId") REFERENCES "OrganizationInvoiceReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_parkedCaptureId_fkey" FOREIGN KEY ("parkedCaptureId") REFERENCES "ParkedCapture"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
-- A dispute names the one receipt the bank questions; only a top-up's dispute touches a wallet, and a hold ends
-- where the debt can start, so the two are never both set.
ALTER TABLE "Dispute" ADD CONSTRAINT "dispute_one_receipt"
  CHECK (num_nonnulls("paymentId", "walletTopUpId", "invoiceReceiptId", "parkedCaptureId") = 1) NOT VALID;
ALTER TABLE "Dispute" ADD CONSTRAINT "dispute_wallet_amounts"
  CHECK ("walletHeldPaise" >= 0 AND "walletOwedPaise" >= 0
    AND ("walletHeldPaise" = 0 OR "walletOwedPaise" = 0)
    AND ("walletTopUpId" IS NOT NULL OR ("walletHeldPaise" = 0 AND "walletOwedPaise" = 0))) NOT VALID;

CREATE TABLE "DisputeFee" (
    "id" UUID NOT NULL,
    "disputeRowId" UUID NOT NULL,
    "phase" "DisputeFeePhase" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "expertProfileId" UUID,
    "movedAt" TIMESTAMPTZ(3),
    "reversedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DisputeFee_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "dispute_fee_amount_positive" CHECK ("amountPaise" > 0),
    CONSTRAINT "DisputeFee_disputeRowId_fkey" FOREIGN KEY ("disputeRowId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "DisputeFee_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "DisputeFee_disputeRowId_phase_key" ON "DisputeFee"("disputeRowId", "phase");
CREATE INDEX "DisputeFee_expertProfileId_idx" ON "DisputeFee"("expertProfileId");
ALTER TABLE "DisputeFee" ENABLE ROW LEVEL SECURITY;

COMMIT;
