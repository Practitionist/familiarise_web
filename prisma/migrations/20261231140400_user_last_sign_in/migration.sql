BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "User" ADD COLUMN "lastSignInAt" TIMESTAMPTZ(3);
-- Nobody counts as inactive for want of history; only these accounts are judged by it.
UPDATE "User" SET "lastSignInAt" = now() WHERE NOT "onboardingCompleted";
COMMIT;
