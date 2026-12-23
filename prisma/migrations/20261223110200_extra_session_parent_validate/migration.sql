-- Validates what the folder before added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Appointment" VALIDATE CONSTRAINT "Appointment_extraOfAppointmentId_fkey";
ALTER TABLE "Appointment" VALIDATE CONSTRAINT "appointment_parent_matches_type";
COMMIT;
