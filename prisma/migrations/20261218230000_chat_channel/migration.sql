-- One row per Stream chat channel that should exist, and an append-only table of dirty marks the
-- reconciler folds onto it. A statement-level trigger marks the appointment of every booking status
-- history row. Additive: nothing is dropped.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "ChatChannelKind" AS ENUM ('DIRECT', 'EVENT', 'PLAN_TEAM');

CREATE TYPE "ChatFrozenReason" AS ENUM ('DORMANT', 'EVENT_CANCELLED', 'ORG_DEACTIVATED', 'MEMBER_ERASED', 'MAINTENANCE');

CREATE TYPE "ChatDirtyScope" AS ENUM ('APPOINTMENT', 'WEBINAR_PLAN', 'CLASS_PLAN', 'ORGANIZATION', 'USER', 'CHANNEL');

CREATE TABLE "ChatChannel" (
    "id" UUID NOT NULL,
    "kind" "ChatChannelKind" NOT NULL,
    "streamChannelId" VARCHAR(64) NOT NULL,
    "webinarId" UUID,
    "classId" UUID,
    "webinarPlanId" UUID,
    "classPlanId" UUID,
    "userLowId" UUID,
    "userHighId" UUID,
    "organizationId" UUID,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "dirtyAt" TIMESTAMPTZ(3),
    "dueAt" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "reconciledAt" TIMESTAMPTZ(3),
    "streamCreatedAt" TIMESTAMPTZ(3),
    "lastSessionEndsAt" TIMESTAMPTZ(3),
    "frozenAt" TIMESTAMPTZ(3),
    "frozenReason" "ChatFrozenReason",
    "purgedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ChatChannel_pkey" PRIMARY KEY ("id"),
    -- Only the owner columns of the row's kind are set; a DIRECT pair is stored lower id first.
    CONSTRAINT "chat_channel_scope_matches_kind" CHECK (
      CASE "kind"
        WHEN 'DIRECT' THEN num_nonnulls("webinarId", "classId", "webinarPlanId", "classPlanId") = 0
          AND ("userLowId" IS NULL OR "userHighId" IS NULL OR "userLowId" < "userHighId")
        WHEN 'EVENT' THEN num_nonnulls("webinarId", "classId") <= 1
          AND num_nonnulls("webinarPlanId", "classPlanId", "userLowId", "userHighId") = 0
        WHEN 'PLAN_TEAM' THEN num_nonnulls("webinarPlanId", "classPlanId") <= 1
          AND num_nonnulls("webinarId", "classId", "userLowId", "userHighId") = 0
      END),
    CONSTRAINT "chat_channel_frozen_has_reason" CHECK (("frozenAt" IS NULL) = ("frozenReason" IS NULL)),
    CONSTRAINT "chat_channel_attempts_not_negative" CHECK ("attempts" >= 0)
);

CREATE TABLE "ChatChannelDirtyMark" (
    "id" UUID NOT NULL,
    "scope" "ChatDirtyScope" NOT NULL,
    "scopeId" UUID NOT NULL,
    "userId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatChannelDirtyMark_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ChatChannel" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatChannelDirtyMark" ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX "ChatChannel_streamChannelId_key" ON "ChatChannel"("streamChannelId");
CREATE UNIQUE INDEX "ChatChannel_webinarId_key" ON "ChatChannel"("webinarId");
CREATE UNIQUE INDEX "ChatChannel_classId_key" ON "ChatChannel"("classId");
CREATE UNIQUE INDEX "ChatChannel_webinarPlanId_key" ON "ChatChannel"("webinarPlanId");
CREATE UNIQUE INDEX "ChatChannel_classPlanId_key" ON "ChatChannel"("classPlanId");
CREATE INDEX "ChatChannel_dueAt_idx" ON "ChatChannel"("dueAt");
CREATE INDEX "ChatChannel_organizationId_kind_idx" ON "ChatChannel"("organizationId", "kind");
CREATE INDEX "ChatChannel_userLowId_idx" ON "ChatChannel"("userLowId");
CREATE INDEX "ChatChannel_userHighId_idx" ON "ChatChannel"("userHighId");

-- One direct message per pair and scope (a null organisation is the personal scope). An organisation
-- row whose organisation was hard-deleted keeps its `dmo-` id and leaves the index.
CREATE UNIQUE INDEX "chat_channel_one_per_pair_and_scope"
  ON "ChatChannel" ("userLowId", "userHighId", "organizationId") NULLS NOT DISTINCT
  WHERE "kind" = 'DIRECT' AND "userLowId" IS NOT NULL AND "userHighId" IS NOT NULL
    AND ("organizationId" IS NOT NULL OR "streamChannelId" NOT LIKE 'dmo-%');

ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_webinarId_fkey" FOREIGN KEY ("webinarId") REFERENCES "Webinar"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_classId_fkey" FOREIGN KEY ("classId") REFERENCES "Class"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_userLowId_fkey" FOREIGN KEY ("userLowId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_userHighId_fkey" FOREIGN KEY ("userHighId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatChannel" ADD CONSTRAINT "ChatChannel_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Every booking, seat and session transition writes a history row in its own transaction; one mark
-- per appointment of the statement tells the chat reconciler to look at that appointment's channels.
CREATE OR REPLACE FUNCTION chat_mark_dirty_from_booking_history() RETURNS trigger AS $$
BEGIN
  INSERT INTO "ChatChannelDirtyMark" ("id", "scope", "scopeId")
  SELECT uuidv7(), 'APPOINTMENT', s."appointmentId"
  FROM (SELECT DISTINCT "appointmentId" FROM new_rows WHERE "appointmentId" IS NOT NULL) s;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER chat_mark_dirty_from_booking_history
  AFTER INSERT ON "BookingStatusHistory"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION chat_mark_dirty_from_booking_history();

COMMIT;
