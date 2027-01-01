-- Validates what the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ErasureRequest" VALIDATE CONSTRAINT "ErasureRequest_secondCheckedById_fkey";
COMMIT;
