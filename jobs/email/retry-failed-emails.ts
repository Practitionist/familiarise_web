/**
 * #474 — Transactional-email retry worker; since #1654 also the outbox relay.
 *
 * Drains `EmailOutbox` rows that lib/email/deliver.ts staged before its inline
 * send (status PENDING when that send timed out, failed transiently or never
 * ran; RETRY on any subsequent scheduled attempt) and whose `nextRetryAt` is
 * now or earlier. One tick:
 *
 *   1. Picks up to `MAX_BATCH` rows ordered by `nextRetryAt ASC NULLS FIRST`.
 *   2. Dead-letters a row that carried a single-use code or link without a
 *      send: its body is stored redacted (lib/email/classify.ts).
 *   3. Rechecks the recipient's current account policy and suppression just
 *      before the send, and refuses a row first attempted 23 h or more ago:
 *      its Resend idempotency key may have expired (lib/retry/provider-window.ts).
 *   4. RE-SENDS the stored request verbatim — from, to, reply-to, subject,
 *      bodies, headers and tags as the inline attempt sent them, under the same
 *      key. A row whose stored request does not parse is dead-lettered unsent.
 *   5. Records the outcome:
 *        - success → status=SENT, sentAt=now.
 *        - failure → status=RETRY with the next backoff slot, OR
 *          status=DEAD_LETTER if we just used the last attempt (5) or the
 *          error is terminal (#1298: dead key, unverified domain).
 *        - quota or rate refusal → the account-wide sending stop
 *          (lib/email/sending-stop.ts), written with the row's outcome in one
 *          transaction; the row waits for the deadline, an attempt spent only
 *          for an unknown 429, and the run stops. No send while it holds.
 *
 * Backoff schedule (mirrors the outbound-webhook worker)
 * ------------------------------------------------------
 *   attempt 1 → 1 minute
 *   attempt 2 → 5 minutes
 *   attempt 3 → 30 minutes
 *   attempt 4 → 2 hours
 *   attempt 5 → 8 hours (last)
 *   attempt 6 → DEAD_LETTER (operator-replayable)
 *
 * Why a polled table instead of a queue: same rationale as
 * lib/enterprise/outbound-webhooks/worker.ts — Netlify/Vercel ship no
 * first-class queue, and an indexed (status, nextRetryAt) walk handles the
 * transactional-email volume comfortably. The table IS the queue.
 *
 * #1647 — two additions on the same tick and lock: a row whose recipient is on
 * `EmailSuppression` is dead-lettered without a send, and `EmailBatchOutbox`
 * rows (the newsletter's batch requests) are replayed through
 * `resend.batch.send` under their stored idempotency key, five per tick.
 *
 * Best-effort by contract: a re-send failure increments + reschedules; it
 * never throws into the cron wrapper.
 */

import prisma from "@/lib/prisma";
import {
  Prisma,
  type EmailSendingStopReason,
  type EmailSuppression,
  type EmailOutbox,
  type EmailBatchOutbox,
} from "@prisma/client";
import {
  Resend,
  type CreateBatchRequestOptions,
  type CreateEmailRequestOptions,
} from "resend";
import { EMAIL_BUDGET_MS, SEND_GAP_MS } from "@/lib/email/config";
import { batchMessagesSchema } from "@/lib/email/batch-payload";
import {
  carriesCredential,
  classifyResendError,
  CREDENTIAL_EMAIL_TYPES,
  isDefiniteRefusal,
  isStopClass,
  resendErrorText,
  terminalReason,
  type ResendErrorClass,
  type StopClass,
} from "@/lib/email/classify";
import {
  deliveryPolicyOf,
  emailPolicyRefusal,
  type EmailPolicyReader,
} from "@/lib/email/delivery-policy";
import { DELIVERY_UNCONFIRMED } from "@/lib/email/deliver";
import { idempotencyKeyFor } from "@/lib/email/idempotency";
import {
  confirmDispatch,
  limitOutgrown,
  passSendingGate,
  readSendingState,
  releaseTrial,
  retryAfterMs,
  stopActive,
  stopOf,
  stopDeadline,
  stoppedError,
  stopSending,
  stoppedByOf,
  type SendingStopReader,
  type StoppedBy,
  type SendingStopStore,
  type SendingStopTx,
  type SendingStopWriter,
  type StopOutcome,
  type StoredStop,
  type Dispatch,
} from "@/lib/email/sending-stop";
import { stopReasonWords } from "@/lib/email/sending-stop-copy";
import { mailTier, type TierHold } from "@/lib/email/mail-tier";
import {
  announceQuota,
  noteSendQuota,
  quotaFromUsage,
  recordQuotaUsage,
  releaseReservedMail,
  reservedError,
  reserveReleaseAt,
  usageResponseSchema,
} from "@/lib/email/sending-quota";
import {
  createRunReport,
  IDEMPOTENCY_MISMATCH_FINGERPRINT,
  type RunAlert,
  type RunReport,
} from "@/lib/email/send-report";
import { IDEMPOTENCY_MISMATCH } from "@/lib/email/replay-policy";
import {
  findSuppressed,
  normaliseEmail,
  type SuppressionReader,
} from "@/lib/email/suppression";
import {
  STORED_REQUEST_INVALID,
  storedRequestOf,
  type WireRequest,
} from "@/lib/email/wire-request";
import {
  HELD_PRE_LAUNCH,
  heldRecipientDomain,
  logHeld,
  recipientsOf,
} from "@/lib/email/delivery-guard";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import {
  campaignSendRefusal,
  hasCampaignWork,
  runCampaignTick,
  type CampaignTickResult,
  type CampaignWorkReader,
} from "@/lib/newsletter/campaign-send";
import { CAMPAIGN_REF_PREFIX } from "@/lib/newsletter/campaign-ref";
import * as Sentry from "@sentry/nextjs";
import { postOpsChat } from "@/lib/observability/ops-chat";
import {
  REMINDER_SUPERSEDED,
  reminderSuperseded,
} from "@/lib/notifications/reminder-due";
import { nextRetryAt } from "@/lib/retry/backoff";
import {
  clearFirstAttempt,
  PROVIDER_REPLAY_WINDOW_MS,
  providerWindowRefusal,
  UNSETTLED,
  type AnchorTable,
} from "@/lib/retry/provider-window";

const MAX_BATCH = 50;
const MAX_ATTEMPTS = 5;
const MAX_BATCH_ROWS = 5;
/**
 * No relay send starts this long after the relay began; the rest stays due.
 * The campaign step after it starts sends until 12 s.
 */
const RELAY_SEND_START_BUDGET_MS = 8_000;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export { BACKOFF_MS } from "@/lib/retry/backoff";

/** Rows and batches due a send at `now`; shared by the relay and its idle probe. */
function retryDueWhere(
  now: Date,
): Prisma.EmailOutboxWhereInput & Prisma.EmailBatchOutboxWhereInput {
  return {
    OR: [
      {
        status: "PENDING",
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
      { status: "RETRY", nextRetryAt: { lte: now } },
    ],
  };
}

/** The reads the idle probe makes; the Prisma client satisfies it. */
export interface RetryWorkReader extends CampaignWorkReader, SendingStopReader {
  emailOutbox: {
    findFirst(args: {
      where: Prisma.EmailOutboxWhereInput;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
  emailBatchOutbox: {
    findFirst(args: {
      where: Prisma.EmailBatchOutboxWhereInput;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/**
 * Ticker idle probe: a due email row, a due batch or a due campaign. While
 * sending is stopped its one read is the stop: nothing can be sent before the
 * deadline, and the first run after it makes the trial send.
 */
export async function hasEmailRetryWork(
  db: RetryWorkReader,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const state = await readSendingState(db);
  // A stop the quota limit wrote always wakes the job: its run judges it by the limit in force and lifts it.
  if (state?.limitUntil && state.limitUntil > now) return true;
  // Receipts and expired sends settle without a call, so they wake the job even while sending is stopped.
  if (stopActive(stopOf(state, now), now)) return hasReconcileWork(db, now);
  if (outOfTime()) return true;
  const row = await db.emailOutbox.findFirst({
    where: retryDueWhere(now),
    select: { id: true },
  });
  if (row) return true;
  if (outOfTime()) return true;
  const batch = await db.emailBatchOutbox.findFirst({
    where: retryDueWhere(now),
    select: { id: true },
  });
  if (batch) return true;
  if (outOfTime()) return true;
  if (await hasCampaignWork(db, now)) return true;
  if (outOfTime()) return true;
  return hasReconcileWork(db, now);
}

/** Unsettled rows Resend already accepted, or first attempted too long ago to replay: settled without a send. */
function reconcileWhere(now: Date) {
  const expired = new Date(now.getTime() - PROVIDER_REPLAY_WINDOW_MS);
  return {
    outbox: {
      status: UNSETTLED,
      OR: [
        { resendId: { not: null } },
        { sentAt: { not: null } },
        { firstAttemptAt: { lte: expired } },
      ],
    } satisfies Prisma.EmailOutboxWhereInput,
    batch: {
      status: UNSETTLED,
      OR: [{ sentAt: { not: null } }, { firstAttemptAt: { lte: expired } }],
    } satisfies Prisma.EmailBatchOutboxWhereInput,
  };
}

async function hasReconcileWork(
  db: RetryWorkReader,
  now: Date,
): Promise<boolean> {
  const where = reconcileWhere(now);
  const row = await db.emailOutbox.findFirst({
    where: where.outbox,
    select: { id: true },
  });
  if (row) return true;
  const batch = await db.emailBatchOutbox.findFirst({
    where: where.batch,
    select: { id: true },
  });
  return batch !== null;
}

/**
 * Settles, with no send and within the run's bounds, the rows whose fate
 * needs no provider call: a recorded receipt, and a send first attempted 23 h
 * or more ago, which closes as unconfirmed. Runs whether or not sending is
 * stopped, so a long stop cannot carry such a row past the window unexamined.
 */
async function reconcileWithoutSend(
  ctx: RunContext,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { prisma, now, result } = ctx;
  const nowDate = new Date(now());
  const where = reconcileWhere(nowDate);
  const rows = await prisma.emailOutbox.findMany({
    where: where.outbox,
    orderBy: [
      { firstAttemptAt: { sort: "asc", nulls: "last" } },
      { id: "asc" },
    ],
    take: limit,
  });
  for (const row of rows) {
    if (signal?.aborted) return;
    if (row.resendId || row.sentAt) {
      if (
        await settleEmail(prisma, row, {
          status: "SENT",
          sentAt: row.sentAt ?? nowDate,
          lastError: null,
        })
      ) {
        result.sent += 1;
      }
      continue;
    }
    const expired = providerWindowRefusal(row.firstAttemptAt, nowDate);
    if (
      expired &&
      (await settleEmail(prisma, row, {
        status: "DEAD_LETTER",
        lastError: expired,
      }))
    ) {
      result.deadLettered += 1;
    }
  }
  const batches = await prisma.emailBatchOutbox.findMany({
    where: where.batch,
    orderBy: { createdAt: "asc" },
    take: MAX_BATCH_ROWS,
  });
  for (const row of batches) {
    if (signal?.aborted) return;
    if (row.sentAt) {
      if (await settleBatch(prisma, row, { status: "SENT", lastError: null })) {
        result.batchesSent += 1;
      }
      continue;
    }
    const expired = providerWindowRefusal(row.firstAttemptAt, nowDate);
    if (
      expired &&
      (await settleBatch(prisma, row, {
        status: "DEAD_LETTER",
        lastError: expired,
      }))
    ) {
      result.batchesDeadLettered += 1;
    }
  }
}

const STOPPED_BY_CLASS: Record<StopClass, StoppedBy> = {
  quota_daily: "quota_daily",
  quota_monthly: "quota_monthly",
  rate_limited: "rate_limited",
  unknown_rate_limit: "rate_limited",
};

/** A stop's alert: its Sentry fingerprint and its rank in the run's one event. */
const STOP_ALERT: Record<
  EmailSendingStopReason,
  { fingerprint: [string, string]; rank: number }
> = {
  MONTHLY_QUOTA: { fingerprint: ["email-quota", "monthly"], rank: 2 },
  DAILY_QUOTA: { fingerprint: ["email-quota", "daily"], rank: 3 },
  RATE_LIMIT: { fingerprint: ["email-sending-stop", "rate_limit"], rank: 6 },
};

export interface EmailRetryRunResult {
  scanned: number;
  sent: number;
  retried: number;
  deadLettered: number;
  /** Expected refusals (policy, suppression, pre-launch hold): settled, never paged. */
  refused: number;
  /** Rows a stop this run started moved to its deadline, the refused row included. */
  held: number;
  /** Rows and batches whose tier is past its reserve line, moved to when the window resets. */
  reserved: number;
  /**
   * Why this run's usage read failed; the stored numbers stay. Not an error of
   * the run: a sending-only key cannot read usage, and sending goes on.
   */
  usageUnread: string | null;
  /** Set when the account's sending is stopped; no later step of the run sends. */
  stoppedBy: StoppedBy | null;
  /** Set when the relay's send window ended with mail still due; that mail holds no campaign back. */
  outOfTime: boolean;
  batchesScanned: number;
  batchesSent: number;
  batchesRetried: number;
  batchesDeadLettered: number;
  errors: string[];
}

/** The writes the relay makes inside a stop's transaction. */
export interface RelayStopTx extends SendingStopTx {
  emailBatchOutbox: {
    updateMany(
      args: Prisma.EmailBatchOutboxUpdateManyArgs,
    ): Promise<Prisma.BatchPayload>;
  };
}

/**
 * The relay's reads and writes; the Prisma client satisfies it. It has the
 * transaction's upsert too, so a store can serve as its own transaction.
 */
export interface FailedEmailStore
  extends EmailPolicyReader, SendingStopStore, SendingStopWriter<RelayStopTx> {
  $queryRaw: SendingStopTx["$queryRaw"];
  emailOutbox: {
    findMany(args: Prisma.EmailOutboxFindManyArgs): Promise<EmailOutbox[]>;
    updateMany(
      args: Prisma.EmailOutboxUpdateManyArgs,
    ): Promise<Prisma.BatchPayload>;
    count?(args?: Prisma.EmailOutboxCountArgs): Promise<number>;
  };
  emailSuppression: SuppressionReader["emailSuppression"] & {
    findUnique(args: {
      where: { email: string };
      select: { reason: true };
    }): Promise<Pick<EmailSuppression, "reason"> | null>;
  };
  emailBatchOutbox: {
    findMany(
      args: Prisma.EmailBatchOutboxFindManyArgs,
    ): Promise<EmailBatchOutbox[]>;
    updateMany(
      args: Prisma.EmailBatchOutboxUpdateManyArgs,
    ): Promise<Prisma.BatchPayload>;
  };
}

export interface RelaySender {
  emails: Pick<Resend["emails"], "send">;
  batch: Pick<Resend["batch"], "send">;
  /** The account's quota, read once per run; a sender without it leaves the stored numbers as they are. */
  usage?: Pick<Resend["usage"], "get">;
}

/** A row is settled only as this run read it: unsettled, with no newer attempt counted. */
const asRead = (row: { id: string; attempts: number }) => ({
  id: row.id,
  status: UNSETTLED,
  attempts: row.attempts,
});

/** Settles a row only as this run read it; false when another attempt got there first. */
async function settleEmail(
  db: FailedEmailStore,
  row: EmailOutbox,
  data: Prisma.EmailOutboxUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.emailOutbox.updateMany({
    where: asRead(row),
    data,
  });
  return count > 0;
}

async function settleBatch(
  db: FailedEmailStore,
  row: EmailBatchOutbox,
  data: Prisma.EmailBatchOutboxUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.emailBatchOutbox.updateMany({
    where: asRead(row),
    data,
  });
  return count > 0;
}

/** Current account policy, then suppression, read just before a send; throws on a failed read. */
async function recipientRefusal(
  db: FailedEmailStore,
  row: EmailOutbox,
): Promise<string | null> {
  const policy = await emailPolicyRefusal(
    deliveryPolicyOf(row),
    row.recipient,
    db,
    row.emailType,
  );
  if (policy) return `policy:${policy}`;
  const suppression = await db.emailSuppression.findUnique({
    where: { email: normaliseEmail(row.recipient) },
    select: { reason: true },
  });
  return suppression ? `suppressed:${suppression.reason}` : null;
}

/** Notices true only for a few days: one that waited longer says something that is over, so it is dropped. */
const FOLLOW_UP_EMAILS: ReadonlySet<string> = new Set([
  "REVIEW_REQUEST",
  "MENTORSHIP_ENDING",
]);
/** `learner-follow-ups` sends the last ending notice this long before the end. */
const FOLLOW_UP_MAX_AGE_MS = 3 * 24 * 60 * 60_000;

const lateFollowUp = (row: EmailOutbox, now: Date): string | null =>
  FOLLOW_UP_EMAILS.has(row.emailType) &&
  now.getTime() - row.createdAt.getTime() > FOLLOW_UP_MAX_AGE_MS
    ? "policy:follow_up_expired"
    : null;

/** Rows a failed read left pending; reported once per tick, never sent. */
interface RecheckFailures {
  count: number;
  last?: string;
}

function noteRecheckFailure(failures: RecheckFailures, error: unknown): void {
  failures.count += 1;
  failures.last = error instanceof Error ? error.message : String(error);
}

/** A send Resend did not accept, classified once. */
interface RelayFailure {
  text: string;
  name: string;
  kind: ResendErrorClass;
  definite: boolean;
  /** The refusal's Retry-After, which a rate-limit stop lasts. */
  pauseMs: number | null;
}

interface RunContext {
  prisma: FailedEmailStore;
  now: () => number;
  result: EmailRetryRunResult;
  /** One alert per key, added to the run's one report at its end. */
  alerts: Map<string, RunAlert>;
  /** True once no further send may start: the lease aborted, or the send window ended, which the result records. */
  noNewSend: () => boolean;
}

/** The run's alerts as a report: a quota crossing joins them under one key. */
function quotaSink(ctx: RunContext): { add(alert: RunAlert): void } {
  return { add: (alert) => ctx.alerts.set("quota", alert) };
}

type ResponseHeaders = Record<string, string> | null;

/** Sends the row's stored request under its row key; never throws. */
async function sendStoredRow(
  emails: RelaySender["emails"],
  row: EmailOutbox,
  request: WireRequest,
): Promise<
  ({ resendId: string | null } | RelayFailure) & { headers: ResponseHeaders }
> {
  try {
    const response = await emails.send(request, {
      idempotencyKey:
        idempotencyKeyFor(
          { to: row.recipient, subject: row.subject, html: row.htmlBody },
          row.emailType,
          row.id,
        ) || `failed-email:${row.id}`,
      signal: AbortSignal.timeout(EMAIL_BUDGET_MS.JOB),
    } as CreateEmailRequestOptions);
    if (!response.error) {
      return { resendId: response.data?.id ?? null, headers: response.headers };
    }
    return {
      headers: response.headers,
      text: resendErrorText(response.error),
      name: response.error.name,
      kind: classifyResendError(response.error),
      definite: isDefiniteRefusal(response.error),
      pauseMs: retryAfterMs(response.headers),
    };
  } catch (err) {
    return {
      headers: null,
      text: err instanceof Error ? err.message : String(err),
      name: "",
      kind: "transient",
      definite: false,
      pauseMs: null,
    };
  }
}

/** The run's one alert for sends Resend refused as a different request under a key it holds. */
function noteMismatch(ctx: RunContext, emailType: string, text: string): void {
  ctx.alerts.set(IDEMPOTENCY_MISMATCH, {
    message: `email retry refused as a different request under the same key: ${text}`,
    fingerprint: [...IDEMPOTENCY_MISMATCH_FINGERPRINT],
    emailType,
    rank: 4,
    deadLetter: true,
  });
}

/** The run's one alert for a stop it started, when staff must hear of it. */
function noteStop(ctx: RunContext, outcome: StopOutcome, emailType: string) {
  if (!outcome.alert) return;
  const { stop } = outcome;
  ctx.alerts.set(`stop:${stop.reason}`, {
    ...STOP_ALERT[stop.reason],
    message: `Resend ${stopReasonWords(stop.reason)}; email stopped until ${stop.until.toISOString()}: ${stop.refusal}`,
    emailType,
    extra: { held: outcome.held, until: stop.until.toISOString() },
  });
}

/**
 * The stop for a quota or rate refusal, written with the refused row's outcome
 * in one transaction. Only an unknown 429 spends an attempt, so it still ends
 * after the usual attempts; every other stop leaves the attempts as they were.
 */
async function stopForRow(
  ctx: RunContext,
  row: { id: string; attempts: number; emailType: string },
  failure: RelayFailure & { kind: StopClass },
  writeRow: (
    tx: RelayStopTx,
    data: Prisma.EmailOutboxUpdateManyMutationInput &
      Prisma.EmailBatchOutboxUpdateManyMutationInput,
  ) => Promise<Prisma.BatchPayload>,
  extra: { firstAttemptAt?: null } = {},
): Promise<{ deadLettered: boolean; outcome: StopOutcome | null }> {
  // The refusal's own time, not the tick's start: a tick can cross midnight.
  const refusedAt = new Date(ctx.now());
  const counts = failure.kind === "unknown_rate_limit";
  const attemptNumber = row.attempts + 1;
  const exhausted = counts && attemptNumber >= MAX_ATTEMPTS;
  let deadLettered = false;
  const outcome = await stopSending(
    ctx.prisma,
    {
      ...stopDeadline(failure.kind, refusedAt, failure.pauseMs),
      refusal: failure.text,
      refusedAt,
    },
    async (tx, stop) => {
      if (exhausted) {
        const { count } = await writeRow(tx, {
          status: "DEAD_LETTER",
          attempts: attemptNumber,
          lastError: failure.text,
          ...extra,
        });
        deadLettered = count > 0;
        return 0;
      }
      const { count } = await writeRow(tx, {
        status: "RETRY",
        ...(counts ? { attempts: attemptNumber } : {}),
        nextRetryAt: stop.until,
        lastError: stoppedError(stop.reason, failure.text),
        ...extra,
      });
      return count;
    },
  );
  if (outcome) {
    ctx.result.held += outcome.held;
    noteStop(ctx, outcome, row.emailType);
  } else {
    ctx.result.errors.push(
      `sending stop could not be recorded: ${failure.text}`,
    );
  }
  ctx.result.stoppedBy = STOPPED_BY_CLASS[failure.kind];
  return { deadLettered, outcome };
}

/** Settles a refused or failed send; a quota or rate refusal stops all sending. True when the run must stop. */
async function settleFailedRow(
  ctx: RunContext,
  row: EmailOutbox,
  failure: RelayFailure,
  anchorSet: boolean,
): Promise<boolean> {
  const { prisma, result, alerts } = ctx;
  // A definite refusal means Resend never accepted the message, so the anchor this call set goes.
  const clearAnchor: { firstAttemptAt?: null } =
    anchorSet && failure.definite ? { firstAttemptAt: null } : {};
  const { kind } = failure;
  if (isStopClass(kind)) {
    const { deadLettered } = await stopForRow(
      ctx,
      row,
      { ...failure, kind },
      (tx, data) => tx.emailOutbox.updateMany({ where: asRead(row), data }),
      clearAnchor,
    );
    if (deadLettered) result.deadLettered += 1;
    return true;
  }

  const attemptNumber = row.attempts + 1;
  // Resend holds an earlier request under this key, so the message may have been delivered.
  if (kind === "idempotency_mismatch") {
    noteMismatch(ctx, row.emailType, failure.text);
    if (
      await settleEmail(prisma, row, {
        status: "DEAD_LETTER",
        attempts: attemptNumber,
        lastError: `${IDEMPOTENCY_MISMATCH}: ${failure.text}`,
      })
    ) {
      result.deadLettered += 1;
    }
    return false;
  }
  const terminal = terminalReason(kind);
  if (terminal) {
    alerts.set(`terminal:${terminal}`, {
      message: `email retry hit a terminal error: ${failure.text}`,
      fingerprint: ["email-retry-terminal", terminal],
      emailType: row.emailType,
      rank: 1,
      deadLetter: true,
    });
  } else if (attemptNumber >= MAX_ATTEMPTS) {
    alerts.set(`exhausted:${row.emailType}`, {
      message: `email retry exhausted ${MAX_ATTEMPTS} attempts (${row.emailType}): ${failure.text}`,
      fingerprint: ["email-retry-exhausted", row.emailType],
      emailType: row.emailType,
      rank: 4,
      deadLetter: true,
      extra: {
        failedEmailId: row.id,
        attempts: attemptNumber,
        lastError: failure.text,
      },
    });
  }

  if (terminal || attemptNumber >= MAX_ATTEMPTS) {
    if (
      await settleEmail(prisma, row, {
        status: "DEAD_LETTER",
        attempts: attemptNumber,
        lastError: failure.text,
        ...clearAnchor,
      })
    ) {
      result.deadLettered += 1;
    }
  } else if (
    await settleEmail(prisma, row, {
      status: "RETRY",
      attempts: attemptNumber,
      nextRetryAt: nextRetryAt(attemptNumber + 1, new Date(ctx.now())),
      lastError: failure.text,
      ...clearAnchor,
    })
  ) {
    result.retried += 1;
  }
  return false;
}

/** A row settled without a send: an earlier receipt, a hold, a credential, an expired window or a refusal. */
async function settleWithoutSend(
  ctx: RunContext,
  row: EmailOutbox,
  nowDate: Date,
): Promise<boolean> {
  const { prisma, result } = ctx;
  // A recorded receipt means Resend accepted it; settle instead of sending again.
  if (row.resendId || row.sentAt) {
    if (
      await settleEmail(prisma, row, {
        status: "SENT",
        sentAt: row.sentAt ?? nowDate,
        lastError: null,
      })
    ) {
      result.sent += 1;
    }
    return true;
  }
  const heldDomain = heldRecipientDomain(row.recipient);
  if (heldDomain) {
    logHeld(row.emailType, heldDomain);
    if (
      await settleEmail(prisma, row, {
        status: "DEAD_LETTER",
        lastError: HELD_PRE_LAUNCH,
      })
    ) {
      result.refused += 1;
    }
    return true;
  }
  if (carriesCredential(row.emailType)) {
    if (
      await settleEmail(prisma, row, {
        status: "DEAD_LETTER",
        // A started send that nothing settled may have been delivered.
        lastError: row.firstAttemptAt
          ? `${DELIVERY_UNCONFIRMED}: ${row.emailType} was started and its result never recorded`
          : `not replayed: ${row.emailType} carried a single-use credential`,
      })
    ) {
      result.deadLettered += 1;
    }
    return true;
  }
  // Resend may have accepted a send this old, and its key no longer dedupes a replay.
  const windowRefusal = providerWindowRefusal(row.firstAttemptAt, nowDate);
  if (windowRefusal) {
    if (
      await settleEmail(prisma, row, {
        status: "DEAD_LETTER",
        lastError: windowRefusal,
      })
    ) {
      result.deadLettered += 1;
    }
    return true;
  }
  return false;
}

/** A row whose stored request cannot be sent as stored: dead-lettered unsent, once per run to staff. */
async function settleInvalidRequest(
  ctx: RunContext,
  row: EmailOutbox,
): Promise<void> {
  ctx.alerts.set(STORED_REQUEST_INVALID, {
    message: `email row's stored request cannot be sent as stored (${row.emailType})`,
    fingerprint: ["email-stored-request-invalid", row.emailType],
    emailType: row.emailType,
    rank: 4,
    deadLetter: true,
    extra: { failedEmailId: row.id },
  });
  if (
    await settleEmail(ctx.prisma, row, {
      status: "DEAD_LETTER",
      lastError: STORED_REQUEST_INVALID,
    })
  ) {
    ctx.result.deadLettered += 1;
  }
}

/**
 * An attempt whose lease was lost after its gate and anchor made no call: its
 * own anchor is cleared (an earlier one is kept) and its trial claim is freed.
 */
async function undoUnsentAttempt(
  prisma: FailedEmailStore,
  table: AnchorTable,
  id: string,
  unsent: { anchoredAt: Date | null; trialUntil: Date | null },
): Promise<void> {
  try {
    if (unsent.anchoredAt) {
      await clearFirstAttempt(table, id, unsent.anchoredAt);
    }
  } catch (error) {
    console.error(
      "[email-outbox] anchor of an unsent attempt not cleared:",
      error,
    );
  }
  if (unsent.trialUntil) await releaseTrial(prisma, unsent.trialUntil);
}

async function relayRows(
  ctx: RunContext,
  emails: RelaySender["emails"],
  batchLimit: number,
  recheckFailures: RecheckFailures,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { prisma, now, result } = ctx;
  const nowDate = new Date(now());
  const dueRows = await prisma.emailOutbox.findMany({
    where: retryDueWhere(nowDate),
    // Oldest first: held mail goes before anything queued after it.
    orderBy: [{ nextRetryAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    take: batchLimit,
  });

  for (const [index, row] of dueRows.entries()) {
    if (signal?.aborted) return;
    result.scanned += 1;
    if (await settleWithoutSend(ctx, row, nowDate)) continue;
    const request = storedRequestOf(row);
    if (!request) {
      await settleInvalidRequest(ctx, row);
      continue;
    }

    if (index > 0) await sleep(SEND_GAP_MS);
    if (ctx.noNewSend()) return;

    let refusal: string | null;
    try {
      refusal = (await reminderSuperseded(row.entityRef))
        ? REMINDER_SUPERSEDED
        : (lateFollowUp(row, nowDate) ??
          (await recipientRefusal(prisma, row)) ??
          (await campaignSendRefusal(row, nowDate)));
    } catch (error) {
      noteRecheckFailure(recheckFailures, error);
      continue;
    }
    if (refusal) {
      if (
        await settleEmail(prisma, row, {
          status: "DEAD_LETTER",
          lastError: refusal,
        })
      ) {
        result.refused += 1;
      }
      continue;
    }

    // The rechecks above await the database; a takeover found there starts no send.
    if (signal?.aborted) return;
    let trialUntil: Date | null = null;
    let reserve: TierHold | null = null;
    let probe = false;
    try {
      const gate = await passSendingGate(
        prisma,
        new Date(now()),
        mailTier(row),
      );
      if (!gate.open && "stop" in gate) {
        result.stoppedBy = stoppedByOf(gate.stop.reason);
        return;
      }
      if (gate.open) {
        trialUntil = gate.trialUntil;
        probe = gate.probe === true;
      } else reserve = gate.reserve;
    } catch (error) {
      noteRecheckFailure(recheckFailures, error);
      continue;
    }
    // A tier past its reserve line waits for its window; higher tiers behind it are still sent.
    if (reserve) {
      if (
        await settleEmail(prisma, row, {
          nextRetryAt: reserveReleaseAt(reserve, nowDate),
          lastError: reservedError(reserve),
        })
      ) {
        result.reserved += 1;
      }
      continue;
    }
    // The last step before the call: the admission still stands and the row is still the copy read.
    const claimed: { at: Date | null } = { at: null };
    let verdict: Dispatch;
    try {
      verdict = await confirmDispatch(
        prisma,
        trialUntil,
        async (tx) => {
          const anchor = await anchorRow(tx, row, new Date(now()));
          claimed.at = anchor?.anchoredAt ?? null;
          return anchor !== null;
        },
        { tier: mailTier(row), count: 1, probe },
      );
    } catch (error) {
      // No call is made: the trial claimed for it is freed for the next sender.
      if (trialUntil) await releaseTrial(prisma, trialUntil);
      noteRecheckFailure(recheckFailures, error);
      continue;
    }
    // A stop or a new claim since the gate, or a changed row (an erasure, another attempt): no call; the next gate decides.
    if (verdict !== "go") {
      if (trialUntil) await releaseTrial(prisma, trialUntil);
      continue;
    }
    const anchoredAt = claimed.at;
    // The lease is checked once more right before the call.
    if (signal?.aborted) {
      await undoUnsentAttempt(prisma, prisma.emailOutbox, row.id, {
        anchoredAt,
        trialUntil,
      });
      return;
    }
    const anchorSet = anchoredAt !== null;
    const sent = await sendStoredRow(emails, row, request);
    await noteSendQuota(
      prisma,
      sent.headers,
      { accepted: "resendId" in sent ? 1 : 0, trialUntil },
      quotaSink(ctx),
    );
    if (!("resendId" in sent)) {
      if (await settleFailedRow(ctx, row, sent, anchorSet)) return;
      continue;
    }
    if (
      await settleEmail(prisma, row, {
        status: "SENT",
        attempts: row.attempts + 1,
        sentAt: nowDate,
        lastError: null,
        resendId: sent.resendId,
      })
    ) {
      result.sent += 1;
    }
  }
}

/** The usage read's deadline: well inside the job's 20 s, so a stalled read delays the run's sends by at most this. */
export const USAGE_READ_MS = 3_000;

/** One usage read that gives up at `ms`, aborting the request and answering the run either way. */
async function readUsageWithin(
  usage: NonNullable<RelaySender["usage"]>,
  ms: number,
): Promise<Awaited<ReturnType<NonNullable<RelaySender["usage"]>["get"]>>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`usage read gave no answer within ${ms} ms`);
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([
      usage.get({ signal: controller.signal }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The run's one usage read: records used and limit per window, announces a
 * crossing, and makes due again the held mail of every tier that has room.
 * Returns the stop as the read left it; null when the read failed, which keeps
 * the stored numbers and is noted once in the run's result, never failing it.
 */
async function readQuota(
  ctx: RunContext,
  sender: RelaySender,
): Promise<{ stop: StoredStop | null } | null> {
  if (!sender.usage) return null;
  const nowDate = new Date(ctx.now());
  try {
    const response = await readUsageWithin(sender.usage, USAGE_READ_MS);
    if (response.error) throw new Error(resendErrorText(response.error));
    const usage = usageResponseSchema.parse(response.data);
    const record = await recordQuotaUsage(
      ctx.prisma,
      quotaFromUsage(usage),
      nowDate,
    );
    await announceQuota(record, nowDate, quotaSink(ctx));
    await ctx.prisma.$transaction((tx) =>
      releaseReservedMail(tx, record, nowDate),
    );
    return { stop: record.stop };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    console.warn("[email-outbox] quota usage not read:", text);
    ctx.result.usageUnread = text;
    return null;
  }
}

/**
 * The stop when this run has no usage read: one the quota limit wrote is
 * judged by the limit in force now, and when it no longer holds the row is
 * lifted and the mail it held is due again. One that still holds is not
 * recorded again: without a new count that would move an unknown reset's
 * deadline on every run, and no trial would ever be made.
 */
async function stopWithoutRead(ctx: RunContext): Promise<StoredStop | null> {
  const nowDate = new Date(ctx.now());
  const state = await readSendingState(ctx.prisma);
  if (!limitOutgrown(state, nowDate)) return stopOf(state, nowDate);
  const record = await recordQuotaUsage(ctx.prisma, { read: false }, nowDate);
  await announceQuota(record, nowDate, quotaSink(ctx));
  await ctx.prisma.$transaction((tx) =>
    releaseReservedMail(tx, record, nowDate),
  );
  return record.stop;
}

function emptyResult(): EmailRetryRunResult {
  return {
    scanned: 0,
    sent: 0,
    retried: 0,
    deadLettered: 0,
    refused: 0,
    held: 0,
    reserved: 0,
    usageUnread: null,
    stoppedBy: null,
    outOfTime: false,
    batchesScanned: 0,
    batchesSent: 0,
    batchesRetried: 0,
    batchesDeadLettered: 0,
    errors: [],
  };
}

function recordMetrics(
  result: EmailRetryRunResult,
  span: Sentry.Span | undefined,
): number {
  const deadLetterCount = result.deadLettered + result.batchesDeadLettered;
  span?.setAttributes?.({
    "outbox.scanned": result.scanned,
    "outbox.sent": result.sent,
    "outbox.retried": result.retried,
    "outbox.dead_lettered": result.deadLettered,
    "outbox.refused": result.refused,
    "outbox.held": result.held,
    "outbox.reserved": result.reserved,
    "outbox.batches_scanned": result.batchesScanned,
    "outbox.batches_sent": result.batchesSent,
    "outbox.batches_retried": result.batchesRetried,
    "outbox.batches_dead_lettered": result.batchesDeadLettered,
  });
  Sentry.metrics?.count?.(
    "email.outbox.sent",
    result.sent + result.batchesSent,
  );
  Sentry.metrics?.count?.(
    "email.outbox.retried",
    result.retried + result.batchesRetried,
  );
  Sentry.metrics?.count?.("email.outbox.dead_lettered", deadLetterCount);
  Sentry.metrics?.gauge?.("email.outbox.dead_letter", deadLetterCount);
  return deadLetterCount;
}

export async function runEmailRetryTick(params: {
  prisma: FailedEmailStore;
  resend?: RelaySender;
  now?: () => number;
  maxBatch?: number;
  /** The run's lease; once it aborts no further send starts. */
  signal?: AbortSignal;
  /** The job run's one report; without it this tick reports once itself. */
  report?: RunReport;
}): Promise<EmailRetryRunResult> {
  const runBody = async (span?: Sentry.Span): Promise<EmailRetryRunResult> => {
    const { prisma } = params;
    const now = params.now ?? (() => Date.now());
    const result = emptyResult();

    const sender = params.resend ?? buildResendSender();
    if (!sender) {
      result.errors.push("RESEND_API_KEY not configured; skipping email retry");
      return result;
    }

    const sendBy = now() + RELAY_SEND_START_BUDGET_MS;
    const noNewSend = () => {
      if (params.signal?.aborted) return true;
      if (now() > sendBy) result.outOfTime = true;
      return result.outOfTime;
    };
    const ctx: RunContext = {
      prisma,
      now,
      result,
      alerts: new Map(),
      noNewSend,
    };
    const recheckFailures: RecheckFailures = { count: 0 };
    const report = params.report ?? createRunReport();
    try {
      // Receipts and sends past the replay window need no call, so they settle whether or not sending is stopped.
      await reconcileWithoutSend(
        ctx,
        params.maxBatch ?? MAX_BATCH,
        params.signal,
      );
      const read = await readQuota(ctx, sender);
      const stop = read ? read.stop : await stopWithoutRead(ctx);
      if (stop && stopActive(stop, new Date(now()))) {
        result.stoppedBy = stoppedByOf(stop.reason);
      } else {
        await relayRows(
          ctx,
          sender.emails,
          params.maxBatch ?? MAX_BATCH,
          recheckFailures,
          params.signal,
        );
        // A stop answers every later call the same way, batches included.
        if (!result.stoppedBy) {
          await drainBatches(ctx, sender, recheckFailures, params.signal);
        }
      }
    } finally {
      if (recheckFailures.count > 0) {
        result.errors.push(
          `${recheckFailures.count} email(s) left pending: recipient recheck failed (${recheckFailures.last})`,
        );
      }
      for (const alert of ctx.alerts.values()) report.add(alert);
      if (!params.report) report.flush();
    }

    const deadLetterCount = recordMetrics(result, span);
    if (deadLetterCount > 0) {
      await postOpsChat(
        `:warning: [email-outbox] ${deadLetterCount} email(s)/batch(es) dead-lettered (rows=${result.deadLettered}, batches=${result.batchesDeadLettered})`,
      );
    }

    if (typeof prisma.emailOutbox.count === "function") {
      try {
        const pendingCount = await prisma.emailOutbox.count({
          where: { status: { in: ["PENDING", "RETRY"] } },
        });
        Sentry.metrics?.gauge?.("email.outbox.pending", pendingCount);
      } catch {
        // Best-effort gauge; never fail the drain tick.
      }
    }

    return result;
  };

  if (typeof Sentry.startSpan === "function") {
    return Sentry.startSpan(
      { name: "email.outbox.drain", op: "queue.process" },
      runBody,
    );
  }
  return runBody(undefined);
}

/** A batch's own suppression recheck, a read only: a refusal, or the messages to send (narrowed when some are suppressed). */
async function batchRecipientRefusal(
  ctx: RunContext,
  row: EmailBatchOutbox,
  messages: BatchMessages,
): Promise<{ refusal: string } | { messages: BatchMessages }> {
  const suppressed = await findSuppressed(
    messages.map((m) => m.to),
    ctx.prisma,
  );
  const kept = messages.filter((m) => !suppressed.has(normaliseEmail(m.to)));
  if (kept.length === messages.length) return { messages };
  // The key may already name the full payload, so a narrowed one cannot reuse it.
  if (row.firstAttemptAt)
    return { refusal: "review:batch_recipient_suppressed" };
  if (kept.length === 0) return { refusal: "suppressed:all_recipients" };
  return { messages: kept };
}

/**
 * The batch's anchor, written after the gate: the stamp, or for a narrowed
 * payload the claim that makes it the row's own (Resend has never seen this
 * key). The anchor this call wrote, or null when another attempt got there first.
 */
async function anchorBatch(
  db: Pick<RelayStopTx, "emailBatchOutbox">,
  row: EmailBatchOutbox,
  messages: BatchMessages,
  narrowed: boolean,
  at: Date,
): Promise<{ anchoredAt: Date | null } | null> {
  // Only the copy this run read: an erasure that narrowed the payload since, or another attempt, matches nothing.
  const asReadNow = {
    ...unchangedSince(row),
    payload: { equals: row.payload === null ? Prisma.JsonNull : row.payload },
  };
  if (!narrowed) {
    const confirmed = await db.emailBatchOutbox.updateMany({
      where: asReadNow,
      data: { firstAttemptAt: row.firstAttemptAt ?? at },
    });
    if (confirmed.count === 0) return null;
    return { anchoredAt: row.firstAttemptAt ? null : at };
  }
  const claimed = await db.emailBatchOutbox.updateMany({
    where: { ...asReadNow, firstAttemptAt: null },
    data: { firstAttemptAt: at, payload: messages },
  });
  return claimed.count === 0 ? null : { anchoredAt: at };
}

/** The row as this run read it, without naming its status, so the write reads as an anchor and not a settle. */
function unchangedSince(row: {
  id: string;
  attempts: number;
  firstAttemptAt: Date | null;
}) {
  return {
    id: row.id,
    attempts: row.attempts,
    firstAttemptAt: row.firstAttemptAt,
    NOT: { status: { in: ["SENT" as const, "DEAD_LETTER" as const] } },
  };
}

/**
 * The single row's anchor, written right before its call and only on the copy
 * this run read (same message, attempts and anchor, still unsettled): an
 * erasure or another attempt since leaves it unwritten and the row unsent.
 * The anchor this call set, or null for one an earlier attempt set.
 */
async function anchorRow(
  db: Pick<SendingStopTx, "emailOutbox">,
  row: EmailOutbox,
  at: Date,
): Promise<{ anchoredAt: Date | null } | null> {
  const { count } = await db.emailOutbox.updateMany({
    where: {
      ...unchangedSince(row),
      // An erasure can redact a row without settling it: each redaction changes one of these.
      recipient: row.recipient,
      subject: row.subject,
      replyTo: row.replyTo,
    },
    data: { firstAttemptAt: row.firstAttemptAt ?? at },
  });
  if (count === 0) return null;
  return { anchoredAt: row.firstAttemptAt ? null : at };
}

type BatchMessages = ReturnType<typeof batchMessagesSchema.parse>;

/** A batch row settled without a send: an earlier receipt, a bad payload, a hold or an expired window. */
async function settleBatchWithoutSend(
  ctx: RunContext,
  row: EmailBatchOutbox,
  nowDate: Date,
): Promise<BatchMessages | null> {
  const { prisma, result } = ctx;
  if (row.sentAt) {
    if (await settleBatch(prisma, row, { status: "SENT", lastError: null })) {
      result.batchesSent += 1;
    }
    return null;
  }
  const parsed = batchMessagesSchema.safeParse(row.payload);
  if (!parsed.success) {
    if (
      await settleBatch(prisma, row, {
        status: "DEAD_LETTER",
        lastError: "invalid batch payload",
      })
    ) {
      result.batchesDeadLettered += 1;
    }
    return null;
  }
  const heldDomain = heldRecipientDomain(parsed.data.flatMap(recipientsOf));
  if (heldDomain) {
    logHeld(row.emailType, heldDomain);
    if (
      await settleBatch(prisma, row, {
        status: "DEAD_LETTER",
        lastError: HELD_PRE_LAUNCH,
      })
    ) {
      result.refused += 1;
    }
    return null;
  }
  const windowRefusal = providerWindowRefusal(row.firstAttemptAt, nowDate);
  if (windowRefusal) {
    if (
      await settleBatch(prisma, row, {
        status: "DEAD_LETTER",
        lastError: windowRefusal,
      })
    ) {
      result.batchesDeadLettered += 1;
    }
    return null;
  }
  return parsed.data;
}

/** Settles a batch Resend did not accept; a quota or rate refusal stops all sending. True when the run must stop. */
async function settleFailedBatch(
  ctx: RunContext,
  row: EmailBatchOutbox,
  failure: RelayFailure,
  anchorSet: boolean,
): Promise<boolean> {
  const { prisma, result, alerts } = ctx;
  const { kind } = failure;
  // A definite refusal means Resend never accepted the batch, so the anchor this call wrote goes.
  const clearAnchor: { firstAttemptAt?: null } =
    anchorSet && failure.definite ? { firstAttemptAt: null } : {};
  // Before any attempt is counted: a batch at its last attempt is held, not dead-lettered.
  if (isStopClass(kind)) {
    const { deadLettered } = await stopForRow(
      ctx,
      row,
      { ...failure, kind },
      (tx, data) =>
        tx.emailBatchOutbox.updateMany({ where: asRead(row), data }),
      clearAnchor,
    );
    if (deadLettered) result.batchesDeadLettered += 1;
    return true;
  }
  const attemptNumber = row.attempts + 1;
  if (kind === "idempotency_mismatch") {
    noteMismatch(ctx, row.emailType, failure.text);
    if (
      await settleBatch(prisma, row, {
        status: "DEAD_LETTER",
        attempts: attemptNumber,
        lastError: `${IDEMPOTENCY_MISMATCH}: ${failure.text}`,
      })
    ) {
      result.batchesDeadLettered += 1;
    }
    return false;
  }
  const terminal = terminalReason(kind);
  if (terminal) {
    alerts.set(`terminal:${terminal}`, {
      message: `email retry hit a terminal error: ${failure.text}`,
      fingerprint: ["email-retry-terminal", terminal],
      emailType: row.emailType,
      rank: 1,
      deadLetter: true,
    });
  } else if (attemptNumber >= MAX_ATTEMPTS) {
    alerts.set(`batch-exhausted:${row.emailType}`, {
      message: `email batch retry exhausted ${MAX_ATTEMPTS} attempts (${row.emailType}): ${failure.text}`,
      fingerprint: ["email-batch-retry-exhausted", row.emailType],
      emailType: row.emailType,
      rank: 4,
      deadLetter: true,
      extra: {
        failedEmailBatchId: row.id,
        attempts: attemptNumber,
        lastError: failure.text,
      },
    });
  }
  if (terminal || attemptNumber >= MAX_ATTEMPTS) {
    if (
      await settleBatch(prisma, row, {
        status: "DEAD_LETTER",
        attempts: attemptNumber,
        lastError: failure.text,
        ...clearAnchor,
      })
    ) {
      result.batchesDeadLettered += 1;
    }
  } else if (
    await settleBatch(prisma, row, {
      status: "RETRY",
      attempts: attemptNumber,
      nextRetryAt: nextRetryAt(attemptNumber + 1, new Date(ctx.now())),
      lastError: failure.text,
      ...clearAnchor,
    })
  ) {
    result.batchesRetried += 1;
  }
  return false;
}

async function sendBatchRow(
  sender: RelaySender,
  row: EmailBatchOutbox,
  messages: BatchMessages,
): Promise<{ failure: RelayFailure | null; headers: ResponseHeaders }> {
  try {
    const response = await sender.batch.send(messages, {
      idempotencyKey: row.idempotencyKey || `failed-email-batch:${row.id}`,
      signal: AbortSignal.timeout(EMAIL_BUDGET_MS.JOB),
    } as CreateBatchRequestOptions);
    if (!response.error) return { failure: null, headers: response.headers };
    return {
      headers: response.headers,
      failure: {
        text: resendErrorText(response.error),
        name: response.error.name,
        kind: classifyResendError(response.error),
        definite: isDefiniteRefusal(response.error),
        pauseMs: retryAfterMs(response.headers),
      },
    };
  } catch (err) {
    return {
      headers: null,
      failure: {
        text: err instanceof Error ? err.message : String(err),
        name: "",
        kind: "transient",
        definite: false,
        pauseMs: null,
      },
    };
  }
}

async function drainBatches(
  ctx: RunContext,
  sender: RelaySender,
  recheckFailures: RecheckFailures,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { prisma, now, result } = ctx;
  const nowDate = new Date(now());
  const dueBatches = await prisma.emailBatchOutbox.findMany({
    where: retryDueWhere(nowDate),
    orderBy: { createdAt: "asc" },
    take: MAX_BATCH_ROWS,
  });

  for (const [index, row] of dueBatches.entries()) {
    if (signal?.aborted) break;
    result.batchesScanned += 1;
    const parsed = await settleBatchWithoutSend(ctx, row, nowDate);
    if (!parsed) continue;

    if (index > 0) await sleep(SEND_GAP_MS);
    if (ctx.noNewSend()) break;

    let checked: Awaited<ReturnType<typeof batchRecipientRefusal>>;
    try {
      checked = await batchRecipientRefusal(ctx, row, parsed);
    } catch (error) {
      noteRecheckFailure(recheckFailures, error);
      continue;
    }
    if ("refusal" in checked) {
      if (
        await settleBatch(prisma, row, {
          status: "DEAD_LETTER",
          lastError: checked.refusal,
        })
      ) {
        if (checked.refusal.startsWith("suppressed:")) result.refused += 1;
        else result.batchesDeadLettered += 1;
      }
      continue;
    }

    // The gate after the rechecks and before any anchor: a batch the stop holds was never seen by Resend.
    let trialUntil: Date | null = null;
    let anchored: { anchoredAt: Date | null } | null;
    const { messages } = checked;
    const tier = mailTier({ emailType: row.emailType });
    try {
      const gate = await passSendingGate(
        prisma,
        new Date(now()),
        tier,
        messages.length,
      );
      if (!gate.open && "stop" in gate) {
        result.stoppedBy = stoppedByOf(gate.stop.reason);
        break;
      }
      if (!gate.open) {
        if (
          await settleBatch(prisma, row, {
            nextRetryAt: reserveReleaseAt(gate.reserve, nowDate),
            lastError: reservedError(gate.reserve),
          })
        ) {
          result.reserved += 1;
        }
        continue;
      }
      trialUntil = gate.trialUntil;
      const claimed: { anchoredAt: Date | null } = { anchoredAt: null };
      const verdict = await confirmDispatch(
        prisma,
        trialUntil,
        async (tx) => {
          const anchor = await anchorBatch(
            tx,
            row,
            messages,
            messages !== parsed,
            new Date(now()),
          );
          claimed.anchoredAt = anchor?.anchoredAt ?? null;
          return anchor !== null;
        },
        { tier, count: messages.length, probe: gate.probe },
      );
      anchored = verdict === "go" ? claimed : null;
    } catch (error) {
      if (trialUntil) await releaseTrial(prisma, trialUntil);
      noteRecheckFailure(recheckFailures, error);
      continue;
    }
    // A stop or a new claim since the gate, or a payload an erasure narrowed: no call from the copy read.
    if (!anchored) {
      if (trialUntil) await releaseTrial(prisma, trialUntil);
      continue;
    }

    // The rechecks and the anchor await the database: the lease is checked right before the call.
    if (signal?.aborted) {
      await undoUnsentAttempt(prisma, prisma.emailBatchOutbox, row.id, {
        anchoredAt: anchored.anchoredAt,
        trialUntil,
      });
      break;
    }
    const { failure, headers } = await sendBatchRow(sender, row, messages);
    await noteSendQuota(
      prisma,
      headers,
      { accepted: failure ? 0 : messages.length, trialUntil },
      quotaSink(ctx),
    );
    if (!failure) {
      if (
        await settleBatch(prisma, row, {
          status: "SENT",
          attempts: row.attempts + 1,
          sentAt: nowDate,
          lastError: null,
        })
      ) {
        result.batchesSent += 1;
      }
      continue;
    }
    if (
      await settleFailedBatch(ctx, row, failure, anchored.anchoredAt !== null)
    )
      break;
  }
}

/**
 * Whether transactional mail is still due when a relay that had time to spare
 * hands over to the campaign step (a row whose recheck failed, or one that fell
 * due during the run): one bounded read. Campaign and credential rows, and rows
 * whose retry is still ahead, never hold a campaign back.
 */
export async function relayLeftDueMail(
  db: {
    emailOutbox: {
      findFirst(args: {
        where: Prisma.EmailOutboxWhereInput;
        select: { id: true };
      }): Promise<{ id: string } | null>;
    };
  },
  now: Date,
): Promise<boolean> {
  const due = await db.emailOutbox.findFirst({
    where: {
      AND: [
        retryDueWhere(now),
        { emailType: { notIn: [...CREDENTIAL_EMAIL_TYPES] } },
        {
          OR: [
            { entityRef: null },
            { NOT: { entityRef: { startsWith: CAMPAIGN_REF_PREFIX } } },
          ],
        },
      ],
    },
    select: { id: true },
  });
  return due !== null;
}

// Resolve a Resend sender from the env key. Returns null when unset so the
// tick can bail cleanly instead of throwing on a missing key.
function buildResendSender(): RelaySender | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  const client = new Resend(key);
  return { emails: client.emails, batch: client.batch, usage: client.usage };
}

// EmailOutbox has no IN_FLIGHT soft lock, so the cron lock is the only thing
// keeping two overlapping ticks from double-sending a row. It fails closed: an
// unavailable lock fails the tick loudly, and deferred rows resume next tick.
// The newsletter campaign step runs after the relay, on the same lock, clock
// and report; it claims nobody while sending is stopped or while a relay that
// had time to spare left due mail.
export async function retryFailedEmails(opts?: {
  /** The ticker's bite; omitted, the run drains MAX_BATCH. */
  limit?: number;
}): Promise<EmailRetryRunResult & { campaigns: CampaignTickResult }> {
  return withCronLock(
    "drain-email-outbox",
    { failMode: "closed" },
    async ({ signal }) => {
      const startedAt = Date.now();
      const report = createRunReport();
      try {
        const relay = await runEmailRetryTick({
          prisma,
          maxBatch: opts?.limit,
          signal,
          report,
        });
        const campaigns = await runCampaignTick({
          signal,
          startedAt,
          report,
          // Mail left only because the relay ran out of time does not take the campaign's turn.
          heldMailLeft:
            relay.stoppedBy !== null ||
            (!relay.outOfTime && (await relayLeftDueMail(prisma, new Date()))),
        });
        return {
          ...relay,
          errors: [...relay.errors, ...campaigns.errors],
          campaigns,
        };
      } finally {
        report.flush();
      }
    },
  );
}
