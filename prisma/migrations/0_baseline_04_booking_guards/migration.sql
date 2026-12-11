-- Plans, availability, appointments, occurrences, seats, collaborators and their overlap backstops.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "AppointmentOccurrence" DROP CONSTRAINT IF EXISTS "occurrence_time_order";
ALTER TABLE "AppointmentOccurrence" ADD CONSTRAINT "occurrence_time_order" CHECK ("endsAt" > "startsAt");
DROP INDEX IF EXISTS "appointment_occurrence_live_ordinal_key";
CREATE UNIQUE INDEX IF NOT EXISTS "appointment_occurrence_live_ordinal_key"
  ON "AppointmentOccurrence" ("appointmentId", "ordinal")
  WHERE "completionStatus" NOT IN ('RESCHEDULED', 'CANCELLED', 'VOIDED') AND "deletedAt" IS NULL;
DROP INDEX IF EXISTS "appointment_feedback_level_key";
CREATE UNIQUE INDEX IF NOT EXISTS "appointment_feedback_level_key"
  ON "AppointmentFeedback" ("appointmentId", "appointmentOccurrenceId", "userId") NULLS NOT DISTINCT;
ALTER TABLE "ConsultationPlan" DROP CONSTRAINT IF EXISTS "consultation_plan_price_nonnegative";
ALTER TABLE "ConsultationPlan" ADD CONSTRAINT "consultation_plan_price_nonnegative" CHECK ("pricePaise" >= 0);
ALTER TABLE "MentorshipPlan" DROP CONSTRAINT IF EXISTS "subscription_plan_price_nonnegative";
ALTER TABLE "MentorshipPlan" ADD CONSTRAINT "subscription_plan_price_nonnegative" CHECK ("pricePaise" >= 0);
ALTER TABLE "WebinarPlan" DROP CONSTRAINT IF EXISTS "webinar_plan_price_nonnegative";
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "webinar_plan_price_nonnegative" CHECK ("pricePaise" >= 0);
ALTER TABLE "ClassPlan" DROP CONSTRAINT IF EXISTS "class_plan_price_nonnegative";
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_price_nonnegative" CHECK ("pricePaise" >= 0);
ALTER TABLE "WebinarPlan" DROP CONSTRAINT IF EXISTS "webinar_plan_max_participants_min";
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "webinar_plan_max_participants_min" CHECK ("maxParticipants" >= 1);
ALTER TABLE "ClassPlan" DROP CONSTRAINT IF EXISTS "class_plan_max_participants_min";
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_max_participants_min" CHECK ("maxParticipants" >= 1);
ALTER TABLE "Webinar" DROP CONSTRAINT IF EXISTS "webinar_max_participants_min";
ALTER TABLE "Webinar" ADD CONSTRAINT "webinar_max_participants_min" CHECK ("maxParticipants" IS NULL OR "maxParticipants" >= 1);
ALTER TABLE "Class" DROP CONSTRAINT IF EXISTS "class_max_participants_min";
ALTER TABLE "Class" ADD CONSTRAINT "class_max_participants_min" CHECK ("maxParticipants" IS NULL OR "maxParticipants" >= 1);
ALTER TABLE "AppointmentOccurrence" DROP CONSTRAINT IF EXISTS "occurrence_no_confirmed_overlap";
ALTER TABLE "AppointmentOccurrence" ADD CONSTRAINT "occurrence_no_confirmed_overlap"
  EXCLUDE USING gist (
    "expertProfileId" WITH =,
    tstzrange("startsAt", "endsAt") WITH &&
  )
  WHERE ("expertProfileId" IS NOT NULL AND NOT "isTentative" AND "deletedAt" IS NULL AND "completionStatus" NOT IN ('CANCELLED', 'RESCHEDULED'));
ALTER TABLE "AppointmentOccurrence"
  DROP CONSTRAINT IF EXISTS "occurrence_confirmed_requires_consultant_chk",
  ADD CONSTRAINT "occurrence_confirmed_requires_consultant_chk"
    CHECK (
      "isTentative"
      OR "deletedAt" IS NOT NULL
      OR "expertProfileId" IS NOT NULL
      OR "completionStatus" IN ('CANCELLED', 'RESCHEDULED')
    ) NOT VALID;
ALTER TABLE "AppointmentOccurrence"
  VALIDATE CONSTRAINT "occurrence_confirmed_requires_consultant_chk";
ALTER TABLE "Collaborator" DROP CONSTRAINT IF EXISTS "collaborator_plan_xor";
ALTER TABLE "Collaborator" ADD CONSTRAINT "collaborator_plan_xor"
  CHECK (
    ("collaboratorType" = 'WEBINAR' AND "webinarPlanId" IS NOT NULL AND "classPlanId" IS NULL)
    OR ("collaboratorType" = 'CLASS' AND "classPlanId" IS NOT NULL AND "webinarPlanId" IS NULL)
  );
ALTER TABLE "Collaborator" DROP CONSTRAINT IF EXISTS "collaborator_share_bps_in_range";
ALTER TABLE "Collaborator" ADD CONSTRAINT "collaborator_share_bps_in_range"
  CHECK (1 <= "revenueShareBps" AND "revenueShareBps" <= 9000);
DO $$
BEGIN
  UPDATE "Collaborator"
  SET "role" = (CASE WHEN "role" = 'CO_INSTRUCTOR' THEN 'CO_HOST' ELSE 'GUEST_SPEAKER' END)::"CollaboratorRole"
  WHERE "collaboratorType" = 'WEBINAR'
    AND "role" NOT IN ('CO_HOST', 'MODERATOR', 'GUEST_SPEAKER', 'TECHNICAL_SUPPORT');

  UPDATE "Collaborator"
  SET "role" = (CASE WHEN "role" = 'CO_HOST' THEN 'CO_INSTRUCTOR' ELSE 'GUEST_LECTURER' END)::"CollaboratorRole"
  WHERE "collaboratorType" = 'CLASS'
    AND "role" NOT IN ('CO_INSTRUCTOR', 'TEACHING_ASSISTANT', 'GUEST_LECTURER', 'CONTENT_CREATOR');

  UPDATE "Collaborator"
  SET "tier" = (CASE WHEN "role" IN ('CO_HOST', 'CO_INSTRUCTOR') THEN 'PRESENTER' ELSE 'CREW' END)::"CollaboratorTier"
  WHERE ("role" IN ('CO_HOST', 'CO_INSTRUCTOR') AND "tier" <> 'PRESENTER')
     OR ("role" NOT IN ('CO_HOST', 'CO_INSTRUCTOR') AND "tier" <> 'CREW');

  ALTER TABLE "Collaborator" ADD CONSTRAINT "collaborator_role_matches_plan_type"
    CHECK (
      ("collaboratorType" = 'WEBINAR' AND "role" IN ('CO_HOST', 'MODERATOR', 'GUEST_SPEAKER', 'TECHNICAL_SUPPORT'))
      OR ("collaboratorType" = 'CLASS' AND "role" IN ('CO_INSTRUCTOR', 'TEACHING_ASSISTANT', 'GUEST_LECTURER', 'CONTENT_CREATOR'))
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE "Collaborator" ADD CONSTRAINT "collaborator_tier_matches_role"
    CHECK (
      ("role" IN ('CO_HOST', 'CO_INSTRUCTOR') AND "tier" = 'PRESENTER')
      OR ("role" NOT IN ('CO_HOST', 'CO_INSTRUCTOR') AND "tier" = 'CREW')
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
DROP INDEX IF EXISTS "appointment_doc_thread_version_unique";
CREATE UNIQUE INDEX IF NOT EXISTS "appointment_doc_thread_version_unique"
ON "AppointmentDocument" (COALESCE("rootDocumentId", "id"), "versionNo")
WHERE "deletedAt" IS NULL;
DROP INDEX IF EXISTS "collaborator_one_presenter_webinar";
CREATE UNIQUE INDEX IF NOT EXISTS "collaborator_one_presenter_webinar"
  ON "Collaborator" ("webinarPlanId")
  WHERE "tier" = 'PRESENTER' AND "status" IN ('PENDING', 'ACCEPTED');
DROP INDEX IF EXISTS "collaborator_one_presenter_class";
CREATE UNIQUE INDEX IF NOT EXISTS "collaborator_one_presenter_class"
  ON "Collaborator" ("classPlanId")
  WHERE "tier" = 'PRESENTER' AND "status" IN ('PENDING', 'ACCEPTED');
DROP INDEX IF EXISTS "collaborator_one_active_webinar";
CREATE UNIQUE INDEX IF NOT EXISTS "collaborator_one_active_webinar"
  ON "Collaborator" ("expertProfileId", "webinarPlanId")
  WHERE "status" IN ('PENDING', 'ACCEPTED');
DROP INDEX IF EXISTS "collaborator_one_active_class";
CREATE UNIQUE INDEX IF NOT EXISTS "collaborator_one_active_class"
  ON "Collaborator" ("expertProfileId", "classPlanId")
  WHERE "status" IN ('PENDING', 'ACCEPTED');
DROP TRIGGER IF EXISTS collaborator_transition_guard ON "Collaborator";
DO $$
BEGIN
  UPDATE "Collaborator"
  SET "acceptedAt" = COALESCE("respondedAt", "createdAt")
  WHERE "acceptedAt" IS NULL
    AND ("status" = 'ACCEPTED'
      OR ("status" IN ('REMOVED', 'WITHDRAWN') AND "respondedAt" IS NOT NULL));

  UPDATE "Collaborator"
  SET "endedAt" = "updatedAt"
  WHERE "endedAt" IS NULL
    AND "status" IN ('DECLINED', 'REMOVED', 'WITHDRAWN', 'EXPIRED');

  ALTER TABLE "Collaborator" ADD CONSTRAINT "collaborator_period_is_coherent"
    CHECK (
      ("status" = 'PENDING' AND "acceptedAt" IS NULL AND "endedAt" IS NULL)
      OR ("status" = 'ACCEPTED' AND "acceptedAt" IS NOT NULL AND "endedAt" IS NULL)
      OR ("status" IN ('DECLINED', 'EXPIRED') AND "acceptedAt" IS NULL AND "endedAt" IS NOT NULL)
      OR ("status" IN ('REMOVED', 'WITHDRAWN') AND "endedAt" IS NOT NULL)
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
CREATE OR REPLACE FUNCTION assert_collaborator_transition() RETURNS trigger AS $$
DECLARE
  -- One reading of the wall clock per call: the time of this transition, on every stamp it writes.
  stamp timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'PENDING' THEN
      RAISE EXCEPTION 'a collaboration starts as an invitation, not as %', NEW."status"
        USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_transition_guard';
    END IF;
    NEW."acceptedAt" := NULL;
    NEW."endedAt" := NULL;
    RETURN NEW;
  END IF;

  IF NEW."expertProfileId" <> OLD."expertProfileId"
     OR NEW."collaboratorType" <> OLD."collaboratorType"
     OR NEW."webinarPlanId" IS DISTINCT FROM OLD."webinarPlanId"
     OR NEW."classPlanId" IS DISTINCT FROM OLD."classPlanId" THEN
    RAISE EXCEPTION 'collaboration % cannot move to another expert or plan', OLD."id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_transition_guard';
  END IF;

  IF OLD."status" <> 'PENDING' AND (
       NEW."role" <> OLD."role"
       OR NEW."tier" <> OLD."tier"
       OR NEW."revenueShareBps" <> OLD."revenueShareBps") THEN
    RAISE EXCEPTION 'the terms of collaboration % were fixed when it was accepted or ended', OLD."id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_transition_guard';
  END IF;

  NEW."acceptedAt" := OLD."acceptedAt";
  NEW."endedAt" := OLD."endedAt";
  IF NEW."status" = OLD."status" THEN
    RETURN NEW;
  END IF;

  IF OLD."status" = 'PENDING' AND NEW."status" = 'ACCEPTED' THEN
    NEW."acceptedAt" := stamp;
    NEW."respondedAt" := stamp;
  ELSIF OLD."status" = 'PENDING' AND NEW."status" IN ('DECLINED', 'EXPIRED', 'REMOVED') THEN
    NEW."endedAt" := stamp;
    IF NEW."status" = 'DECLINED' THEN
      NEW."respondedAt" := stamp;
    END IF;
  ELSIF OLD."status" = 'ACCEPTED' AND NEW."status" IN ('REMOVED', 'WITHDRAWN') THEN
    NEW."endedAt" := stamp;
  ELSE
    RAISE EXCEPTION 'collaboration % cannot go from % to %', OLD."id", OLD."status", NEW."status"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_transition_guard';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER collaborator_transition_guard
  BEFORE INSERT OR UPDATE ON "Collaborator"
  FOR EACH ROW
  EXECUTE FUNCTION assert_collaborator_transition();
DROP TRIGGER IF EXISTS collaborator_plan_caps ON "Collaborator";
CREATE OR REPLACE FUNCTION assert_collaborator_plan_caps() RETURNS trigger AS $$
DECLARE
  live_count integer;
  live_share integer;
BEGIN
  IF NEW."status" NOT IN ('PENDING', 'ACCEPTED') THEN
    RETURN NULL;
  END IF;

  IF NEW."webinarPlanId" IS NOT NULL THEN
    PERFORM 1 FROM "WebinarPlan" WHERE "id" = NEW."webinarPlanId" FOR NO KEY UPDATE;
    SELECT count(*), COALESCE(sum("revenueShareBps"), 0)
      INTO live_count, live_share
      FROM "Collaborator"
      WHERE "webinarPlanId" = NEW."webinarPlanId"
        AND "status" IN ('PENDING', 'ACCEPTED');
  ELSE
    PERFORM 1 FROM "ClassPlan" WHERE "id" = NEW."classPlanId" FOR NO KEY UPDATE;
    SELECT count(*), COALESCE(sum("revenueShareBps"), 0)
      INTO live_count, live_share
      FROM "Collaborator"
      WHERE "classPlanId" = NEW."classPlanId"
        AND "status" IN ('PENDING', 'ACCEPTED');
  END IF;

  IF live_count > 3 THEN
    RAISE EXCEPTION 'a plan carries at most 3 pending or accepted collaborators'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_plan_team_size';
  END IF;
  IF live_share > 9000 THEN
    RAISE EXCEPTION 'collaborator shares on a plan sum to at most 9000 basis points, not %', live_share
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_plan_share_total';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER collaborator_plan_caps
  AFTER INSERT OR UPDATE OF "status", "revenueShareBps" ON "Collaborator"
  FOR EACH ROW
  EXECUTE FUNCTION assert_collaborator_plan_caps();
DROP TRIGGER IF EXISTS booking_status_history_immutable ON "BookingStatusHistory";
CREATE OR REPLACE FUNCTION assert_booking_status_history_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD."createdAt" < now() - interval '3 years' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'BookingStatusHistory % is immutable (% refused)', OLD."id", TG_OP;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER booking_status_history_immutable
  BEFORE UPDATE OF "id", "entity", "entityId", "fromStatus", "toStatus", "reason", "createdAt"
  OR DELETE ON "BookingStatusHistory"
  FOR EACH ROW
  EXECUTE FUNCTION assert_booking_status_history_immutable();
ALTER TABLE "MentorshipPlan" DROP CONSTRAINT IF EXISTS "subscription_plan_total_sessions_min";
ALTER TABLE "MentorshipPlan" ADD CONSTRAINT "subscription_plan_total_sessions_min"
  CHECK ("totalSessions" >= 1);
ALTER TABLE "ClassPlan" DROP CONSTRAINT IF EXISTS "class_plan_total_sessions_min";
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_total_sessions_min"
  CHECK ("totalSessions" >= 1);
DROP INDEX IF EXISTS "cancellation_policy_one_active_per_scope";
CREATE UNIQUE INDEX IF NOT EXISTS "cancellation_policy_one_active_per_scope"
  ON "CancellationPolicy" ("organizationId") NULLS NOT DISTINCT
  WHERE "status" = 'ACTIVE';
DROP INDEX IF EXISTS "cancellation_policy_scope_version";
CREATE UNIQUE INDEX IF NOT EXISTS "cancellation_policy_scope_version"
  ON "CancellationPolicy" ("organizationId", "version") NULLS NOT DISTINCT;
ALTER TABLE "Appointment" DROP CONSTRAINT IF EXISTS "appointment_parent_matches_type";
ALTER TABLE "Appointment" ADD CONSTRAINT "appointment_parent_matches_type"
  CHECK (CASE "appointmentType"
    WHEN 'CONSULTATION' THEN "consultationId" IS NOT NULL AND num_nonnulls("mentorshipId","webinarId","classId") = 0
    WHEN 'MENTORSHIP' THEN "mentorshipId" IS NOT NULL AND num_nonnulls("consultationId","webinarId","classId") = 0
    WHEN 'WEBINAR'      THEN "webinarId" IS NOT NULL      AND num_nonnulls("consultationId","mentorshipId","classId") = 0
    WHEN 'CLASS'        THEN "classId" IS NOT NULL        AND num_nonnulls("consultationId","mentorshipId","webinarId") = 0
    WHEN 'TRIAL'        THEN num_nonnulls("consultationId","mentorshipId","webinarId","classId") = 0
    ELSE FALSE END);
CREATE UNIQUE INDEX IF NOT EXISTS "AppointmentDocument_active_storagePath_key"
  ON "AppointmentDocument" ("storagePath")
  WHERE "deletedAt" IS NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AppointmentDocument_fileSize_positive_check') THEN
    ALTER TABLE "AppointmentDocument"
      ADD CONSTRAINT "AppointmentDocument_fileSize_positive_check"
      CHECK ("fileSize" > 0 AND "versionNo" >= 1);
  END IF;
END $$;
ALTER TABLE "PlanMaterial"
  DROP CONSTRAINT IF EXISTS "PlanMaterial_single_plan_fk_check",
  ADD CONSTRAINT "PlanMaterial_single_plan_fk_check"
    CHECK (
      num_nonnulls("consultationPlanId", "mentorshipPlanId", "webinarPlanId", "classPlanId") = 1
      AND "fileSize" > 0
      AND ("sessionOrdinal" IS NULL OR ("sessionOrdinal" >= 1 AND num_nonnulls("webinarPlanId", "classPlanId") = 1))
      AND ("classId" IS NULL OR ("classPlanId" IS NOT NULL AND "sessionOrdinal" IS NOT NULL))
      AND ("webinarId" IS NULL OR ("webinarPlanId" IS NOT NULL AND "sessionOrdinal" IS NOT NULL))
    ) NOT VALID;
ALTER TABLE "PlanMaterial" VALIDATE CONSTRAINT "PlanMaterial_single_plan_fk_check";
ALTER TABLE "PlanFaq" DROP CONSTRAINT IF EXISTS "PlanFaq_single_plan_fk_check";
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_single_plan_fk_check"
  CHECK (num_nonnulls("consultationPlanId", "mentorshipPlanId", "webinarPlanId", "classPlanId") = 1) NOT VALID;
ALTER TABLE "PlanFaq" VALIDATE CONSTRAINT "PlanFaq_single_plan_fk_check";
ALTER TABLE "Recording" DROP CONSTRAINT IF EXISTS "Recording_storage_check";
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_storage_check"
  CHECK (
    ("storageType" = 'PLATFORM' AND ("status" = 'EXPIRED' OR "storagePath" IS NOT NULL))
    OR ("storageType" <> 'PLATFORM' AND "status" <> 'AVAILABLE')
  ) NOT VALID;
ALTER TABLE "Recording" VALIDATE CONSTRAINT "Recording_storage_check";
ALTER TABLE "Mentorship" DROP CONSTRAINT IF EXISTS "subscription_sessions_returned_range";
ALTER TABLE "Mentorship" ADD CONSTRAINT "subscription_sessions_returned_range"
  CHECK ("sessionsReturned" BETWEEN 0 AND 2);
ALTER TABLE "MentorshipPlan" DROP CONSTRAINT IF EXISTS "subscription_plan_weeks_range";
ALTER TABLE "MentorshipPlan" ADD CONSTRAINT "subscription_plan_weeks_range"
  CHECK ("durationInWeeks" IS NULL OR "durationInWeeks" BETWEEN 1 AND 52);
ALTER TABLE "Mentorship" DROP CONSTRAINT IF EXISTS "subscription_sessions_refunded_range";
ALTER TABLE "Mentorship" ADD CONSTRAINT "subscription_sessions_refunded_range"
  CHECK ("sessionsRefunded" >= 0
    AND ("sessionsTotal" IS NULL OR "sessionsRefunded" <= "sessionsTotal"));
ALTER TABLE "Mentorship" DROP CONSTRAINT IF EXISTS "subscription_frozen_terms_positive";
ALTER TABLE "Mentorship" ADD CONSTRAINT "subscription_frozen_terms_positive"
  CHECK (("sessionsPerWeek" IS NULL OR "sessionsPerWeek" >= 1)
    AND ("sessionMinutes" IS NULL OR "sessionMinutes" >= 1));
ALTER TABLE "AppointmentWaitlist" DROP CONSTRAINT IF EXISTS "appointment_waitlist_plan_kind_chk";
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "appointment_waitlist_plan_kind_chk"
  CHECK ("planKind" IN ('WEBINAR', 'CLASS'));
ALTER TABLE "AppointmentWaitlist" DROP CONSTRAINT IF EXISTS "appointment_waitlist_notified_at_chk";
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "appointment_waitlist_notified_at_chk"
  CHECK ("status" <> 'NOTIFIED' OR "notifiedAt" IS NOT NULL);
ALTER TABLE "AppointmentWaitlist" DROP CONSTRAINT IF EXISTS "appointment_waitlist_booked_at_chk";
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "appointment_waitlist_booked_at_chk"
  CHECK ("status" <> 'BOOKED' OR "bookedAt" IS NOT NULL);
ALTER TABLE "WebinarPlan" DROP CONSTRAINT IF EXISTS "webinar_plan_waitlist_max_min";
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "webinar_plan_waitlist_max_min"
  CHECK ("waitlistMax" IS NULL OR "waitlistMax" >= 1);
ALTER TABLE "ClassPlan" DROP CONSTRAINT IF EXISTS "class_plan_waitlist_max_min";
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_waitlist_max_min"
  CHECK ("waitlistMax" IS NULL OR "waitlistMax" >= 1);
ALTER TABLE "Consultation" DROP CONSTRAINT IF EXISTS "consultation_agreed_price_valid";
ALTER TABLE "Consultation" ADD CONSTRAINT "consultation_agreed_price_valid"
  CHECK ("agreedPricePaise" IS NULL OR "agreedPricePaise" >= 0);
ALTER TABLE "Trial" DROP CONSTRAINT IF EXISTS "trial_agreed_price_valid";
ALTER TABLE "Trial" ADD CONSTRAINT "trial_agreed_price_valid"
  CHECK ("agreedPricePaise" IS NULL OR "agreedPricePaise" >= 0);
DROP INDEX IF EXISTS "trial_one_blocking_per_pair_key";
CREATE UNIQUE INDEX IF NOT EXISTS "trial_one_blocking_per_pair_key"
  ON "Trial" ("learnerProfileId", "expertProfileId")
  WHERE "status" IN ('AWAITING_PAYMENT', 'SCHEDULED', 'COMPLETED', 'CONVERTED');
ALTER TABLE "ExpertProfile" DROP CONSTRAINT IF EXISTS "consultant_profile_max_active_plan_clients_min";
ALTER TABLE "ExpertProfile" ADD CONSTRAINT "consultant_profile_max_active_plan_clients_min"
  CHECK ("maxActivePlanClients" IS NULL OR "maxActivePlanClients" >= 1);
ALTER TABLE "Class"
  DROP CONSTRAINT IF EXISTS "class_shared_recordings_not_self",
  ADD CONSTRAINT "class_shared_recordings_not_self"
    CHECK ("sharedRecordingsFromId" IS NULL OR "sharedRecordingsFromId" <> "id") NOT VALID;
ALTER TABLE "Class" VALIDATE CONSTRAINT "class_shared_recordings_not_self";
ALTER TABLE "Webinar"
  DROP CONSTRAINT IF EXISTS "webinar_shared_recordings_not_self",
  ADD CONSTRAINT "webinar_shared_recordings_not_self"
    CHECK ("sharedRecordingsFromId" IS NULL OR "sharedRecordingsFromId" <> "id") NOT VALID;
ALTER TABLE "Webinar" VALIDATE CONSTRAINT "webinar_shared_recordings_not_self";
ALTER TABLE "AppointmentFeedback" DROP CONSTRAINT IF EXISTS "appointment_feedback_rating_range";
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "appointment_feedback_rating_range"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "CancellationPolicyTier" DROP CONSTRAINT IF EXISTS "cancellation_policy_tier_refund_bps_range";
ALTER TABLE "CancellationPolicyTier" ADD CONSTRAINT "cancellation_policy_tier_refund_bps_range"
  CHECK ("refundBps" BETWEEN 0 AND 10000);
ALTER TABLE "CancellationPolicy" DROP CONSTRAINT IF EXISTS "cancellation_policy_expert_bps_range";
ALTER TABLE "CancellationPolicy" ADD CONSTRAINT "cancellation_policy_expert_bps_range"
  CHECK ("expertInitiatedBps" BETWEEN 0 AND 10000);
ALTER TABLE "AvailabilityWindowCustom" DROP CONSTRAINT IF EXISTS "availability_window_custom_time_order";
ALTER TABLE "AvailabilityWindowCustom" ADD CONSTRAINT "availability_window_custom_time_order"
  CHECK ("endsAt" > "startsAt");
ALTER TABLE "RescheduleProposedTime" DROP CONSTRAINT IF EXISTS "reschedule_proposed_time_order";
ALTER TABLE "RescheduleProposedTime" ADD CONSTRAINT "reschedule_proposed_time_order"
  CHECK ("endsAt" > "startsAt");
ALTER TABLE "WindowBackupInterest" DROP CONSTRAINT IF EXISTS "window_backup_interest_window_order";
ALTER TABLE "WindowBackupInterest" ADD CONSTRAINT "window_backup_interest_window_order"
  CHECK ("windowEnd" > "windowStart");
ALTER TABLE "AvailabilityWindowWeekly" DROP CONSTRAINT IF EXISTS "availability_window_weekly_ranges";
ALTER TABLE "AvailabilityWindowWeekly" ADD CONSTRAINT "availability_window_weekly_ranges"
  CHECK ("startTimeUtc" BETWEEN 0 AND 1439
    AND "endTimeUtc" BETWEEN 0 AND 1439
    AND "localStartMinutes" BETWEEN 0 AND 1439
    AND "localEndMinutes" BETWEEN 0 AND 1439
    AND "utcOffsetMinutes" BETWEEN -720 AND 840);
COMMIT;
