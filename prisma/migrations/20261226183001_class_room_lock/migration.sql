-- Whether a class room is locked, which learners may be heard in it, and the order the Stream revocation outbox
-- keeps until Stream confirms a learner's voice. Additive: no table is rewritten, no row is backfilled, and
-- nothing here uses the new enum value.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "StreamRevocationKind" ADD VALUE 'CLASS_VOICE_CHECK';
ALTER TABLE "Meeting" ADD COLUMN "isRoomLocked" BOOLEAN,
  ADD COLUMN "speakingUserIds" UUID[] DEFAULT ARRAY[]::UUID[];
COMMIT;
