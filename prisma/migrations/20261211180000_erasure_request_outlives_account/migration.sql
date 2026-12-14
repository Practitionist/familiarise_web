BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "ErasureVendor" ADD VALUE 'ACCOUNT';

ALTER TABLE "ErasureRequest" ALTER COLUMN "userId" DROP NOT NULL;

ALTER TABLE "ErasureRequest" DROP CONSTRAINT "ErasureRequest_userId_fkey";
ALTER TABLE "ErasureRequest" ADD CONSTRAINT "ErasureRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
COMMIT;
