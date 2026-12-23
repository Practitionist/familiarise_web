-- The booking an extra session belongs to. Additive: every existing row keeps a null link, so nothing is rewritten.
-- An extra has a parent and none of the four kind ids; no other booking has a parent. The constraints are added
-- NOT VALID so no table is scanned under the exclusive lock; the next folder validates them.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Appointment" ADD COLUMN "extraOfAppointmentId" UUID;
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_extraOfAppointmentId_fkey"
  FOREIGN KEY ("extraOfAppointmentId") REFERENCES "Appointment"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Appointment" DROP CONSTRAINT "appointment_parent_matches_type";
ALTER TABLE "Appointment" ADD CONSTRAINT "appointment_parent_matches_type"
  CHECK (("extraOfAppointmentId" IS NOT NULL) = ("appointmentType" = 'EXTRA_SESSION')
    AND "extraOfAppointmentId" IS DISTINCT FROM "id"
    AND CASE "appointmentType"
      WHEN 'CONSULTATION' THEN "consultationId" IS NOT NULL AND num_nonnulls("mentorshipId","webinarId","classId") = 0
      WHEN 'MENTORSHIP' THEN "mentorshipId" IS NOT NULL AND num_nonnulls("consultationId","webinarId","classId") = 0
      WHEN 'WEBINAR' THEN "webinarId" IS NOT NULL AND num_nonnulls("consultationId","mentorshipId","classId") = 0
      WHEN 'CLASS' THEN "classId" IS NOT NULL AND num_nonnulls("consultationId","mentorshipId","webinarId") = 0
      WHEN 'TRIAL' THEN num_nonnulls("consultationId","mentorshipId","webinarId","classId") = 0
      WHEN 'EXTRA_SESSION' THEN num_nonnulls("consultationId","mentorshipId","webinarId","classId") = 0
      ELSE FALSE END) NOT VALID;
COMMIT;
