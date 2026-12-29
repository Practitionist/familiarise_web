-- The person took their own erasure request back while nobody had started on it. Additive; nothing here
-- uses the value.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "ErasureStatus" ADD VALUE 'WITHDRAWN';
COMMIT;
