-- Validates what the previous folder added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "AppointmentParticipant" VALIDATE CONSTRAINT "AppointmentParticipant_cancellationPolicyId_fkey";
COMMIT;
