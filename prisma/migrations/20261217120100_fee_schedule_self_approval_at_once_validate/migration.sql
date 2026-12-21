BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "PlatformFeeSchedule" VALIDATE CONSTRAINT "platform_fee_schedule_valid";
COMMIT;
