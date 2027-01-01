BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "User"
  ADD COLUMN "signInsValidFrom" TIMESTAMPTZ(3),
  ADD COLUMN "signInsEndedByTx" TEXT;
COMMIT;
