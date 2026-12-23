-- A free session a host adds to a class or a mentorship. Alone in its file: a new enum value cannot be used
-- until the transaction that added it commits, and the next folder's CHECK names it.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "AppointmentsType" ADD VALUE 'EXTRA_SESSION';
COMMIT;
