-- Validates what the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Class" VALIDATE CONSTRAINT "class_promised_times_in_one_week";
COMMIT;
