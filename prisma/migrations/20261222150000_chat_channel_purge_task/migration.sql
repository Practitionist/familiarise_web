-- A chat channel is recorded deleted only once Stream's delete task completes: when the hard delete
-- was started, and the task it waits on. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ChatChannel" ADD COLUMN "purgeStartedAt" TIMESTAMPTZ(3),
ADD COLUMN "purgeTaskId" TEXT;
COMMIT;
