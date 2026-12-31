-- Which paid invoice's credit paid which later invoice of the same organisation. A new, empty table: production has
-- no invoices, so there is nothing to backfill. `releasedAt` is set once, when the invoice it paid is voided.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TABLE "InvoiceCreditUse" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "sourceInvoiceId" UUID NOT NULL,
    "targetInvoiceId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "releasedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceCreditUse_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoice_credit_use_amount_positive" CHECK ("amountPaise" > 0),
    CONSTRAINT "invoice_credit_use_two_invoices" CHECK ("sourceInvoiceId" <> "targetInvoiceId"),
    CONSTRAINT "InvoiceCreditUse_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "InvoiceCreditUse_sourceInvoiceId_fkey" FOREIGN KEY ("sourceInvoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "InvoiceCreditUse_targetInvoiceId_fkey" FOREIGN KEY ("targetInvoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "InvoiceCreditUse_organizationId_idx" ON "InvoiceCreditUse"("organizationId");
CREATE INDEX "InvoiceCreditUse_sourceInvoiceId_idx" ON "InvoiceCreditUse"("sourceInvoiceId");
CREATE INDEX "InvoiceCreditUse_targetInvoiceId_idx" ON "InvoiceCreditUse"("targetInvoiceId");
ALTER TABLE "InvoiceCreditUse" ENABLE ROW LEVEL SECURITY;

COMMIT;
