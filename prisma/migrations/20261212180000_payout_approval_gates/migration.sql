-- Records which risk gate held an expert payout for a person and who let one go over the day's caps,
-- adds a per-expert payout pause and the one-row payout controls. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "PayoutHoldGate" AS ENUM ('FIRST_PAYOUT', 'ACCOUNT_CHANGED', 'ABOVE_AUTO_LIMIT', 'THREE_TIMES_LARGEST', 'ABOVE_PAYOUT_CAP');

ALTER TABLE "ExpertPayout" ADD COLUMN "holdGates" "PayoutHoldGate"[] DEFAULT ARRAY[]::"PayoutHoldGate"[],
ADD COLUMN "dailyCapBypassedAt" TIMESTAMPTZ(3),
ADD COLUMN "dailyCapBypassedBy" TEXT;

-- The column adds above already hold this table's lock, so the checks and the index scan it under that lock.
-- A payout a gate held is approved only by a person.
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_held_never_auto_approved"
  CHECK (cardinality("holdGates") = 0 OR "approvedBy" IS DISTINCT FROM 'SYSTEM_AUTO_APPROVE');

-- A bypass of the daily caps names who made it.
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "expert_payout_daily_cap_bypass_recorded"
  CHECK (("dailyCapBypassedAt" IS NULL) = ("dailyCapBypassedBy" IS NULL));

-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "ExpertPayout_tdsDeductedAt_idx" ON "ExpertPayout"("tdsDeductedAt");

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
