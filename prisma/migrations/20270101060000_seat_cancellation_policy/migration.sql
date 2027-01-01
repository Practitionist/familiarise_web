-- A class seat keeps the refund ladder it was sold under. Seats sold before this column
-- were sold under the platform ladder, so they point at the platform row where it exists.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "AppointmentParticipant" ADD COLUMN "cancellationPolicyId" UUID;
ALTER TABLE "AppointmentParticipant"
  ADD CONSTRAINT "AppointmentParticipant_cancellationPolicyId_fkey" FOREIGN KEY ("cancellationPolicyId") REFERENCES "CancellationPolicy"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
UPDATE "AppointmentParticipant" AS seat
SET "cancellationPolicyId" = policy."id"
FROM "Appointment" AS appointment, "CancellationPolicy" AS policy
WHERE appointment."id" = seat."appointmentId"
  AND appointment."classId" IS NOT NULL
  AND seat."role" = 'LEARNER'
  AND seat."cancellationPolicyId" IS NULL
  AND policy."id" = '00000000-0000-4000-8000-00000c471499';
COMMIT;
