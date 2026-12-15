BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "ErasureRequest" VALIDATE CONSTRAINT "ErasureRequest_userId_fkey";
COMMIT;
