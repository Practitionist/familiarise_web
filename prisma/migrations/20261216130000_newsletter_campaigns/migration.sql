-- A newsletter message is one Campaign with one CampaignRecipient row per member, sent by the email job.
-- A pending signup records when its confirmation was mailed, for the signup cooldown. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "CampaignStatus" AS ENUM ('SENDING', 'FINISHED');

CREATE TYPE "CampaignRecipientStatus" AS ENUM ('QUEUED', 'STAGED', 'SENT', 'SKIPPED', 'FAILED');

ALTER TABLE "NewsletterMailingListMember" ADD COLUMN "confirmationSentAt" TIMESTAMPTZ(3);

CREATE TABLE "Campaign" (
    "id" UUID NOT NULL,
    "contentKey" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "htmlBody" TEXT NOT NULL,
    "textBody" TEXT,
    "audience" JSONB NOT NULL,
    "scheduledAt" TIMESTAMPTZ(3) NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'SENDING',
    "finishedAt" TIMESTAMPTZ(3),
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Campaign" ENABLE ROW LEVEL SECURITY;

CREATE TABLE "CampaignRecipient" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "memberId" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "status" "CampaignRecipientStatus" NOT NULL DEFAULT 'QUEUED',
    "skipReason" TEXT,
    "providerMessageId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CampaignRecipient_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    -- Erasure deletes the member row, and with it the address this row holds.
    CONSTRAINT "CampaignRecipient_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "NewsletterMailingListMember"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "CampaignRecipient" ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX "Campaign_contentKey_key" ON "Campaign"("contentKey");

CREATE INDEX "Campaign_status_scheduledAt_idx" ON "Campaign"("status", "scheduledAt");

-- One copy of a campaign per member.
CREATE UNIQUE INDEX "CampaignRecipient_campaignId_memberId_key" ON "CampaignRecipient"("campaignId", "memberId");

CREATE INDEX "CampaignRecipient_campaignId_status_idx" ON "CampaignRecipient"("campaignId", "status");

CREATE INDEX "CampaignRecipient_memberId_idx" ON "CampaignRecipient"("memberId");

-- Retention looks up the few STAGED rows across campaigns.
CREATE INDEX "CampaignRecipient_status_idx" ON "CampaignRecipient"("status");

COMMIT;
