CREATE UNIQUE INDEX CONCURRENTLY "credit_note_overage_no_refund_key" ON "CreditNote"("overageEventId") WHERE "overageRefundId" IS NULL;
