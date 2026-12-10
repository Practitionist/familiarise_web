-- Jobs, outbox, failed email, webhooks, admin runs, uploads, onboarding and video config.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "onboarding_drafts" DROP CONSTRAINT IF EXISTS "onboarding_draft_payload_size";
ALTER TABLE "onboarding_drafts" ADD CONSTRAINT "onboarding_draft_payload_size"
  CHECK (pg_column_size("payload") <= 65536);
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
  SET "processed" = false, "processedAt" = NULL
  WHERE "processed" AND "error" IS NOT NULL;

  UPDATE "WebhookEvent"
  SET "processedAt" = CASE WHEN "processed" THEN COALESCE("processedAt", "receivedAt") ELSE NULL END
  WHERE ("processed" IS TRUE) IS DISTINCT FROM ("processedAt" IS NOT NULL);

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'webhook_event_processed_error_exclusive'
  ) THEN
    ALTER TABLE "WebhookEvent" ADD CONSTRAINT "webhook_event_processed_error_exclusive"
      CHECK (NOT ("processed" AND "error" IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'webhook_event_processed_timestamp_consistent'
  ) THEN
    ALTER TABLE "WebhookEvent" ADD CONSTRAINT "webhook_event_processed_timestamp_consistent"
      CHECK (("processed" IS TRUE) IS NOT DISTINCT FROM ("processedAt" IS NOT NULL));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "WebhookEvent_unprocessed_provider_receivedAt_idx"
  ON "WebhookEvent" ("provider", "receivedAt")
  WHERE NOT "processed";
CREATE INDEX IF NOT EXISTS "FailedEmail_active_outbox_idx"
  ON "FailedEmail" ("nextRetryAt" ASC NULLS FIRST)
  WHERE "status" IN ('PENDING', 'RETRY');
CREATE INDEX IF NOT EXISTS "FailedEmail_sent_unscrubbed_updatedAt_idx"
  ON "FailedEmail" ("updatedAt")
  WHERE "status" = 'SENT' AND ("htmlBody" <> '' OR "textBody" IS NOT NULL);
CREATE INDEX IF NOT EXISTS "FailedEmailBatch_active_outbox_idx"
  ON "FailedEmailBatch" ("nextRetryAt" ASC NULLS FIRST)
  WHERE "status" IN ('PENDING', 'RETRY');
CREATE INDEX IF NOT EXISTS "NotificationOutbox_active_outbox_idx"
  ON "NotificationOutbox" ("nextRetryAt" ASC NULLS FIRST, "notBefore")
  WHERE "status" IN ('PENDING', 'RETRY');
CREATE UNIQUE INDEX IF NOT EXISTS "ops_action_proposal_one_open_key"
  ON "ops_action_proposals" ("action", "targetKind", "targetId")
  WHERE "status" = 'PROPOSED';
ALTER TABLE "StreamRevocationRetry" DROP CONSTRAINT IF EXISTS "stream_revocation_retry_owner";
ALTER TABLE "StreamRevocationRetry" ADD CONSTRAINT "stream_revocation_retry_owner"
  CHECK (("kind" = 'ERASURE_REVOKE') = ("erasureRequestId" IS NOT NULL)
    AND ("erasureRequestId" IS NOT NULL OR "userId" IS NOT NULL)
    AND ("kind" = 'DM_REMOVE') = ("counterpartUserId" IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS "stream_revocation_retry_open_key"
  ON "StreamRevocationRetry" ("kind", "planId", "userId")
  WHERE "erasureRequestId" IS NULL AND "status" <> 'SUCCEEDED';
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
COMMIT;
