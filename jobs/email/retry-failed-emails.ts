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
 *   4. RE-SENDS the stored message verbatim — `resend.emails.send` with the
 *      persisted html/text/subject/from/replyTo. NO dispatcher, NO re-render:
 *      the row IS the rendered message, so retry can't drift from the original.
 *   5. Records the outcome:
 *        - success → status=SENT, sentAt=now.
 *        - failure → status=RETRY with the next backoff slot, OR
 *          status=DEAD_LETTER if we just used the last attempt (5) or the
 *          error is terminal (#1298: dead key, unverified domain).
 *        - quota refusal → RETRY at the reset (00:00 UTC daily, one hour on
 *          for monthly) with no attempt spent; one write defers every other
 *          due non-credential row to the same instant and the run stops.
 *        - rate limit → no attempt spent, the row stays due, the run stops.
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
import type {
  EmailSuppression,
  EmailOutbox,
  EmailBatchOutbox,
  Prisma,
} from "@prisma/client";
import {
  Resend,
  type CreateBatchRequestOptions,
  type CreateEmailRequestOptions,
} from "resend";
import {
  DEFAULT_FROM_ADDRESS,
  EMAIL_BUDGET_MS,
  SEND_GAP_MS,
} from "@/lib/email/config";
import { batchMessagesSchema } from "@/lib/email/batch-payload";
import {
  carriesCredential,
  classifyResendError,
  CREDENTIAL_EMAIL_TYPES,
  isDefiniteRefusal,
  isQuotaClass,
  QUOTA_HOLD_PREFIX,
  quotaRetryAt,
  resendErrorText,
  terminalReason,
  type QuotaClass,
  type ResendErrorClass,
} from "@/lib/email/classify";
import {
  deliveryPolicyOf,
  emailPolicyRefusal,
  type EmailPolicyReader,
} from "@/lib/email/delivery-policy";
import { idempotencyKeyFor } from "@/lib/email/idempotency";
import {
  findSuppressed,
  normaliseEmail,
  type SuppressionReader,
} from "@/lib/email/suppression";
import { reconstructUnsubscribeHeaders } from "@/lib/email/unsubscribe";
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
import * as Sentry from "@sentry/nextjs";
import { postOpsChat } from "@/lib/observability/ops-chat";
import {
  REMINDER_SUPERSEDED,
  reminderSuperseded,
} from "@/lib/notifications/reminder-due";
import { nextRetryAt } from "@/lib/retry/backoff";
import {
  providerWindowRefusal,
  stampFirstAttempt,
  UNSETTLED,
} from "@/lib/retry/provider-window";

const MAX_BATCH = 50;
const MAX_ATTEMPTS = 5;
const MAX_BATCH_ROWS = 5;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export { BACKOFF_MS } from "@/lib/retry/backoff";

/** Rows and batches due a send at `now`; shared by the relay and the ticker's idle probe. */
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
export interface RetryWorkReader extends CampaignWorkReader {
  emailBatchOutbox: {
    findFirst(args: {
      where: Prisma.EmailBatchOutboxWhereInput;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/** Ticker idle probe: a due email row, a due batch or a due campaign. */
export async function hasEmailRetryWork(
  db: RetryWorkReader,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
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
  return hasCampaignWork(db, now);
}

export interface EmailRetryRunResult {
  scanned: number;
  sent: number;
  retried: number;
  deadLettered: number;
  /** Expected refusals (policy, suppression, pre-launch hold): settled, never paged. */
  refused: number;
  /** Rows a quota refusal deferred to the reset, the refused row included; no attempt spent. */
  held: number;
  /** Set when a quota or rate refusal ended the run's sending; a later step sends nothing either. */
  stoppedBy: QuotaClass | "rate_limited" | null;
  batchesScanned: number;
  batchesSent: number;
  batchesRetried: number;
  batchesDeadLettered: number;
  errors: string[];
}

export interface FailedEmailStore extends EmailPolicyReader {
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
}

/** Settles a row only while it is unsettled; false when another attempt got there first. */
async function settleEmail(
  db: FailedEmailStore,
  id: string,
  data: Prisma.EmailOutboxUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.emailOutbox.updateMany({
    where: { id, status: UNSETTLED },
    data,
  });
  return count > 0;
}

async function settleBatch(
  db: FailedEmailStore,
  id: string,
  data: Prisma.EmailBatchOutboxUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.emailBatchOutbox.updateMany({
    where: { id, status: UNSETTLED },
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
  );
  if (policy) return `policy:${policy}`;
  const suppression = await db.emailSuppression.findUnique({
    where: { email: normaliseEmail(row.recipient) },
    select: { reason: true },
  });
  return suppression ? `suppressed:${suppression.reason}` : null;
}

/** Rows a failed read left pending; reported once per tick, never sent. */
interface RecheckFailures {
  count: number;
  last?: string;
}

function noteRecheckFailure(failures: RecheckFailures, error: unknown): void {
  failures.count += 1;
  failures.last = error instanceof Error ? error.message : String(error);
}

interface DeadLetterAlert {
  message: string;
  fingerprint: [string, string];
  emailType: string;
  extra?: Record<string, unknown>;
  /** A quota hold pages like a dead letter but is not one. */
  quota?: true;
}

/** Why a run stopped sending: Resend refused for quota or rate, so no later call would land. */
interface RelayStop {
  kind: QuotaClass | "rate_limited";
  until?: Date;
  held: number;
}

/** A send Resend did not accept, classified once. */
interface RelayFailure {
  text: string;
  name: string;
  kind: ResendErrorClass;
  definite: boolean;
}

interface RowContext {
  prisma: FailedEmailStore;
  now: () => number;
  nowDate: Date;
  result: EmailRetryRunResult;
  alerts: Map<string, DeadLetterAlert>;
}

/** Sends the stored message verbatim under its row key; never throws. */
async function sendStoredRow(
  emails: RelaySender["emails"],
  row: EmailOutbox,
): Promise<{ resendId: string | null } | RelayFailure> {
  try {
    const response = await emails.send(
      {
        from: row.fromAddress ?? DEFAULT_FROM_ADDRESS,
        to: row.recipient,
        subject: row.subject,
        html: row.htmlBody,
        text: row.textBody ?? undefined,
        replyTo: row.replyTo ?? undefined,
        headers: reconstructUnsubscribeHeaders(row),
      },
      {
        idempotencyKey:
          idempotencyKeyFor(
            { to: row.recipient, subject: row.subject, html: row.htmlBody },
            row.emailType,
            row.id,
          ) || `failed-email:${row.id}`,
        signal: AbortSignal.timeout(EMAIL_BUDGET_MS.JOB),
      } as CreateEmailRequestOptions,
    );
    if (!response.error) return { resendId: response.data?.id ?? null };
    return {
      text: resendErrorText(response.error),
      name: response.error.name,
      kind: classifyResendError(response.error),
      definite: isDefiniteRefusal(response.error),
    };
  } catch (err) {
    return {
      text: err instanceof Error ? err.message : String(err),
      name: "",
      kind: "transient",
      definite: false,
    };
  }
}

/**
 * Holds a quota-refused row until the reset without spending an attempt, and
 * defers every other due non-credential row to the same instant in one write.
 */
async function holdForQuota(
  ctx: RowContext,
  row: EmailOutbox,
  failure: RelayFailure & { kind: QuotaClass },
  clearAnchor: { firstAttemptAt?: null },
): Promise<RelayStop> {
  // The refusal's own time, not the tick's start: a tick can cross midnight.
  const refusedAt = new Date(ctx.now());
  const until = quotaRetryAt(failure.kind, refusedAt);
  const period = failure.kind === "quota_daily" ? "daily" : "monthly";
  let held = 0;
  if (
    await settleEmail(ctx.prisma, row.id, {
      status: "RETRY",
      nextRetryAt: until,
      lastError: `${QUOTA_HOLD_PREFIX}${failure.text}`,
      ...clearAnchor,
    })
  ) {
    held += 1;
  }
  // Credential rows stay due: the relay dead-letters them without a send.
  const deferred = await ctx.prisma.emailOutbox.updateMany({
    where: {
      status: UNSETTLED,
      emailType: { notIn: [...CREDENTIAL_EMAIL_TYPES] },
      AND: [retryDueWhere(refusedAt)],
    },
    data: {
      nextRetryAt: until,
      lastError: `${QUOTA_HOLD_PREFIX}${failure.name}: held until the sending quota resets`,
    },
  });
  held += deferred.count;
  ctx.result.held += held;
  ctx.alerts.set(`quota:${period}`, {
    message: `Resend ${period} sending quota reached; email held until ${until.toISOString()}: ${failure.text}`,
    fingerprint: ["email-quota", period],
    emailType: row.emailType,
    extra: { held, until: until.toISOString() },
    quota: true,
  });
  return { kind: failure.kind, until, held };
}

/** Settles a refused or failed send; a quota or rate refusal spends no attempt and stops the run. */
async function settleFailedRow(
  ctx: RowContext,
  row: EmailOutbox,
  failure: RelayFailure,
  anchorSet: boolean,
): Promise<RelayStop | null> {
  const { prisma, result, alerts } = ctx;
  // A definite refusal means Resend never accepted the message, so the anchor this call set goes.
  const clearAnchor: { firstAttemptAt?: null } =
    anchorSet && failure.definite ? { firstAttemptAt: null } : {};
  const { kind } = failure;
  if (isQuotaClass(kind)) {
    return holdForQuota(ctx, row, { ...failure, kind }, clearAnchor);
  }
  if (kind === "rate_limited") {
    await settleEmail(prisma, row.id, {
      lastError: failure.text,
      ...clearAnchor,
    });
    return { kind, held: 0 };
  }

  const attemptNumber = row.attempts + 1;
  const terminal = terminalReason(kind);
  if (terminal) {
    alerts.set(`terminal:${terminal}`, {
      message: `email retry hit a terminal error: ${failure.text}`,
      fingerprint: ["email-retry-terminal", terminal],
      emailType: row.emailType,
    });
  } else if (attemptNumber >= MAX_ATTEMPTS) {
    alerts.set(`exhausted:${row.emailType}`, {
      message: `email retry exhausted ${MAX_ATTEMPTS} attempts (${row.emailType}): ${failure.text}`,
      fingerprint: ["email-retry-exhausted", row.emailType],
      emailType: row.emailType,
      extra: {
        failedEmailId: row.id,
        attempts: attemptNumber,
        lastError: failure.text,
      },
    });
  }

  if (terminal || attemptNumber >= MAX_ATTEMPTS) {
    if (
      await settleEmail(prisma, row.id, {
        status: "DEAD_LETTER",
        attempts: attemptNumber,
        lastError: failure.text,
        ...clearAnchor,
      })
    ) {
      result.deadLettered += 1;
    }
  } else if (
    await settleEmail(prisma, row.id, {
      status: "RETRY",
      attempts: attemptNumber,
      nextRetryAt: nextRetryAt(attemptNumber + 1, new Date(ctx.now())),
      lastError: failure.text,
      ...clearAnchor,
    })
  ) {
    result.retried += 1;
  }
  return null;
}

export async function runEmailRetryTick(params: {
  prisma: FailedEmailStore;
  resend?: RelaySender;
  now?: () => number;
  maxBatch?: number;
  /** The run's lease; once it aborts no further send starts. */
  signal?: AbortSignal;
}): Promise<EmailRetryRunResult> {
  const runBody = async (span?: Sentry.Span): Promise<EmailRetryRunResult> => {
    const { prisma } = params;
    const now = params.now ?? (() => Date.now());
    const batchLimit = params.maxBatch ?? MAX_BATCH;

    const result: EmailRetryRunResult = {
      scanned: 0,
      sent: 0,
      retried: 0,
      deadLettered: 0,
      refused: 0,
      held: 0,
      stoppedBy: null,
      batchesScanned: 0,
      batchesSent: 0,
      batchesRetried: 0,
      batchesDeadLettered: 0,
      errors: [],
    };

    const sender = params.resend ?? buildResendSender();
    if (!sender) {
      result.errors.push("RESEND_API_KEY not configured; skipping email retry");
      return result;
    }
    const { emails } = sender;

    const nowDate = new Date(now());
    const dueRows = await prisma.emailOutbox.findMany({
      where: retryDueWhere(nowDate),
      orderBy: [{ nextRetryAt: { sort: "asc", nulls: "first" } }],
      take: batchLimit,
    });

    const alerts = new Map<string, DeadLetterAlert>();
    const recheckFailures: RecheckFailures = { count: 0 };
    const ctx: RowContext = { prisma, now, nowDate, result, alerts };
    let stop: RelayStop | null = null;

    for (const [index, row] of dueRows.entries()) {
      if (params.signal?.aborted) break;
      result.scanned += 1;

      // A recorded receipt means Resend accepted it; settle instead of sending again.
      if (row.resendId || row.sentAt) {
        if (
          await settleEmail(prisma, row.id, {
            status: "SENT",
            sentAt: row.sentAt ?? nowDate,
            lastError: null,
          })
        ) {
          result.sent += 1;
        }
        continue;
      }

      const heldDomain = heldRecipientDomain(row.recipient);
      if (heldDomain) {
        logHeld(row.emailType, heldDomain);
        if (
          await settleEmail(prisma, row.id, {
            status: "DEAD_LETTER",
            lastError: HELD_PRE_LAUNCH,
          })
        ) {
          result.refused += 1;
        }
        continue;
      }

      if (carriesCredential(row.emailType)) {
        if (
          await settleEmail(prisma, row.id, {
            status: "DEAD_LETTER",
            lastError: `not replayed: ${row.emailType} carried a single-use credential`,
          })
        ) {
          result.deadLettered += 1;
        }
        continue;
      }

      const windowRefusal = providerWindowRefusal(row.firstAttemptAt, nowDate);
      if (windowRefusal) {
        if (
          await settleEmail(prisma, row.id, {
            status: "DEAD_LETTER",
            lastError: windowRefusal,
          })
        ) {
          result.deadLettered += 1;
        }
        continue;
      }

      if (index > 0) await sleep(SEND_GAP_MS);
      if (params.signal?.aborted) break;

      let refusal: string | null;
      let anchorSet = false;
      try {
        refusal = (await reminderSuperseded(row.entityRef))
          ? REMINDER_SUPERSEDED
          : ((await recipientRefusal(prisma, row)) ??
            (await campaignSendRefusal(row, nowDate)));
        if (!refusal) {
          anchorSet = await stampFirstAttempt(
            prisma.emailOutbox,
            row.id,
            new Date(now()),
          );
        }
      } catch (error) {
        noteRecheckFailure(recheckFailures, error);
        continue;
      }
      if (refusal) {
        if (
          await settleEmail(prisma, row.id, {
            status: "DEAD_LETTER",
            lastError: refusal,
          })
        ) {
          result.refused += 1;
        }
        continue;
      }

      // The rechecks above await the database; a takeover found there starts no send.
      if (params.signal?.aborted) break;
      const sent = await sendStoredRow(emails, row);
      if ("resendId" in sent) {
        if (
          await settleEmail(prisma, row.id, {
            status: "SENT",
            attempts: row.attempts + 1,
            sentAt: nowDate,
            lastError: null,
            resendId: sent.resendId,
          })
        ) {
          result.sent += 1;
        }
        continue;
      }
      stop = await settleFailedRow(ctx, row, sent, anchorSet);
      if (stop) {
        result.stoppedBy = stop.kind;
        break;
      }
    }

    // A quota or rate refusal answers every later call the same way, batches included.
    if (!stop) {
      await drainBatches({
        prisma,
        sender,
        now,
        result,
        alerts,
        recheckFailures,
        signal: params.signal,
      });
    }
    if (recheckFailures.count > 0) {
      result.errors.push(
        `${recheckFailures.count} email(s) left pending: recipient recheck failed (${recheckFailures.last})`,
      );
    }

    for (const alert of alerts.values()) {
      Sentry.captureMessage(alert.message, {
        level: "error",
        fingerprint: alert.fingerprint,
        tags: {
          subsystem: "email",
          emailType: alert.emailType,
          ...(alert.quota ? {} : { outbox_dead_letter: "true" }),
        },
        ...(alert.extra && { extra: alert.extra }),
      });
    }

    const deadLetterCount = result.deadLettered + result.batchesDeadLettered;

    span?.setAttributes?.({
      "outbox.scanned": result.scanned,
      "outbox.sent": result.sent,
      "outbox.retried": result.retried,
      "outbox.dead_lettered": result.deadLettered,
      "outbox.refused": result.refused,
      "outbox.held": result.held,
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

    if (deadLetterCount > 0) {
      await postOpsChat(
        `:warning: [email-outbox] ${deadLetterCount} email(s)/batch(es) dead-lettered (rows=${result.deadLettered}, batches=${result.batchesDeadLettered})`,
      );
    }
    if (stop?.until) {
      await postOpsChat(
        `:hourglass: [email-outbox] Resend sending quota reached; ${stop.held} email(s) held until ${stop.until.toISOString()}`,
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

async function drainBatches(ctx: {
  prisma: FailedEmailStore;
  sender: RelaySender;
  now: () => number;
  result: EmailRetryRunResult;
  alerts: Map<string, DeadLetterAlert>;
  recheckFailures: RecheckFailures;
  signal?: AbortSignal;
}): Promise<void> {
  const { prisma, sender, now, result, alerts, recheckFailures } = ctx;
  const nowDate = new Date(now());
  const dueBatches = await prisma.emailBatchOutbox.findMany({
    where: retryDueWhere(nowDate),
    orderBy: { createdAt: "asc" },
    take: MAX_BATCH_ROWS,
  });

  for (const [index, row] of dueBatches.entries()) {
    if (ctx.signal?.aborted) break;
    result.batchesScanned += 1;

    if (row.sentAt) {
      if (
        await settleBatch(prisma, row.id, { status: "SENT", lastError: null })
      ) {
        result.batchesSent += 1;
      }
      continue;
    }

    const parsed = batchMessagesSchema.safeParse(row.payload);
    if (!parsed.success) {
      if (
        await settleBatch(prisma, row.id, {
          status: "DEAD_LETTER",
          lastError: "invalid batch payload",
        })
      ) {
        result.batchesDeadLettered += 1;
      }
      continue;
    }
    let messages = parsed.data;

    const heldDomain = heldRecipientDomain(messages.flatMap(recipientsOf));
    if (heldDomain) {
      logHeld(row.emailType, heldDomain);
      if (
        await settleBatch(prisma, row.id, {
          status: "DEAD_LETTER",
          lastError: HELD_PRE_LAUNCH,
        })
      ) {
        result.refused += 1;
      }
      continue;
    }

    const windowRefusal = providerWindowRefusal(row.firstAttemptAt, nowDate);
    if (windowRefusal) {
      if (
        await settleBatch(prisma, row.id, {
          status: "DEAD_LETTER",
          lastError: windowRefusal,
        })
      ) {
        result.batchesDeadLettered += 1;
      }
      continue;
    }

    if (index > 0) await sleep(SEND_GAP_MS);
    if (ctx.signal?.aborted) break;

    let refusal: string | null = null;
    try {
      const suppressed = await findSuppressed(
        messages.map((m) => m.to),
        prisma,
      );
      const kept = messages.filter(
        (m) => !suppressed.has(normaliseEmail(m.to)),
      );
      if (kept.length === messages.length) {
        await stampFirstAttempt(
          prisma.emailBatchOutbox,
          row.id,
          new Date(now()),
        );
      } else if (row.firstAttemptAt) {
        // The key may already name the full payload, so a narrowed one cannot reuse it.
        refusal = "review:batch_recipient_suppressed";
      } else if (kept.length === 0) {
        refusal = "suppressed:all_recipients";
      } else {
        // Resend has never seen this key, so the narrowed payload becomes the row's own.
        const claimed = await prisma.emailBatchOutbox.updateMany({
          where: { id: row.id, firstAttemptAt: null },
          data: { firstAttemptAt: new Date(now()), payload: kept },
        });
        if (claimed.count === 0) continue;
        messages = kept;
      }
    } catch (error) {
      noteRecheckFailure(recheckFailures, error);
      continue;
    }
    if (refusal) {
      if (
        await settleBatch(prisma, row.id, {
          status: "DEAD_LETTER",
          lastError: refusal,
        })
      ) {
        if (refusal.startsWith("suppressed:")) result.refused += 1;
        else result.batchesDeadLettered += 1;
      }
      continue;
    }

    // The rechecks above await the database; a takeover found there starts no send.
    if (ctx.signal?.aborted) break;
    let sendError: string | undefined;
    let kind: ResendErrorClass = "transient";
    try {
      const response = await sender.batch.send(messages, {
        idempotencyKey: row.idempotencyKey || `failed-email-batch:${row.id}`,
        signal: AbortSignal.timeout(EMAIL_BUDGET_MS.JOB),
      } as CreateBatchRequestOptions);
      if (response.error) {
        sendError = resendErrorText(response.error);
        kind = classifyResendError(response.error);
      }
    } catch (err) {
      sendError = err instanceof Error ? err.message : String(err);
    }

    if (!sendError) {
      if (
        await settleBatch(prisma, row.id, {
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

    const attemptNumber = row.attempts + 1;
    const terminal = terminalReason(kind);
    if (terminal) {
      alerts.set(`terminal:${terminal}`, {
        message: `email retry hit a terminal error: ${sendError}`,
        fingerprint: ["email-retry-terminal", terminal],
        emailType: row.emailType,
      });
    } else if (attemptNumber >= MAX_ATTEMPTS) {
      alerts.set(`batch-exhausted:${row.emailType}`, {
        message: `email batch retry exhausted ${MAX_ATTEMPTS} attempts (${row.emailType}): ${sendError}`,
        fingerprint: ["email-batch-retry-exhausted", row.emailType],
        emailType: row.emailType,
        extra: {
          failedEmailBatchId: row.id,
          attempts: attemptNumber,
          lastError: sendError,
        },
      });
    }

    if (terminal || attemptNumber >= MAX_ATTEMPTS) {
      if (
        await settleBatch(prisma, row.id, {
          status: "DEAD_LETTER",
          attempts: attemptNumber,
          lastError: sendError,
        })
      ) {
        result.batchesDeadLettered += 1;
      }
    } else if (
      await settleBatch(prisma, row.id, {
        status: "RETRY",
        attempts: attemptNumber,
        nextRetryAt: nextRetryAt(attemptNumber + 1, nowDate),
        lastError: sendError,
      })
    ) {
      result.batchesRetried += 1;
    }
    // A quota or rate refusal answers the next batch the same way.
    if (isQuotaClass(kind) || kind === "rate_limited") {
      result.stoppedBy = kind;
      break;
    }
  }
}

// Resolve a Resend sender from the env key. Returns null when unset so the
// tick can bail cleanly instead of throwing on a missing key.
function buildResendSender(): RelaySender | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  const client = new Resend(key);
  return { emails: client.emails, batch: client.batch };
}

// EmailOutbox has no IN_FLIGHT soft lock, so the cron lock is the only thing
// keeping two overlapping ticks from double-sending a row. It fails closed: an
// unavailable lock fails the tick loudly, and deferred rows resume next tick.
// The newsletter campaign step runs after the relay, on the same lock and clock.
export async function retryFailedEmails(opts?: {
  /** The ticker's bite; omitted, the run drains MAX_BATCH. */
  limit?: number;
}): Promise<EmailRetryRunResult & { campaigns: CampaignTickResult }> {
  return withCronLock(
    "drain-email-outbox",
    { failMode: "closed" },
    async ({ signal }) => {
      const startedAt = Date.now();
      const relay = await runEmailRetryTick({
        prisma,
        maxBatch: opts?.limit,
        signal,
      });
      const campaigns = await runCampaignTick({ signal, startedAt });
      return {
        ...relay,
        errors: [...relay.errors, ...campaigns.errors],
        campaigns,
      };
    },
  );
}
