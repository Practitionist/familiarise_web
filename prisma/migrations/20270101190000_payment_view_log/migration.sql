-- Who of our staff opened a customer's payment history, and when. A new, empty table, kept for one year.
-- No foreign keys: a row outlives the account and the case it names, and a deletion never waits on it.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TABLE "PaymentViewLog" (
    "id" UUID NOT NULL,
    "viewId" UUID NOT NULL,
    "actorUserId" UUID NOT NULL,
    "customerUserId" UUID NOT NULL,
    "caseId" UUID,
    "screen" TEXT NOT NULL,
    "viewedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentViewLog_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentViewLog_actorUserId_customerUserId_viewId_key" ON "PaymentViewLog"("actorUserId", "customerUserId", "viewId");
CREATE INDEX "PaymentViewLog_customerUserId_viewedAt_idx" ON "PaymentViewLog"("customerUserId", "viewedAt");
CREATE INDEX "PaymentViewLog_actorUserId_viewedAt_idx" ON "PaymentViewLog"("actorUserId", "viewedAt");
CREATE INDEX "PaymentViewLog_viewedAt_idx" ON "PaymentViewLog"("viewedAt");
ALTER TABLE "PaymentViewLog" ENABLE ROW LEVEL SECURITY;

COMMIT;
