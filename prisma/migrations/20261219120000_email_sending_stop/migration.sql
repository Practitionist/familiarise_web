-- One row per provider account holds the refusal that stops every send until its deadline.
-- A campaign recipient whose send may have been accepted too long ago to resend is UNCONFIRMED. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "EmailSendingStopReason" AS ENUM ('DAILY_QUOTA', 'MONTHLY_QUOTA', 'RATE_LIMIT');

ALTER TYPE "CampaignRecipientStatus" ADD VALUE 'UNCONFIRMED';

CREATE TABLE "EmailSendingStop" (
    "provider" TEXT NOT NULL,
    "reason" "EmailSendingStopReason" NOT NULL,
    "refusal" TEXT NOT NULL,
    "refusedAt" TIMESTAMPTZ(3) NOT NULL,
    "until" TIMESTAMPTZ(3) NOT NULL,
    "trialUntil" TIMESTAMPTZ(3),
    "alertedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmailSendingStop_pkey" PRIMARY KEY ("provider")
);

ALTER TABLE "EmailSendingStop" ENABLE ROW LEVEL SECURITY;

COMMIT;
