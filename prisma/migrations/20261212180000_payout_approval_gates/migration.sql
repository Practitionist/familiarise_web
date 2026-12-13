-- Records which risk gate held an expert payout for a person, who let one go over the day's caps, when its
-- send was admitted under them and when a gateway request started on either rail; adds a per-expert payout
-- pause and the one-row payout controls. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "PayoutHoldGate" AS ENUM ('FIRST_PAYOUT', 'ACCOUNT_CHANGED', 'ABOVE_AUTO_LIMIT', 'THREE_TIMES_LARGEST', 'ABOVE_PAYOUT_CAP');

ALTER TABLE "ExpertPayout" ADD COLUMN "holdGates" "PayoutHoldGate"[] DEFAULT ARRAY[]::"PayoutHoldGate"[],
ADD COLUMN "dailyCapBypassedAt" TIMESTAMPTZ(3),
ADD COLUMN "dailyCapBypassedBy" TEXT,
ADD COLUMN "dailyCapAdmittedAt" TIMESTAMPTZ(3),
ADD COLUMN "sendStartedAt" TIMESTAMPTZ(3);

-- When the latest gateway request of an organisation payout started, marked after the brakes are read.
ALTER TABLE "OrganizationPayout" ADD COLUMN "sendStartedAt" TIMESTAMPTZ(3);

-- A payout a gate held is approved only by a person; automatic approval needs a recorded, empty gate list.
-- Added NOT VALID here and validated in the next folder.
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_held_never_auto_approved"
  CHECK ("approvedBy" IS DISTINCT FROM 'SYSTEM_AUTO_APPROVE' OR ("holdGates" IS NOT NULL AND cardinality("holdGates") = 0)) NOT VALID;

-- A bypass of the daily caps names who made it.
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_daily_cap_bypass_recorded"
  CHECK (("dailyCapBypassedAt" IS NULL) = ("dailyCapBypassedBy" IS NULL)) NOT VALID;

ALTER TABLE "ExpertProfile" ADD COLUMN "payoutsPausedAt" TIMESTAMPTZ(3);

CREATE TABLE "PlatformPayoutConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "payoutsStopped" BOOLEAN NOT NULL,
    "autoApproveLimitPaise" BIGINT NOT NULL,
    "perPayoutCapPaise" BIGINT,
    "platformDailyCapPaise" BIGINT,
    "expertDailyCapPaise" BIGINT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformPayoutConfig_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "platform_payout_config_singleton" CHECK ("id" = 'singleton'),
    -- A cap, when set, is never below the 250-rupee payout minimum; the automatic limit fits under the
    -- per-payout cap, and each daily cap holds at least one full payout.
    CONSTRAINT "platform_payout_config_amounts" CHECK (
      "autoApproveLimitPaise" >= 0
      AND ("perPayoutCapPaise" IS NULL OR "perPayoutCapPaise" >= 25000)
      AND ("platformDailyCapPaise" IS NULL OR "platformDailyCapPaise" >= 25000)
      AND ("expertDailyCapPaise" IS NULL OR "expertDailyCapPaise" >= 25000)
      AND ("perPayoutCapPaise" IS NULL OR "autoApproveLimitPaise" <= "perPayoutCapPaise")
      AND ("perPayoutCapPaise" IS NULL OR "platformDailyCapPaise" IS NULL OR "platformDailyCapPaise" >= "perPayoutCapPaise")
      AND ("perPayoutCapPaise" IS NULL OR "expertDailyCapPaise" IS NULL OR "expertDailyCapPaise" >= "perPayoutCapPaise"))
);

ALTER TABLE "PlatformPayoutConfig" ENABLE ROW LEVEL SECURITY;

COMMIT;
