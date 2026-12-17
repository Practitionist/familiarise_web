BEGIN;
SET LOCAL lock_timeout = '3s';
-- Fees stay within 0 to 100% with the own-link fee at most the marketplace fee, and an approver is set exactly when an approval time is.
-- Added NOT VALID here and validated in the next folder.
ALTER TABLE "PlatformFeeSchedule" DROP CONSTRAINT "platform_fee_schedule_valid";
ALTER TABLE "PlatformFeeSchedule" ADD CONSTRAINT "platform_fee_schedule_valid"
  CHECK (
    "marketplaceBps" BETWEEN 0 AND 10000
    AND "ownLinkBps" BETWEEN 0 AND "marketplaceBps"
    AND (("checkerUserId" IS NULL) = ("approvedAt" IS NULL))
  ) NOT VALID;
COMMIT;
