/**
 * The campaign step of the `drain-email-outbox` job. Each run claims queued
 * recipients of the due campaigns, rechecks each member's subscription,
 * consent, suppression and the pre-launch hold, and turns a sendable one into
 * an `EmailOutbox` row keyed by its own id in the same transaction as its
 * QUEUED -> STAGED compare-and-set; the inline attempt or the relay sends that
 * row under one idempotency key. A crash after the commit leaves the row to
 * the relay, and a re-run never stages it again. While the account's sending
 * is stopped, campaign mail is past its reserve line, or a relay that had time
 * to spare left due mail, no recipient is claimed.
 */

import type {
  EmailSuppressionReason,
  NewsletterMailingListMemberStatus,
  Prisma,
} from "@prisma/client";
import { EMAIL_BUDGET_MS, SEND_GAP_MS } from "@/lib/email/config";
import { isStopClass } from "@/lib/email/classify";
import { attempt, getResendClient, stage } from "@/lib/email/deliver";
import {
  HELD_PRE_LAUNCH,
  heldRecipientDomain,
  logHeld,
} from "@/lib/email/delivery-guard";
import {
  createRunReport,
  type RunReport,
  type SendFailure,
} from "@/lib/email/send-report";
import {
  EmailSendingStoppedError,
  mayProbeMonth,
  readSendingState,
  reserveCloses,
  stopActive,
  stopOf,
  stoppedByOf,
  usageOf,
  type StoppedBy,
} from "@/lib/email/sending-stop";
import { tierHold } from "@/lib/email/mail-tier";
import { EmailReservedError } from "@/lib/email/sending-quota";
import { IDEMPOTENCY_MISMATCH } from "@/lib/email/replay-policy";
import { findSuppressed, normaliseEmail } from "@/lib/email/suppression";
import prisma from "@/lib/prisma";
import {
  PROVIDER_WINDOW_EXPIRED,
  UNSETTLED,
} from "@/lib/retry/provider-window";
import { campaignMessage, type CampaignContent } from "./campaign-message";
import {
  CAMPAIGN_EMAIL_TYPE,
  CAMPAIGN_REF_PREFIX,
  campaignRef,
} from "./campaign-ref";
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
    relationLoadStrategy: "join",
    where: { id: row.id },
    select: { member: { select: MEMBER_SELECT } },
  });
  if (recipient?.member.status !== "SUBSCRIBED") return CONSENT_WITHDRAWN;
  const live = await withLiveMarketingConsent([recipient.member], now);
  return live.length > 0 ? null : CONSENT_WITHDRAWN;
}

/** The read the campaign's idle probe makes; the Prisma client satisfies it. */
export interface CampaignWorkReader {
  campaign: {
    findFirst(args: {
      where: Prisma.CampaignWhereInput;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/** Ticker idle probe: a campaign is due; the job's probe reads the sending stop first. */
export async function hasCampaignWork(
  db: CampaignWorkReader,
  now: Date,
): Promise<boolean> {
  const due = await db.campaign.findFirst({
    where: { status: "SENDING", scheduledAt: { lte: now } },
    select: { id: true },
  });
  return due !== null;
}

export interface CampaignTickResult {
  campaigns: number;
  staged: number;
  sent: number;
  skipped: number;
  finished: number;
  /** Set when the account's sending is stopped; the run claims nobody more. */
  stoppedBy: StoppedBy | null;
  /** Set when campaign mail is past its reserve line; the run claims nobody more. */
  reserved: boolean;
  errors: string[];
}

interface Run {
  outOfTime: () => boolean;
  /** The run's lease: once it aborts no provider call starts. */
  signal?: AbortSignal;
  result: CampaignTickResult;
  failures: SendFailure[];
  report: RunReport;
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
  // The rechecks above await the database; a lease lost there starts no send, and the relay sends the row.
  if (run.signal?.aborted) return;
  const sent = await attempt(staged, message, CAMPAIGN_EMAIL_TYPE, {
    budgetMs: EMAIL_BUDGET_MS.CONTACT_AND_NEWSLETTER,
    report: run.report,
  });
  if (sent.success) {
    run.result.sent += 1;
    return;
  }
  // `attempt()` wrote the stop with this row's outcome; the run's sending ends here.
  if (sent.error instanceof EmailSendingStoppedError) {
    run.result.stoppedBy = stoppedByOf(sent.error.stop.reason);
  }
  if (sent.error instanceof EmailReservedError) run.result.reserved = true;
  if (!sent.failure) return;
  run.failures.push(sent.failure);
  const { kind } = sent.failure;
  if (isStopClass(kind)) {
    run.result.stoppedBy =
      kind === "unknown_rate_limit" ? "rate_limited" : kind;
  }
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

/** Rows whose key Resend already holds for an earlier request, as a LIKE pattern. */
const HELD_UNDER_KEY = `${IDEMPOTENCY_MISMATCH}%`;

/**
 * Copies each settled outbox row's outcome onto its recipient: sent, an
 * expected refusal, unconfirmed (Resend may have delivered it: accepted too
 * long ago to resend, or an earlier request holds its key; staff review it,
 * nothing resends it), or failed.
 */
async function settleStaged(campaignId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "CampaignRecipient" AS r
    SET "status" = CASE
          WHEN o."status" = 'SENT' THEN 'SENT'::"CampaignRecipientStatus"
          WHEN o."lastError" LIKE 'policy:%' OR o."lastError" LIKE 'suppressed:%' OR o."lastError" = ${HELD_PRE_LAUNCH}
            THEN 'SKIPPED'::"CampaignRecipientStatus"
          WHEN o."lastError" = ${PROVIDER_WINDOW_EXPIRED} OR o."lastError" LIKE ${HELD_UNDER_KEY}
            THEN 'UNCONFIRMED'::"CampaignRecipientStatus"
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

/**
 * One run of the campaign step. It claims nobody while the account's sending
 * is stopped or `heldMailLeft` (the relay was stopped, or left due mail with
 * time to spare), but still copies outcomes and finishes campaigns. Step errors and
 * send failures reach Sentry once per run, through the job's `report` when given.
 */
export async function runCampaignTick(
  opts: {
    signal?: AbortSignal;
    startedAt?: number;
    report?: RunReport;
    heldMailLeft?: boolean;
  } = {},
): Promise<CampaignTickResult> {
  const startedAt = opts.startedAt ?? Date.now();
  const report = opts.report ?? createRunReport();
  const run: Run = {
    report,
    outOfTime: () =>
      run.result.stoppedBy !== null ||
      run.result.reserved ||
      opts.signal?.aborted === true ||
      Date.now() - startedAt > SEND_START_BUDGET_MS,
    signal: opts.signal,
    result: {
      campaigns: 0,
      staged: 0,
      sent: 0,
      skipped: 0,
      finished: 0,
      stoppedBy: null,
      reserved: false,
      errors: [],
    },
    failures: [],
  };
  // Without a key every attempt would fail, so nothing is staged until there is one.
  if (!getResendClient()) {
    run.result.errors.push("RESEND_API_KEY not configured; no campaign sent");
    return run.result;
  }
  const failures: string[] = [];
  try {
    const due = await prisma.campaign.findMany({
      where: { status: "SENDING", scheduledAt: { lte: new Date() } },
      orderBy: [{ scheduledAt: "asc" }, { id: "asc" }],
      take: MAX_CAMPAIGNS,
      select: { id: true, subject: true, htmlBody: true, textBody: true },
    });
    // Mail the relay holds goes first; otherwise one read of the stop and the quota decides.
    const mayClaim = due.length > 0 && opts.heldMailLeft !== true;
    const state = mayClaim ? await readSendingState(prisma) : null;
    const now = new Date();
    const stop = stopOf(state, now);
    if (stop && stopActive(stop, now)) {
      run.result.stoppedBy = stoppedByOf(stop.reason);
    } else if (state) {
      const hold = tierHold("CAMPAIGN", usageOf(state, now), now);
      // Past an elapsed stop, or an hour after the month's last count, one message may ask; its own gate claims that.
      const mayAsk = stop !== null || mayProbeMonth(state, now);
      run.result.reserved = reserveCloses(hold, mayAsk);
    }
    const claim =
      mayClaim && run.result.stoppedBy === null && !run.result.reserved;
    // Past the send window a campaign claims nobody, but its outcomes are still copied and it can finish.
    for (const campaign of due) {
      if (opts.signal?.aborted) break;
      run.result.campaigns += 1;
      try {
        if (claim && !run.outOfTime()) await sendQueued(campaign, run);
        await settleStaged(campaign.id);
        if (await finishIfDone(campaign.id)) run.result.finished += 1;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  } finally {
    if (failures.length > 0) {
      run.result.errors.push(
        `${failures.length} campaign(s) stopped this run: ${failures.at(-1)}`,
      );
      report.add({
        message: `newsletter campaign step failed: ${failures.at(-1)}`,
        fingerprint: ["newsletter-campaign-step", "failed"],
        emailType: CAMPAIGN_EMAIL_TYPE,
        rank: 5,
        extra: { campaigns: failures.length, lastError: failures.at(-1) },
      });
    }
    report.addFailures(CAMPAIGN_EMAIL_TYPE, run.failures);
    if (!opts.report) report.flush();
  }
  return run.result;
}
