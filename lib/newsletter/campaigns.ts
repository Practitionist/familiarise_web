/**
 * Newsletter campaigns: an admin's send records one `Campaign` with a
 * `CampaignRecipient` row per member and returns; the email job sends it
 * (`lib/newsletter/campaign-send.ts`). One message is one campaign, so a
 * warm-up and the full send that follows it never mail a member twice.
 */

import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { heldRecipientDomain } from "@/lib/email/delivery-guard";
import { findSuppressed } from "@/lib/email/suppression";
import { newId } from "@/lib/ids/new-id";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { compareStringsByCodeUnit } from "@/lib/stream/config-fingerprint";
import {
  broadcastAudienceSchema,
  type BroadcastAudience,
} from "./broadcast-audience";
import {
  listSendableMailingListMembers,
  withLiveMarketingConsent,
} from "./service";

/** The email type of every campaign message; its outbox row id is the recipient's id. */
export const CAMPAIGN_EMAIL_TYPE = "NEWSLETTER_BROADCAST";

/** The `EmailOutbox.entityRef` of a campaign's messages. */
export const CAMPAIGN_REF_PREFIX = "campaign:";
export const campaignRef = (campaignId: string) =>
  `${CAMPAIGN_REF_PREFIX}${campaignId}`;

/** One message's identity: the same subject and bodies are the same campaign. */
export function campaignContentKey(
  subject: string,
  htmlBody: string,
  textBody = "",
): string {
  return createHash("sha256")
    .update(JSON.stringify([subject, htmlBody, textBody]))
    .digest("hex")
    .slice(0, 32);
}

/** The audience with its lists sorted, so the same filters compare equal. */
function audienceKey(audience: BroadcastAudience): string {
  return JSON.stringify([
    [...new Set(audience.sources ?? [])].sort(compareStringsByCodeUnit),
    [...new Set(audience.tags ?? [])].sort(compareStringsByCodeUnit),
    audience.role ?? null,
  ]);
}

export type AudienceCounts = {
  matching: number;
  skippedNoConsent: number;
  skippedSuppressed: number;
  skippedHeld: number;
};

/**
 * The members a send may go to now, after the consent ledger, suppression and
 * the pre-launch hold, in the given order; a campaign's own recipients are left out.
 */
export async function screenAudience(
  db: PrismaLike,
  audience: BroadcastAudience,
  order: "stable" | "recentFirst",
  excludeCampaignId?: string,
): Promise<AudienceCounts & { members: { id: string; email: string }[] }> {
  const subscribed = await listSendableMailingListMembers(audience, order, {
    db,
    excludeCampaignId,
  });
  // A SUBSCRIBED row is mailable only while its MARKETING_COMMS artifact is live.
  const consenting = await withLiveMarketingConsent(subscribed, new Date(), db);
  // A bounced or complaining address stays SUBSCRIBED only until the webhook settles it.
  const suppressed = await findSuppressed(
    consenting.map((m) => m.email),
    db,
  );
  const unsuppressed = consenting.filter((m) => !suppressed.has(m.email));
  const members = unsuppressed.filter(
    (m) => heldRecipientDomain(m.email) === null,
  );
  const skippedHeld = unsuppressed.length - members.length;
  if (skippedHeld > 0) {
    console.info("[email] held pre-launch", {
      event: "email.held_pre_launch",
      emailType: CAMPAIGN_EMAIL_TYPE,
      held: skippedHeld,
    });
  }
  return {
    members: members.map(({ id, email }) => ({ id, email })),
    matching: subscribed.length,
    skippedNoConsent: subscribed.length - consenting.length,
    skippedSuppressed: consenting.length - unsuppressed.length,
    skippedHeld,
  };
}

export interface CampaignStep {
  mode: "warmup" | "all";
  /** A warm-up's size: the N sendable members who confirmed most recently. */
  limit?: number;
  audience: BroadcastAudience;
  subject: string;
  htmlBody: string;
  textBody?: string;
  actorUserId: string;
  now: Date;
}

/** The screened audience's counts; `sendable` is before a warm-up takes its N. */
type StepCounts = AudienceCounts & { sendable: number };

export type RecordCampaignResult =
  | {
      outcome: "QUEUED";
      campaignId: string;
      queued: number;
      counts: StepCounts;
    }
  | { outcome: "AUDIENCE_CHANGED"; campaignId: string }
  /** A warm-up for a campaign that already has recipients adds nobody. */
  | { outcome: "ALREADY_WARMED_UP"; campaignId: string; alreadyQueued: number }
  | { outcome: "NO_RECIPIENTS"; campaignId: string; counts: StepCounts };

const INSERT_CHUNK = 1_000;

/**
 * Records one step of a campaign inside `tx`. The upsert locks the campaign
 * row, so the job's finishing check waits for these recipients; a step that
 * adds members to a finished campaign reopens it.
 */
export async function recordCampaign(
  tx: Tx,
  step: CampaignStep,
): Promise<RecordCampaignResult> {
  const campaign = await tx.campaign.upsert({
    where: {
      contentKey: campaignContentKey(
        step.subject,
        step.htmlBody,
        step.textBody,
      ),
    },
    create: {
      id: newId(),
      contentKey: campaignContentKey(
        step.subject,
        step.htmlBody,
        step.textBody,
      ),
      subject: step.subject,
      htmlBody: step.htmlBody,
      textBody: step.textBody ?? null,
      audience: step.audience as Prisma.InputJsonObject,
      scheduledAt: step.now,
      createdById: step.actorUserId,
    },
    update: { updatedAt: step.now },
    select: { id: true, audience: true },
  });
  const stored = broadcastAudienceSchema.safeParse(campaign.audience);
  if (
    !stored.success ||
    audienceKey(stored.data) !== audienceKey(step.audience)
  ) {
    return { outcome: "AUDIENCE_CHANGED", campaignId: campaign.id };
  }
  // A campaign has one warm-up, its first step, so a repeated request cannot grow it.
  if (step.mode === "warmup") {
    const alreadyQueued = await tx.campaignRecipient.count({
      where: { campaignId: campaign.id },
    });
    if (alreadyQueued > 0) {
      return {
        outcome: "ALREADY_WARMED_UP",
        campaignId: campaign.id,
        alreadyQueued,
      };
    }
  }

  const { members, ...screened } = await screenAudience(
    tx,
    step.audience,
    step.mode === "warmup" ? "recentFirst" : "stable",
    campaign.id,
  );
  const counts = { ...screened, sendable: members.length };
  const chosen =
    step.mode === "warmup" ? members.slice(0, step.limit) : members;
  if (chosen.length === 0) {
    return { outcome: "NO_RECIPIENTS", campaignId: campaign.id, counts };
  }

  await tx.campaign.updateMany({
    where: { id: campaign.id, status: "FINISHED" },
    data: { status: "SENDING", finishedAt: null },
  });
  let queued = 0;
  for (let i = 0; i < chosen.length; i += INSERT_CHUNK) {
    const { count } = await tx.campaignRecipient.createMany({
      data: chosen.slice(i, i + INSERT_CHUNK).map((member) => ({
        id: newId(),
        campaignId: campaign.id,
        memberId: member.id,
        email: member.email,
      })),
      skipDuplicates: true,
    });
    queued += count;
  }
  return { outcome: "QUEUED", campaignId: campaign.id, queued, counts };
}

export interface CampaignSummary {
  id: string;
  subject: string;
  status: "SENDING" | "FINISHED";
  createdAt: Date;
  finishedAt: Date | null;
  queued: number;
  sent: number;
  failed: number;
  /** Sent, perhaps, too long ago to resend safely: staff check delivery. */
  unconfirmed: number;
  skipped: { reason: string; count: number }[];
}

const RECENT_CAMPAIGNS = 10;

/** The latest campaigns with their recipients counted by status, and skips by reason. */
export async function listRecentCampaigns(): Promise<CampaignSummary[]> {
  const campaigns = await prisma.campaign.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: RECENT_CAMPAIGNS,
    select: {
      id: true,
      subject: true,
      status: true,
      createdAt: true,
      finishedAt: true,
    },
  });
  if (campaigns.length === 0) return [];
  const groups = await prisma.campaignRecipient.groupBy({
    by: ["campaignId", "status", "skipReason"],
    where: { campaignId: { in: campaigns.map((c) => c.id) } },
    _count: { _all: true },
  });
  return campaigns.map((campaign) => {
    const own = groups.filter((g) => g.campaignId === campaign.id);
    const total = (...statuses: string[]) =>
      own
        .filter((g) => statuses.includes(g.status))
        .reduce((sum, g) => sum + g._count._all, 0);
    return {
      ...campaign,
      queued: total("QUEUED", "STAGED"),
      sent: total("SENT"),
      failed: total("FAILED"),
      unconfirmed: total("UNCONFIRMED"),
      skipped: own
        .filter((g) => g.status === "SKIPPED")
        .map((g) => ({ reason: g.skipReason ?? "", count: g._count._all })),
    };
  });
}
