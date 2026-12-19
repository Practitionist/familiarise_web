-- One row per provider account holds the refusal that stops every send until its deadline,
-- and the account's quota used and limit per window, from which lower mail tiers are held early.
-- The limit in force is Resend's usage read while it is current, else the one an admin set.
-- Admitted sign-in requests hold expiring slots on the same row, so room counts them.
-- A campaign recipient whose send may have been accepted too long ago to resend is UNCONFIRMED. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "EmailSendingStopReason" AS ENUM ('DAILY_QUOTA', 'MONTHLY_QUOTA', 'RATE_LIMIT');

ALTER TYPE "CampaignRecipientStatus" ADD VALUE 'UNCONFIRMED';

CREATE TABLE "EmailSendingStop" (
    "provider" TEXT NOT NULL,
    "reason" "EmailSendingStopReason",
    "refusal" TEXT,
    "refusedAt" TIMESTAMPTZ(3),
    "until" TIMESTAMPTZ(3),
    "trialUntil" TIMESTAMPTZ(3),
    "stopFromLimit" BOOLEAN NOT NULL DEFAULT false,
    "signInSlots" JSONB NOT NULL DEFAULT '{}',
    "alertedAt" TIMESTAMPTZ(3),
    "dailyUsed" INTEGER,
    "dailyLimit" INTEGER,
    "dailyResetsAt" TIMESTAMPTZ(3),
    "monthlyUsed" INTEGER,
    "monthlyLimit" INTEGER,
    "monthlyResetsAt" TIMESTAMPTZ(3),
    "dailyReadLimit" INTEGER,
    "monthlyReadLimit" INTEGER,
    "dailyPlanLimit" INTEGER,
    "monthlyPlanLimit" INTEGER,
    "limitsFromRead" BOOLEAN NOT NULL DEFAULT false,
    "planLimitSetAt" TIMESTAMPTZ(3),
    "planLimitOpsActionId" UUID,
    "usageReadAt" TIMESTAMPTZ(3),
    "dailyLineAlertedFor" TIMESTAMPTZ(3),
    "monthlyLineAlertedFor" TIMESTAMPTZ(3),
    "reserveAlertedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmailSendingStop_pkey" PRIMARY KEY ("provider")
);

ALTER TABLE "EmailSendingStop" ENABLE ROW LEVEL SECURITY;

COMMIT;
