BEGIN;
SET LOCAL lock_timeout = '3s';
-- A fee schedule's author may approve it at once: the 24-hour self-approval floor is gone, every other condition stays.
-- Added NOT VALID here and validated in the next folder.
ALTER TABLE "PlatformFeeSchedule" DROP CONSTRAINT "platform_fee_schedule_valid";
ALTER TABLE "PlatformFeeSchedule" ADD CONSTRAINT "platform_fee_schedule_valid"
  CHECK (
    "marketplaceBps" BETWEEN 0 AND 10000
    AND "ownLinkBps" BETWEEN 0 AND "marketplaceBps"
    AND (("checkerUserId" IS NULL) = ("approvedAt" IS NULL))
  ) NOT VALID;
COMMIT;
