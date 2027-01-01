-- A deletion opened without the account's mailbox or any fact needs a second staff member to agree.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ErasureRequest"
  ADD COLUMN "needsSecondCheck" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "secondCheckedById" UUID,
  ADD COLUMN "secondCheckedAt" TIMESTAMPTZ(3);
ALTER TABLE "ErasureRequest"
  ADD CONSTRAINT "ErasureRequest_secondCheckedById_fkey" FOREIGN KEY ("secondCheckedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
COMMIT;
