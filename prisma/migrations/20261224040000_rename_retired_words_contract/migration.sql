-- Renames the constraint and index names, trigger messages and stored keys that
-- still used a retired word. Catalog renames only; no row, column or type changes shape.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "AppointmentOccurrence" RENAME CONSTRAINT occurrence_confirmed_requires_consultant_chk TO occurrence_confirmed_requires_expert_chk;
ALTER TABLE "ExpertEarnings" RENAME CONSTRAINT consultant_earnings_amounts_nonnegative TO expert_earnings_amounts_nonnegative;
ALTER TABLE "ExpertEarnings" RENAME CONSTRAINT consultant_earnings_batched_has_payout TO expert_earnings_batched_has_payout;
ALTER TABLE "ExpertEarnings" RENAME CONSTRAINT consultant_earnings_share_bps_range TO expert_earnings_share_bps_range;
ALTER TABLE "ExpertFeeWaiver" RENAME CONSTRAINT consultant_fee_waiver_referral_matches_reason TO expert_fee_waiver_referral_matches_reason;
ALTER TABLE "ExpertFeeWaiver" RENAME CONSTRAINT consultant_fee_waiver_sessions_nonnegative TO expert_fee_waiver_sessions_nonnegative;
ALTER TABLE "ExpertPayout" RENAME CONSTRAINT consultant_payout_amounts_nonnegative TO expert_payout_amounts_nonnegative;
ALTER TABLE "ExpertPayout" RENAME CONSTRAINT consultant_payout_tds_fy_format TO expert_payout_tds_fy_format;
ALTER TABLE "ExpertPayout" RENAME CONSTRAINT consultant_payout_tds_threshold_sane TO expert_payout_tds_threshold_sane;
ALTER TABLE "ExpertProfile" RENAME CONSTRAINT consultant_profile_max_active_plan_clients_min TO expert_profile_max_active_plan_clients_min;
ALTER TABLE "ExpertReview" RENAME CONSTRAINT consultant_review_group_has_event TO expert_review_group_has_event;
ALTER TABLE "ExpertReview" RENAME CONSTRAINT consultant_review_removed_pair TO expert_review_removed_pair;
ALTER TABLE "ExpertReview" RENAME CONSTRAINT consultant_review_reply_removed_pair TO expert_review_reply_removed_pair;
ALTER TABLE "Mentorship" RENAME CONSTRAINT subscription_frozen_terms_positive TO mentorship_frozen_terms_positive;
ALTER TABLE "Mentorship" RENAME CONSTRAINT subscription_sessions_refunded_range TO mentorship_sessions_refunded_range;
ALTER TABLE "Mentorship" RENAME CONSTRAINT subscription_sessions_returned_range TO mentorship_sessions_returned_range;
ALTER TABLE "MentorshipPlan" RENAME CONSTRAINT subscription_plan_price_nonnegative TO mentorship_plan_price_nonnegative;
ALTER TABLE "MentorshipPlan" RENAME CONSTRAINT subscription_plan_total_sessions_min TO mentorship_plan_total_sessions_min;
ALTER TABLE "MentorshipPlan" RENAME CONSTRAINT subscription_plan_weeks_range TO mentorship_plan_weeks_range;

ALTER INDEX consultant_earnings_occurrence_key RENAME TO expert_earnings_occurrence_key;
ALTER INDEX consultant_fee_waiver_one_founding_key RENAME TO expert_fee_waiver_one_founding_key;
ALTER INDEX consultant_payout_one_tds_catch_up_per_fy RENAME TO expert_payout_one_tds_catch_up_per_fy;
ALTER INDEX consultant_review_pair_track_event_key RENAME TO expert_review_pair_track_event_key;
ALTER INDEX earnings_hold_active_consultant_key RENAME TO earnings_hold_active_expert_key;

CREATE OR REPLACE FUNCTION public.assert_review_revision_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path = public, pg_temp
AS $function$
BEGIN
  -- Erasure clears the text and leaves every other column as it was.
  IF TG_OP = 'UPDATE'
    AND NEW."reviewDescription" IS NULL
    AND (NEW."id", NEW."reviewId", NEW."revisionNo", NEW."rating", NEW."supersededAt", NEW."afterPublicReply")
      IS NOT DISTINCT FROM
      (OLD."id", OLD."reviewId", OLD."revisionNo", OLD."rating", OLD."supersededAt", OLD."afterPublicReply")
  THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'ExpertReviewRevision % is immutable', OLD."id";
  END IF;
  IF EXISTS (SELECT 1 FROM "ExpertReview" WHERE "id" = OLD."reviewId") THEN
    RAISE EXCEPTION
      'ExpertReviewRevision % cannot be deleted while review % exists',
      OLD."id", OLD."reviewId";
  END IF;
  RETURN OLD;
END;
$function$
;

-- Stored keys a reader compares against the new spelling.
UPDATE "SystemJobExecution" SET "jobName" = 'detect-expert-no-shows'
  WHERE "jobName" = 'detect-consultant-no-shows';
UPDATE "Refund" SET "dedupeKey" = replace("dedupeKey", 'consultant-no-show:', 'expert-no-show:')
  WHERE "dedupeKey" LIKE 'consultant-no-show:%';
UPDATE "Refund" SET "dedupeKey" = replace("dedupeKey", 'pending-subscription:', 'pending-mentorship:')
  WHERE "dedupeKey" LIKE 'pending-subscription:%';
UPDATE "SystemEvent" SET "context" = jsonb_set("context", '{strike}', '"EXPERT_NO_SHOW"')
  WHERE "context" ->> 'strike' = 'CONSULTANT_NO_SHOW';

-- Refund notices read their cause back from these reasons.
UPDATE "Refund"
  SET "reason" = replace(replace(replace("reason",
    'rejected by consultant (', 'rejected by expert ('),
    'consultant-initiated)', 'expert-initiated)'),
    'consultee-initiated)', 'learner-initiated)')
  WHERE "reason" ~ 'rejected by consultant \(|consult(ant|ee)-initiated\)$';
UPDATE "Payment"
  SET "refundOwedReason" = replace(replace(replace("refundOwedReason",
    'rejected by consultant (', 'rejected by expert ('),
    'consultant-initiated)', 'expert-initiated)'),
    'consultee-initiated)', 'learner-initiated)')
  WHERE "refundOwedReason" ~ 'rejected by consultant \(|consult(ant|ee)-initiated\)$';

-- Bells not sent yet name their event; the new code knows only the new ids.
UPDATE "NotificationOutbox"
  SET "workflowId" = CASE "workflowId"
    WHEN 'new-consultant-application' THEN 'new-expert-application'
    ELSE replace("workflowId", 'subscription-', 'mentorship-')
  END
  WHERE "status" <> 'SENT'
    AND "workflowId" IN (
      'subscription-started',
      'subscription-cancelled',
      'subscription-renewed',
      'subscription-unallocated-refunded',
      'new-consultant-application'
    );

COMMIT;
