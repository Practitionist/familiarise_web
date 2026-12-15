-- RazorpayX's own last reported status on each payout row, and when the row moved into it. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "GatewayPayoutStatus" AS ENUM ('PENDING', 'QUEUED', 'SCHEDULED', 'PROCESSING', 'PROCESSED', 'REVERSED', 'REJECTED', 'CANCELLED', 'FAILED');

ALTER TABLE "ExpertPayout" ADD COLUMN "gatewayStatus" "GatewayPayoutStatus",
ADD COLUMN "gatewayStatusAt" TIMESTAMPTZ(3);

ALTER TABLE "OrganizationPayout" ADD COLUMN "gatewayStatus" "GatewayPayoutStatus",
ADD COLUMN "gatewayStatusAt" TIMESTAMPTZ(3);

COMMIT;
