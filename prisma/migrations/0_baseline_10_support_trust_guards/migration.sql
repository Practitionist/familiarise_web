-- Support cases, decisions and chat access, moderation, reviews, erasure and incidents.
BEGIN;
SET LOCAL lock_timeout = '3s';
DROP INDEX IF EXISTS "erasure_request_active_user_key";
CREATE UNIQUE INDEX "erasure_request_active_user_key"
  ON "ErasureRequest" ("userId")
  WHERE "status" IN ('PENDING', 'IN_PROGRESS');
DROP INDEX IF EXISTS "consultant_review_pair_track_event_key";
CREATE UNIQUE INDEX IF NOT EXISTS "consultant_review_pair_track_event_key"
  ON "ConsultantReview" ("consultantProfileId", "consulteeProfileId", "track", "ratingUnitId")
  NULLS NOT DISTINCT
  WHERE "track" IS NOT NULL;
ALTER TABLE "ConsultantReview" DROP CONSTRAINT IF EXISTS "consultant_review_removed_pair";
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "consultant_review_removed_pair"
  CHECK (("deletedAt" IS NULL) = ("removedBy" IS NULL));
ALTER TABLE "ConsultantReview" DROP CONSTRAINT IF EXISTS "consultant_review_reply_removed_pair";
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "consultant_review_reply_removed_pair"
  CHECK (("replyDeletedAt" IS NULL) = ("replyRemovedBy" IS NULL));
ALTER TABLE "ModerationAction" DROP CONSTRAINT IF EXISTS "moderation_action_has_target";
ALTER TABLE "ModerationAction" ADD CONSTRAINT "moderation_action_has_target"
  CHECK ("reportId" IS NOT NULL OR "reviewId" IS NOT NULL OR "feedbackId" IS NOT NULL);
ALTER TABLE "ModerationAction" DROP CONSTRAINT IF EXISTS "moderation_action_target_matches_type";
ALTER TABLE "ModerationAction" ADD CONSTRAINT "moderation_action_target_matches_type"
  CHECK (
    ("actionType" NOT IN ('REVIEW_REMOVED', 'REVIEW_REPLY_REMOVED', 'REVIEW_EXCLUDED_FROM_AGGREGATE') OR "reviewId" IS NOT NULL)
    AND ("actionType" <> 'FEEDBACK_EXCLUDED_FROM_AGGREGATE' OR "feedbackId" IS NOT NULL)
  );
ALTER TABLE "ConsultantReview" DROP CONSTRAINT IF EXISTS "consultant_review_group_has_event";
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "consultant_review_group_has_event"
  CHECK ("track" IS DISTINCT FROM 'GROUP' OR "ratingUnitId" IS NOT NULL);
ALTER TABLE "ModerationReport" DROP CONSTRAINT IF EXISTS "moderation_report_review_has_review";
ALTER TABLE "ModerationReport" ADD CONSTRAINT "moderation_report_review_has_review"
  CHECK ("type" IS DISTINCT FROM 'REVIEW' OR "reviewId" IS NOT NULL);
DROP TRIGGER IF EXISTS review_revision_immutable ON "ConsultantReviewRevision";
CREATE OR REPLACE FUNCTION assert_review_revision_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'ConsultantReviewRevision % is immutable', OLD."id";
  END IF;
  IF EXISTS (SELECT 1 FROM "ConsultantReview" WHERE "id" = OLD."reviewId") THEN
    RAISE EXCEPTION
      'ConsultantReviewRevision % cannot be deleted while review % exists',
      OLD."id", OLD."reviewId";
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER review_revision_immutable
  BEFORE UPDATE OR DELETE ON "ConsultantReviewRevision"
  FOR EACH ROW
  EXECUTE FUNCTION assert_review_revision_immutable();
DROP TRIGGER IF EXISTS moderation_action_append_only ON "ModerationAction";
CREATE TRIGGER moderation_action_append_only
  BEFORE UPDATE OR DELETE ON "ModerationAction"
  FOR EACH ROW
  EXECUTE FUNCTION assert_moderation_action_append_only();
DROP INDEX IF EXISTS "support_case_open_scope_key";
CREATE UNIQUE INDEX IF NOT EXISTS "support_case_open_scope_key"
  ON "SupportCase" ("ownershipScope", "organizationId", "scopeKey", "requesterUserId", "submitterUserId", "category")
  NULLS NOT DISTINCT
  WHERE "closedAt" IS NULL AND "deletedAt" IS NULL;
DROP INDEX IF EXISTS "support_case_subject_primary_key";
CREATE UNIQUE INDEX IF NOT EXISTS "support_case_subject_primary_key"
  ON "SupportCaseSubject" ("caseId")
  WHERE "isPrimary" = true;
ALTER TABLE "SupportCase" DROP CONSTRAINT IF EXISTS "support_case_scope_and_shape_chk";
ALTER TABLE "SupportCase" ADD CONSTRAINT "support_case_scope_and_shape_chk"
  CHECK (
    ("category" IS NOT NULL OR "flowKey" IS NOT NULL)
    AND ("appointmentOccurrenceId" IS NULL OR "appointmentId" IS NOT NULL)
    AND ("problemCaseId" IS NULL OR "caseKind" = 'INCIDENT')
    AND ("csatRating" IS NULL OR ("csatRating" BETWEEN 1 AND 5))
  );
ALTER TABLE "SupportFinancialRecommendation" DROP CONSTRAINT IF EXISTS "support_recommendation_sessions_removed_min";
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "support_recommendation_sessions_removed_min"
  CHECK ("sessionsRemoved" IS NULL OR "sessionsRemoved" >= 1);
ALTER TABLE "PlatformIncident" DROP CONSTRAINT IF EXISTS "platform_incident_time_order";
ALTER TABLE "PlatformIncident" ADD CONSTRAINT "platform_incident_time_order"
  CHECK ("endsAt" > "startsAt");
CREATE UNIQUE INDEX IF NOT EXISTS "moderation_report_reporter_open_content_key"
  ON "ModerationReport" ("reportedById", "targetUserId", "type", "reviewId", "streamMessageId")
  NULLS NOT DISTINCT
  WHERE "status" IN ('PENDING', 'UNDER_REVIEW', 'ESCALATED');
ALTER TABLE "SupportCase" DROP CONSTRAINT IF EXISTS "support_case_ownership_and_appeal_shape";
ALTER TABLE "SupportCase" ADD CONSTRAINT "support_case_ownership_and_appeal_shape"
  CHECK (("ownershipScope" = 'PERSONAL' OR "organizationId" IS NOT NULL)
    AND num_nonnulls("appealOfDecisionId", "appealOfModerationActionId") <= 1);
ALTER TABLE "SupportCaseAttachment" DROP CONSTRAINT IF EXISTS "support_case_attachment_shape";
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "support_case_attachment_shape"
  CHECK (num_nonnulls("messageId", "evidenceRequestId") <= 1 AND "fileSize" >= 0);
ALTER TABLE "SupportFinancialRecommendation" DROP CONSTRAINT IF EXISTS "support_recommendation_shape";
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "support_recommendation_shape"
  CHECK ("amountPaise" >= 0 AND (("decidedAt" IS NULL AND "approved" IS NULL AND "decidedById" IS NULL)
    OR ("decidedAt" IS NOT NULL AND "approved" IS NOT NULL AND "decidedById" IS NOT NULL))
    AND (("voidedAt" IS NULL AND "voidedById" IS NULL)
      OR ("voidedAt" IS NOT NULL AND "voidedById" IS NOT NULL AND "decidedAt" IS NOT NULL AND NOT "approved")));
CREATE UNIQUE INDEX IF NOT EXISTS "support_recommendation_one_open_per_payment"
  ON "SupportFinancialRecommendation" ("paymentId") WHERE "decidedAt" IS NULL;
CREATE OR REPLACE FUNCTION assert_support_decision_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Case decisions are immutable; append a new decision instead';
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
DROP TRIGGER IF EXISTS support_case_decision_immutable ON "SupportCaseDecision";
CREATE TRIGGER support_case_decision_immutable
  BEFORE UPDATE OR DELETE ON "SupportCaseDecision"
  FOR EACH ROW EXECUTE FUNCTION assert_support_decision_immutable();
CREATE UNIQUE INDEX IF NOT EXISTS "support_decision_one_original_per_case"
  ON "SupportCaseDecision" ("caseId") WHERE "supersedesDecisionId" IS NULL;
CREATE INDEX IF NOT EXISTS "support_case_closed_at_idx"
  ON "SupportCase" ("closedAt") WHERE "closedAt" IS NOT NULL;
ALTER TABLE "SupportCaseChatAccess" DROP CONSTRAINT IF EXISTS "support_chat_access_shape";
ALTER TABLE "SupportCaseChatAccess" ADD CONSTRAINT "support_chat_access_shape"
  CHECK (("endedAt" IS NULL) = ("endReason" IS NULL)
    AND "expiresAt" > "createdAt"
    AND cardinality("scopeUserIds") >= 1
    AND ("kind" = 'INTERVENE' OR ("streamJoinedAt" IS NULL AND "streamLeftAt" IS NULL))
    AND ("streamLeftAt" IS NULL OR ("streamJoinedAt" IS NOT NULL AND "streamLeftAt" >= "streamJoinedAt"))
    AND ("reviewNoticeAt" IS NULL OR "endedAt" IS NOT NULL)
    AND ("kind" = 'READ' OR "basis" <> 'OPEN_CASE'));
CREATE UNIQUE INDEX IF NOT EXISTS "support_chat_one_live_intervention_per_channel"
  ON "SupportCaseChatAccess" ("channelType", "channelId") WHERE "kind" = 'INTERVENE' AND "endedAt" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "support_chat_one_live_read_per_operator"
  ON "SupportCaseChatAccess" ("caseId", "grantedById") WHERE "kind" = 'READ' AND "endedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "support_chat_access_live_expiry_idx"
  ON "SupportCaseChatAccess" ("expiresAt") WHERE "endedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "support_chat_access_pending_leave_idx"
  ON "SupportCaseChatAccess" ("endedAt")
  WHERE "kind" = 'INTERVENE' AND "streamJoinedAt" IS NOT NULL AND "streamLeftAt" IS NULL;
CREATE INDEX IF NOT EXISTS "support_chat_access_pending_notice_idx"
  ON "SupportCaseChatAccess" ("caseId") WHERE "endedAt" IS NOT NULL AND "reviewNoticeAt" IS NULL;
CREATE OR REPLACE FUNCTION assert_support_chat_access_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Chat access grants are an access log and cannot be deleted'; END IF;
  IF (NEW."caseId", NEW."kind", NEW."basis", NEW."grantedById", NEW."opsActionId", NEW."channelType", NEW."channelId",
      NEW."scopeUserIds", NEW."windowStart", NEW."organizationIds", NEW."withholdNotice", NEW."expiresAt", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."caseId", OLD."kind", OLD."basis", OLD."grantedById", OLD."opsActionId", OLD."channelType", OLD."channelId",
      OLD."scopeUserIds", OLD."windowStart", OLD."organizationIds", OLD."withholdNotice", OLD."expiresAt", OLD."createdAt")
     OR (OLD."endedAt" IS NOT NULL AND (NEW."endedAt", NEW."endedById", NEW."endReason")
       IS DISTINCT FROM (OLD."endedAt", OLD."endedById", OLD."endReason"))
     OR (OLD."streamJoinedAt" IS NOT NULL AND NEW."streamJoinedAt" IS DISTINCT FROM OLD."streamJoinedAt")
     OR (OLD."streamLeftAt" IS NOT NULL AND NEW."streamLeftAt" IS DISTINCT FROM OLD."streamLeftAt")
     OR (OLD."reviewNoticeAt" IS NOT NULL AND NEW."reviewNoticeAt" IS DISTINCT FROM OLD."reviewNoticeAt") THEN
    RAISE EXCEPTION 'Chat access grants only gain end, Stream and notice stamps';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
DROP TRIGGER IF EXISTS support_chat_access_append_only ON "SupportCaseChatAccess";
CREATE TRIGGER support_chat_access_append_only
  BEFORE UPDATE OR DELETE ON "SupportCaseChatAccess"
  FOR EACH ROW EXECUTE FUNCTION assert_support_chat_access_append_only();
ALTER TABLE "ConsultantReview" DROP CONSTRAINT IF EXISTS "expert_review_rating_range";
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "expert_review_rating_range"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "SupportCase" DROP CONSTRAINT IF EXISTS "support_case_csat_range";
ALTER TABLE "SupportCase" ADD CONSTRAINT "support_case_csat_range"
  CHECK ("csatRating" IS NULL OR "csatRating" BETWEEN 1 AND 5);
COMMIT;
