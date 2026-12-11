-- Jobs, outboxes, webhooks, admin runs, the ops log, uploads, onboarding and announcements.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "OnboardingDraft" DROP CONSTRAINT IF EXISTS "onboarding_draft_payload_size";
ALTER TABLE "OnboardingDraft" ADD CONSTRAINT "onboarding_draft_payload_size"
  CHECK (pg_column_size("payload") <= 65536);
DROP TRIGGER IF EXISTS ops_action_log_append_only ON "OpsActionLog";
CREATE OR REPLACE FUNCTION assert_ops_action_log_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."createdAt" < now() - interval '2 years' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ops_action_logs % is append-only (DELETE refused)', OLD."id";
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."actorRole" IS DISTINCT FROM OLD."actorRole"
    OR NEW."surface" IS DISTINCT FROM OLD."surface"
    OR NEW."action" IS DISTINCT FROM OLD."action"
    OR NEW."targetKind" IS DISTINCT FROM OLD."targetKind"
    OR NEW."targetId" IS DISTINCT FROM OLD."targetId"
    OR NEW."reason" IS DISTINCT FROM OLD."reason"
    OR NEW."before" IS DISTINCT FROM OLD."before"
    OR NEW."correlationId" IS DISTINCT FROM OLD."correlationId"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
    OR (NEW."actorUserId" IS DISTINCT FROM OLD."actorUserId" AND NEW."actorUserId" IS NOT NULL)
  THEN
    RAISE EXCEPTION 'ops_action_logs % is append-only (UPDATE refused)', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER ops_action_log_append_only
  BEFORE UPDATE OR DELETE ON "OpsActionLog"
  FOR EACH ROW
  EXECUTE FUNCTION assert_ops_action_log_append_only();
WITH ranked_running AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "jobName"
      ORDER BY "startedAt" DESC, "id" DESC
    ) AS rn
  FROM "SystemJobExecution"
  WHERE "status" = 'RUNNING'
)
UPDATE "SystemJobExecution"
SET
  "status" = 'FAILED',
  "endedAt" = COALESCE("endedAt", NOW()),
  "errorLog" = COALESCE("errorLog", 'deduplicated stale RUNNING row before unique index')
WHERE "id" IN (SELECT "id" FROM ranked_running WHERE rn > 1);
CREATE UNIQUE INDEX IF NOT EXISTS "SystemJobExecution_running_jobName_key"
  ON "SystemJobExecution" ("jobName")
  WHERE "status" = 'RUNNING';
DO $$
BEGIN
  UPDATE "WebhookEvent"
  SET "isProcessed" = false, "processedAt" = NULL
  WHERE "isProcessed" AND "error" IS NOT NULL;

  UPDATE "WebhookEvent"
  SET "processedAt" = CASE WHEN "isProcessed" THEN COALESCE("processedAt", "receivedAt") ELSE NULL END
  WHERE ("isProcessed" IS TRUE) IS DISTINCT FROM ("processedAt" IS NOT NULL);

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'webhook_event_processed_error_exclusive'
  ) THEN
    ALTER TABLE "WebhookEvent" ADD CONSTRAINT "webhook_event_processed_error_exclusive"
      CHECK (NOT ("isProcessed" AND "error" IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'webhook_event_processed_timestamp_consistent'
  ) THEN
    ALTER TABLE "WebhookEvent" ADD CONSTRAINT "webhook_event_processed_timestamp_consistent"
      CHECK (("isProcessed" IS TRUE) IS NOT DISTINCT FROM ("processedAt" IS NOT NULL));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "WebhookEvent_unprocessed_provider_receivedAt_idx"
  ON "WebhookEvent" ("provider", "receivedAt")
  WHERE NOT "isProcessed";
CREATE INDEX IF NOT EXISTS "FailedEmail_active_outbox_idx"
  ON "EmailOutbox" ("nextRetryAt" ASC NULLS FIRST)
  WHERE "status" IN ('PENDING', 'RETRY');
CREATE INDEX IF NOT EXISTS "FailedEmail_sent_unscrubbed_updatedAt_idx"
  ON "EmailOutbox" ("updatedAt")
  WHERE "status" = 'SENT' AND ("htmlBody" <> '' OR "textBody" IS NOT NULL);
CREATE INDEX IF NOT EXISTS "FailedEmailBatch_active_outbox_idx"
  ON "EmailBatchOutbox" ("nextRetryAt" ASC NULLS FIRST)
  WHERE "status" IN ('PENDING', 'RETRY');
CREATE INDEX IF NOT EXISTS "NotificationOutbox_active_outbox_idx"
  ON "NotificationOutbox" ("nextRetryAt" ASC NULLS FIRST, "notBeforeAt")
  WHERE "status" IN ('PENDING', 'RETRY');
ALTER TABLE "EmailOutbox" DROP CONSTRAINT IF EXISTS "failed_email_retry_has_due_time";
ALTER TABLE "EmailOutbox" ADD CONSTRAINT "failed_email_retry_has_due_time"
  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);
ALTER TABLE "EmailBatchOutbox" DROP CONSTRAINT IF EXISTS "failed_email_batch_retry_has_due_time";
ALTER TABLE "EmailBatchOutbox" ADD CONSTRAINT "failed_email_batch_retry_has_due_time"
  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);
ALTER TABLE "NotificationOutbox" DROP CONSTRAINT IF EXISTS "notification_outbox_retry_has_due_time";
ALTER TABLE "NotificationOutbox" ADD CONSTRAINT "notification_outbox_retry_has_due_time"
  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);
ALTER TABLE "WebhookOutbox" DROP CONSTRAINT IF EXISTS "outbound_webhook_retry_has_due_time";
ALTER TABLE "WebhookOutbox" ADD CONSTRAINT "outbound_webhook_retry_has_due_time"
  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);
ALTER TABLE "StreamRevocationOutbox" DROP CONSTRAINT IF EXISTS "stream_revocation_retry_has_due_time";
ALTER TABLE "StreamRevocationOutbox" ADD CONSTRAINT "stream_revocation_retry_has_due_time"
  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);
ALTER TABLE "VendorErasureOutbox" DROP CONSTRAINT IF EXISTS "vendor_erasure_retry_has_due_time";
ALTER TABLE "VendorErasureOutbox" ADD CONSTRAINT "vendor_erasure_retry_has_due_time"
  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS "ops_action_proposal_one_open_key"
  ON "OpsActionProposal" ("action", "targetKind", "targetId")
  WHERE "status" = 'PROPOSED';
ALTER TABLE "StreamRevocationOutbox" DROP CONSTRAINT IF EXISTS "stream_revocation_retry_owner";
ALTER TABLE "StreamRevocationOutbox" ADD CONSTRAINT "stream_revocation_retry_owner"
  CHECK (("kind" = 'ERASURE_REVOKE') = ("erasureRequestId" IS NOT NULL)
    AND ("erasureRequestId" IS NOT NULL OR "userId" IS NOT NULL)
    AND ("kind" = 'DM_REMOVE') = ("counterpartUserId" IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS "stream_revocation_retry_open_key"
  ON "StreamRevocationOutbox" ("kind", "planId", "userId")
  WHERE "erasureRequestId" IS NULL AND "status" <> 'SENT';
CREATE UNIQUE INDEX IF NOT EXISTS "admin_run_request_one_open_key"
  ON "AdminRunRequest" ("job")
  WHERE "status" IN ('REQUESTED', 'CLAIMED');
ALTER TABLE "AdminRunRequest" DROP CONSTRAINT IF EXISTS "admin_run_request_state";
ALTER TABLE "AdminRunRequest" ADD CONSTRAINT "admin_run_request_state"
  CHECK ("attempts" >= 0
    AND ("status" <> 'CLAIMED' OR "claimedAt" IS NOT NULL)
    AND ("status" NOT IN ('DONE', 'FAILED') OR "finishedAt" IS NOT NULL));
ALTER TABLE "MultipartUpload" DROP CONSTRAINT IF EXISTS "multipart_upload_target_check";
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "multipart_upload_target_check"
  CHECK ("sizeBytes" BETWEEN 1 AND 2147483648
    AND "partSizeBytes" >= 5242880
    AND (
      ("purpose" = 'SESSION_RECORDING' AND "occurrenceId" IS NOT NULL AND "recordingId" IS NOT NULL AND "productAssetId" IS NULL)
      OR ("purpose" = 'PRODUCT_ASSET' AND "productAssetId" IS NOT NULL AND "occurrenceId" IS NULL AND "recordingId" IS NULL)
    ));
CREATE UNIQUE INDEX IF NOT EXISTS "multipart_upload_one_live_per_occurrence"
  ON "MultipartUpload" ("occurrenceId")
  WHERE "status" IN ('OPEN', 'ASSEMBLED');
ALTER TABLE "MaintenanceRemediation" DROP CONSTRAINT IF EXISTS "maintenance_remediation_time_order";
ALTER TABLE "MaintenanceRemediation" ADD CONSTRAINT "maintenance_remediation_time_order"
  CHECK ("endsAt" > "startsAt");
ALTER TABLE "Announcement" DROP CONSTRAINT IF EXISTS "announcement_date_order";
ALTER TABLE "Announcement" ADD CONSTRAINT "announcement_date_order"
  CHECK ("startDate" IS NULL OR "endDate" IS NULL OR "endDate" > "startDate");
COMMIT;
