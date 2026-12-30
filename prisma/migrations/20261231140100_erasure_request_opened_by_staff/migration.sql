BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ErasureRequest"
  ADD COLUMN "openedById" UUID,
  ADD COLUMN "openedByCleanUp" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "processAfter" TIMESTAMPTZ(3),
  ADD COLUMN "retryAfter" TIMESTAMPTZ(3);
ALTER TABLE "ErasureRequest"
  ADD CONSTRAINT "ErasureRequest_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
COMMIT;
