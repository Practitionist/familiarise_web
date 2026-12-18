/**
 * The campaign step of the `drain-email-outbox` job. Each run claims queued
 * recipients of the due campaigns, rechecks each member's subscription,
 * consent, suppression and the pre-launch hold, and turns a sendable one into
 * an `EmailOutbox` row keyed by its own id in the same transaction as its
 * QUEUED -> STAGED compare-and-set; the inline attempt or the relay sends that
 * row under one idempotency key. A crash after the commit leaves the row to
 * the relay, and a re-run never stages it again. While mail is held for the
 * sending quota no recipient is claimed, and a quota refusal holds the rest.
 */

import * as Sentry from "@sentry/nextjs";
import type {
  EmailSuppressionReason,
  NewsletterMailingListMemberStatus,
  Prisma,
} from "@prisma/client";
import { EMAIL_BUDGET_MS, SEND_GAP_MS } from "@/lib/email/config";
import {
  isQuotaClass,
  quotaRetryAt,
  type QuotaClass,
} from "@/lib/email/classify";
import { attempt, getResendClient, stage } from "@/lib/email/deliver";
import {
  HELD_PRE_LAUNCH,
  heldRecipientDomain,
  logHeld,
} from "@/lib/email/delivery-guard";
import {
  deferDueMail,
  mailHeldForQuota,
  quotaHoldNotice,
  type HeldMailReader,
} from "@/lib/email/quota-hold";
import { reportSendFailures, type SendFailure } from "@/lib/email/send-report";
import { findSuppressed, normaliseEmail } from "@/lib/email/suppression";
import { postOpsChat } from "@/lib/observability/ops-chat";
import prisma from "@/lib/prisma";
import { UNSETTLED } from "@/lib/retry/provider-window";
import { campaignMessage, type CampaignContent } from "./campaign-message";
import {
  CAMPAIGN_EMAIL_TYPE,
  CAMPAIGN_REF_PREFIX,
  campaignRef,
} from "./campaigns";
import { withLiveMarketingConsent } from "./service";

/** No send starts this long after the run began, so the last one ends inside the ticker's 20 s timeout. */
const SEND_START_BUDGET_MS = 12_000;
const CLAIM_SIZE = 25;
const MAX_CAMPAIGNS = 3;

/** The relay's refusal of a campaign message whose member left the list after it was staged. */
export const CONSENT_WITHDRAWN = "policy:newsletter_consent_withdrawn";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Why a queued recipient is not mailed now; null means send. */
export function campaignSkipReason(input: {
  email: string;
  memberStatus: NewsletterMailingListMemberStatus;
  consentLive: boolean;
  suppression: EmailSuppressionReason | undefined;
}): string | null {
  if (input.memberStatus !== "SUBSCRIBED") {
    return `not_subscribed:${input.memberStatus}`;
  }
  if (!input.consentLive) return "no_marketing_consent";
  if (input.suppression) return `suppressed:${input.suppression}`;
  const heldDomain = heldRecipientDomain(input.email);
  if (heldDomain) {
    logHeld(CAMPAIGN_EMAIL_TYPE, heldDomain);
    return HELD_PRE_LAUNCH;
  }
  return null;
}

const MEMBER_SELECT = {
  status: true,
  userId: true,
  consentSubjectId: true,
} as const;

interface Claimed {
  id: string;
  email: string;
  member: {
    status: NewsletterMailingListMemberStatus;
    userId: string | null;
    consentSubjectId: string | null;
  };
}

/** Every claimed recipient's skip reason, from one consent read and one suppression read. */
async function skipReasons(
  claimed: Claimed[],
  now: Date,
): Promise<Map<string, string | null>> {
  const consenting = await withLiveMarketingConsent(
    claimed.map((c) => ({ id: c.id, ...c.member })),
    now,
  );
  const live = new Set(consenting.map((c) => c.id));
  const suppressed = await findSuppressed(claimed.map((c) => c.email));
  return new Map(
    claimed.map((c) => [
      c.id,
      campaignSkipReason({
        email: c.email,
        memberStatus: c.member.status,
        consentLive: live.has(c.id),
        suppression: suppressed.get(normaliseEmail(c.email)),
      }),
    ]),
  );
}

/**
 * The recheck before every send of a campaign message, inline or by the relay:
 * the member must still be subscribed with a live consent. Null for any other message.
 */
export async function campaignSendRefusal(
  row: { id: string; entityRef: string | null },
  now: Date,
): Promise<string | null> {
  if (!row.entityRef?.startsWith(CAMPAIGN_REF_PREFIX)) return null;
  const recipient = await prisma.campaignRecipient.findUnique({
    where: { id: row.id },
    select: { member: { select: MEMBER_SELECT } },
  });
  if (recipient?.member.status !== "SUBSCRIBED") return CONSENT_WITHDRAWN;
  const live = await withLiveMarketingConsent([recipient.member], now);
  return live.length > 0 ? null : CONSENT_WITHDRAWN;
}

/** The reads the campaign's idle probe makes; the Prisma client satisfies it. */
export interface CampaignWorkReader extends HeldMailReader {
  campaign: {
    findFirst(args: {
      where: Prisma.CampaignWhereInput;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/** Ticker idle probe: a campaign is due, and no mail is held for the sending quota. */
export async function hasCampaignWork(
  db: CampaignWorkReader,
  now: Date,
): Promise<boolean> {
  const due = await db.campaign.findFirst({
    where: { status: "SENDING", scheduledAt: { lte: now } },
    select: { id: true },
  });
  return due !== null && !(await mailHeldForQuota(db));
}

export interface CampaignTickResult {
  campaigns: number;
  staged: number;
  sent: number;
  skipped: number;
  finished: number;
  /** Outbox rows a quota refusal held until the reset, the refused one included. */
  held: number;
  /** Set when a quota or rate refusal ended the run's sending. */
  stoppedBy: QuotaClass | "rate_limited" | null;
  errors: string[];
}

interface Run {
  outOfTime: () => boolean;
  result: CampaignTickResult;
  failures: SendFailure[];
}

async function skip(id: string, reason: string): Promise<boolean> {
  const { count } = await prisma.campaignRecipient.updateMany({
    where: { id, status: "QUEUED" },
    data: { status: "SKIPPED", skipReason: reason },
  });
  return count > 0;
}

/**
 * Claims, stages and attempts one recipient; a recipient another run claimed
 * first is left to it. Every consent withdrawal moves the member row off
 * SUBSCRIBED in its own transaction, so the member row is read again here,
 * locked against a withdrawal in flight, right before staging.
 */
async function sendOne(
  campaignId: string,
  content: CampaignContent,
  recipient: Claimed,
  run: Run,
): Promise<void> {
  const message = campaignMessage(recipient.email, content);
  const outcome = await prisma.$transaction(async (tx) => {
    const [member] = await tx.$queryRaw<{ status: string }[]>`
      SELECT m."status" FROM "CampaignRecipient" AS r
        JOIN "NewsletterMailingListMember" AS m ON m."id" = r."memberId"
       WHERE r."id" = ${recipient.id}
         FOR SHARE OF m`;
    if (!member) return null;
    if (member.status !== "SUBSCRIBED") {
      const { count } = await tx.campaignRecipient.updateMany({
        where: { id: recipient.id, status: "QUEUED" },
        data: {
          status: "SKIPPED",
          skipReason: `not_subscribed:${member.status}`,
        },
      });
      return count > 0 ? ("skipped" as const) : null;
    }
    const { count } = await tx.campaignRecipient.updateMany({
      where: { id: recipient.id, status: "QUEUED" },
      data: { status: "STAGED" },
    });
    if (count === 0) return null;
    return stage(message, CAMPAIGN_EMAIL_TYPE, {
      tx,
      entityRef: campaignRef(campaignId),
      id: recipient.id,
    });
  });
  if (outcome === "skipped") run.result.skipped += 1;
  if (!outcome || outcome === "skipped") return;
  const staged = outcome;
  run.result.staged += 1;
  // The relay's own check: a withdrawal that committed after staging stops this send too.
  const refusal = await campaignSendRefusal(
    { id: staged.id, entityRef: campaignRef(campaignId) },
    new Date(),
  );
  if (refusal) {
    await prisma.emailOutbox.updateMany({
      where: { id: staged.id, status: UNSETTLED },
      data: { status: "DEAD_LETTER", lastError: refusal },
    });
    run.result.skipped += 1;
    return;
  }
  const sent = await attempt(staged, message, CAMPAIGN_EMAIL_TYPE, {
    budgetMs: EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER,
  });
  if (sent.success) run.result.sent += 1;
  else if (sent.failure) await noteFailure(staged.id, sent.failure, run);
}

/** A quota or rate refusal answers every later send the same way, so it ends the run's sending. */
async function noteFailure(
  id: string,
  failure: SendFailure,
  run: Run,
): Promise<void> {
  run.failures.push(failure);
  const { kind } = failure;
  if (kind === "rate_limited" || isQuotaClass(kind))
    run.result.stoppedBy = kind;
  if (!isQuotaClass(kind)) return;
  // The relay's hold: this row waits for the reset with no attempt spent, and so does all due mail.
  const refusedAt = new Date();
  const until = quotaRetryAt(kind, refusedAt);
  const own = await prisma.emailOutbox.updateMany({
    where: { id, status: UNSETTLED },
    data: { status: "RETRY", nextRetryAt: until },
  });
  run.result.held += own.count + (await deferDueMail(prisma, kind, refusedAt));
  await postOpsChat(quotaHoldNotice(run.result.held, until));
}

/** Sends or skips one claimed batch, paced; false when the run's time ran out part-way. */
async function sendBatch(
  campaign: CampaignContent & { id: string },
  claimed: Claimed[],
  run: Run,
  pace: { started: boolean },
): Promise<boolean> {
  const reasons = await skipReasons(claimed, new Date());
  for (const recipient of claimed) {
    if (run.outOfTime()) return false;
    const reason = reasons.get(recipient.id);
    if (reason) {
      if (await skip(recipient.id, reason)) run.result.skipped += 1;
      continue;
    }
    if (pace.started) await sleep(SEND_GAP_MS);
    pace.started = true;
    await sendOne(campaign.id, campaign, recipient, run);
  }
  return true;
}

async function sendQueued(
  campaign: CampaignContent & { id: string },
  run: Run,
): Promise<void> {
  const pace = { started: false };
  while (!run.outOfTime()) {
    const claimed = await prisma.campaignRecipient.findMany({
      where: { campaignId: campaign.id, status: "QUEUED" },
      orderBy: { id: "asc" },
      take: CLAIM_SIZE,
      select: { id: true, email: true, member: { select: MEMBER_SELECT } },
    });
    if (claimed.length === 0) return;
    if (!(await sendBatch(campaign, claimed, run, pace))) return;
  }
}

/** Copies each settled outbox row's outcome onto its recipient: sent, an expected refusal, or failed. */
async function settleStaged(campaignId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "CampaignRecipient" AS r
    SET "status" = CASE
          WHEN o."status" = 'SENT' THEN 'SENT'::"CampaignRecipientStatus"
          WHEN o."lastError" LIKE 'policy:%' OR o."lastError" LIKE 'suppressed:%' OR o."lastError" = ${HELD_PRE_LAUNCH}
            THEN 'SKIPPED'::"CampaignRecipientStatus"
          ELSE 'FAILED'::"CampaignRecipientStatus"
        END,
        "skipReason" = CASE
          WHEN o."status" <> 'SENT' AND (o."lastError" LIKE 'policy:%' OR o."lastError" LIKE 'suppressed:%' OR o."lastError" = ${HELD_PRE_LAUNCH})
            THEN o."lastError"
        END,
        "providerMessageId" = o."resendId",
        "updatedAt" = CURRENT_TIMESTAMP
    FROM "EmailOutbox" AS o
    WHERE o."id" = r."id"
      AND r."campaignId" = ${campaignId}
      AND r."status" = 'STAGED'
      AND o."status" IN ('SENT', 'DEAD_LETTER')`;
}

/**
 * Marks the campaign finished once no recipient is queued or staged. The row
 * lock makes a concurrent step that adds recipients either wait for this or
 * reopen the campaign after it.
 */
async function finishIfDone(campaignId: string): Promise<boolean> {
  const open: Prisma.CampaignRecipientWhereInput = {
    campaignId,
    status: { in: ["QUEUED", "STAGED"] },
  };
  if ((await prisma.campaignRecipient.count({ where: open })) > 0) return false;
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const locked = await tx.campaign.updateMany({
      where: { id: campaignId, status: "SENDING" },
      data: { updatedAt: now },
    });
    if (locked.count === 0) return false;
    if ((await tx.campaignRecipient.count({ where: open })) > 0) return false;
    await tx.campaign.updateMany({
      where: { id: campaignId, status: "SENDING" },
      data: { status: "FINISHED", finishedAt: now },
    });
    return true;
  });
}

/** One run of the campaign step; failures are counted and reported to Sentry once. */
export async function runCampaignTick(
  opts: { signal?: AbortSignal; startedAt?: number } = {},
): Promise<CampaignTickResult> {
  const startedAt = opts.startedAt ?? Date.now();
  const run: Run = {
    outOfTime: () =>
      run.result.stoppedBy !== null ||
      opts.signal?.aborted === true ||
      Date.now() - startedAt > SEND_START_BUDGET_MS,
    result: {
      campaigns: 0,
      staged: 0,
      sent: 0,
      skipped: 0,
      finished: 0,
      held: 0,
      stoppedBy: null,
      errors: [],
    },
    failures: [],
  };
  // Without a key every attempt would fail, so nothing is staged until there is one.
  if (!getResendClient()) {
    run.result.errors.push("RESEND_API_KEY not configured; no campaign sent");
    return run.result;
  }
  const due = await prisma.campaign.findMany({
    where: { status: "SENDING", scheduledAt: { lte: new Date() } },
    orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
    take: MAX_CAMPAIGNS,
    select: { id: true, subject: true, htmlBody: true, textBody: true },
  });
  // Held mail goes first after the reset; until then this run only copies outcomes.
  const held = due.length > 0 && (await mailHeldForQuota(prisma));
  const failures: string[] = [];
  for (const campaign of due) {
    if (run.outOfTime()) break;
    run.result.campaigns += 1;
    try {
      if (!held) await sendQueued(campaign, run);
      await settleStaged(campaign.id);
      if (await finishIfDone(campaign.id)) run.result.finished += 1;
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) {
    run.result.errors.push(
      `${failures.length} campaign(s) stopped this run: ${failures.at(-1)}`,
    );
    Sentry.captureMessage("newsletter campaign step failed", {
      level: "error",
      tags: { subsystem: "newsletter" },
      extra: { campaigns: failures.length, lastError: failures.at(-1) },
    });
  }
  reportSendFailures(CAMPAIGN_EMAIL_TYPE, run.failures);
  return run.result;
}
