/**
 * #1654 — the Novu outbox relay (closes #691 NTF-1).
 *
 * Drains `NotificationOutbox` rows that lib/novu/outbox.ts staged before the
 * inline trigger attempt (status PENDING when that attempt timed out, failed
 * transiently or never ran; RETRY on any later scheduled attempt), whose
 * `nextRetryAt` is now or earlier and whose `notBeforeAt` has passed. One tick
 * takes up to `MAX_BATCH` rows, urgent workflows first, and re-triggers each
 * through the same wire path the inline attempt used, with the same frozen
 * recipients and Idempotency-Key, so a row the inline path sent but could not
 * mark is deduplicated by Novu instead of rung twice.
 * Outcomes: SENT; RETRY on the shared backoff ladder (lib/retry/backoff.ts);
 * DEAD_LETTER after MAX_ATTEMPTS or on a terminal 4xx. The table is the queue
 * (docs/jobs/05-outboxes-and-owed-work.md), as for EmailOutbox and WebhookOutbox.
 */

import prisma, { type PrismaLike } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import * as Sentry from "@sentry/nextjs";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { postOpsChat } from "@/lib/observability/ops-chat";
import {
  DEAD_LETTER_BELL_WHERE,
  isExpectedBellDeadLetter,
} from "@/lib/backoffice/queue-predicates";
import {
  attemptTrigger,
  legacyHostLiveOccurrence,
  reportQuotaRefusal,
  type StagedTrigger,
} from "@/lib/novu/outbox";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";

const MAX_BATCH = 100;
export const DRAIN_CONCURRENCY = 5;
/**
 * No new wave starts past this. An attempt makes at most one bulk call (5 s
 * timeout plus at most 5 s of SDK retries), so the last wave ends inside the
 * 24 s target timeout.
 */
const WAVE_START_BUDGET_MS = 12_000;

/** Security and money-failure bells drain ahead of routine ones. */
export const URGENT_WORKFLOWS: readonly string[] = [
  NOVU_WORKFLOWS.ACCOUNT_SECURITY_NOTICE,
  NOVU_WORKFLOWS.ACCOUNT_SUSPENDED,
  NOVU_WORKFLOWS.ACCOUNT_BANNED,
  NOVU_WORKFLOWS.PAYMENT_FAILED,
  NOVU_WORKFLOWS.REFUND_FAILED,
  NOVU_WORKFLOWS.PAYOUT_FAILED,
  NOVU_WORKFLOWS.ORG_PAYOUT_FAILED,
  NOVU_WORKFLOWS.DISPUTE_CREATED,
  NOVU_WORKFLOWS.COMPLIANCE_DEADLINE_ALERT,
];

const DUE_ROW_SELECT = {
  id: true,
  workflowId: true,
  kind: true,
  recipients: true,
  payload: true,
  transactionId: true,
  attempts: true,
  status: true,
  notBeforeAt: true,
  firstAttemptAt: true,
  entityRef: true,
  lastError: true,
  createdAt: true,
} as const;

export interface NotificationDrainResult {
  scanned: number;
  sent: number;
  retried: number;
  deadLettered: number;
  /** Time-bound bells discarded unsent because their moment had passed. */
  expired: number;
  errors: string[];
}

/** The slice of the client this worker reads; the attempt writes through lib/novu/outbox.ts. */
export interface NotificationOutboxStore {
  notificationOutbox: {
    findMany(
      args: Prisma.NotificationOutboxFindManyArgs,
    ): Promise<StagedTrigger[]>;
    count?(args?: Prisma.NotificationOutboxCountArgs): Promise<number>;
  };
  /** Session ends for host-live rows staged before their payload carried one. */
  appointmentOccurrence?: {
    findMany(args: {
      where: { id: { in: string[] } };
      select: { id: true; endsAt: true };
    }): Promise<Array<{ id: string; endsAt: Date }>>;
  };
}

type AttemptResult = Awaited<ReturnType<typeof attemptTrigger>>;

interface TickFailure {
  id: string;
  workflowId: string;
  outcome: string;
  error?: string;
}

/** What one run saw, beside the result it returns. */
interface Tally {
  result: NotificationDrainResult;
  failures: TickFailure[];
  quota: { retrying: number; exhausted: number };
}

/** The session end of every legacy host-live row in the batch, in one read, keyed by row id. */
async function legacySessionEnds(
  store: NotificationOutboxStore,
  rows: readonly StagedTrigger[],
): Promise<Map<string, Date>> {
  const byRow = new Map<string, string>();
  for (const row of rows) {
    const occurrenceId = legacyHostLiveOccurrence(row);
    if (occurrenceId) byRow.set(row.id, occurrenceId);
  }
  if (byRow.size === 0 || !store.appointmentOccurrence) return new Map();
  const sessions = await store.appointmentOccurrence.findMany({
    where: { id: { in: [...new Set(byRow.values())] } },
    select: { id: true, endsAt: true },
  });
  const ends = new Map(sessions.map((s) => [s.id, s.endsAt]));
  const out = new Map<string, Date>();
  for (const [rowId, occurrenceId] of byRow) {
    const endsAt = ends.get(occurrenceId);
    if (endsAt) out.set(rowId, endsAt);
  }
  return out;
}

const failureOf = (
  row: StagedTrigger,
  outcome: string,
  error: unknown,
): TickFailure => ({
  id: row.id,
  workflowId: row.workflowId,
  outcome,
  ...(error ? { error: String(error) } : {}),
});

function recordLag(row: StagedTrigger, now: Date): void {
  if (!row.createdAt) return;
  const lagSeconds = Math.max(
    0,
    (now.getTime() - new Date(row.createdAt).getTime()) / 1000,
  );
  Sentry.metrics?.distribution?.(
    "notifications.outbox.lag_seconds",
    lagSeconds,
  );
}

/** Counts one attempt; false when the run should start no further wave. */
function tallyOutcome(
  tally: Tally,
  row: StagedTrigger,
  outcome: AttemptResult,
): boolean {
  const { result } = tally;
  result.scanned += 1;
  if (outcome.quotaRefused) {
    // A quota refusal is reported once a run, with its own counts, never per row.
    if (outcome.outcome === "DEAD_LETTER") {
      result.deadLettered += 1;
      tally.quota.exhausted += 1;
    } else {
      result.retried += 1;
      tally.quota.retrying += 1;
    }
    return false;
  }
  if (outcome.outcome === "SENT") {
    result.sent += 1;
  } else if (outcome.deadLetterReason?.startsWith("expired:")) {
    result.expired += 1;
  } else if (outcome.outcome === "DEAD_LETTER") {
    result.deadLettered += 1;
    if (!isExpectedBellDeadLetter(outcome.deadLetterReason)) {
      tally.failures.push(failureOf(row, "DEAD_LETTER", outcome.error));
    }
  } else if (outcome.outcome === "RETRY") {
    result.retried += 1;
    tally.failures.push(failureOf(row, "RETRY", outcome.error));
  } else if (outcome.error) {
    result.errors.push(String(outcome.error));
    return false;
  }
  if (outcome.terminalSplit) {
    result.deadLettered += 1;
    tally.failures.push(failureOf(row, "DEAD_LETTER", outcome.terminalSplit));
  }
  // A 429 drains the shared token bucket; further waves would only spend retries.
  return outcome.retryAfterMs === undefined;
}

/** One Sentry report and one ops-chat post for the run, never one per row. */
async function reportTick(tally: Tally): Promise<number> {
  const { result, failures, quota } = tally;
  if (quota.retrying + quota.exhausted > 0) {
    reportQuotaRefusal(quota, "relay");
  }
  // Expected skips are counted but never recorded as failures, so they never page.
  const deadLetters = failures.filter((f) => f.outcome === "DEAD_LETTER");
  if (failures.length > 0) {
    Sentry.captureException(
      new Error(
        `Notification outbox drain encountered ${failures.length} failure(s) (${deadLetters.length} dead-lettered, ${result.retried - quota.retrying} retried)`,
      ),
      {
        level: deadLetters.length > 0 ? "error" : "warning",
        tags: {
          subsystem: "novu",
          op: "drain-outbox",
          ...(deadLetters.length > 0 ? { outbox_dead_letter: "true" } : {}),
        },
        extra: {
          scanned: result.scanned,
          retried: result.retried,
          deadLettered: deadLetters.length,
          failures: failures.slice(0, 10),
        },
      },
    );
  }
  const alertable = deadLetters.length + quota.exhausted;
  if (alertable > 0) {
    const workflows = [...new Set(deadLetters.map((f) => f.workflowId))];
    if (quota.exhausted > 0) workflows.push("quota refused");
    await postOpsChat(
      `:rotating_light: Notification outbox dead-lettered ${alertable} row(s) (${workflows.join(", ")})`,
    );
  }
  return alertable;
}

/** Rows due a trigger at `now`; shared by the relay and the ticker's idle probe. */
function outboxDueWhere(now: Date): Prisma.NotificationOutboxWhereInput {
  return {
    AND: [
      {
        OR: [
          {
            status: "PENDING",
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
          },
          { status: "RETRY", nextRetryAt: { lte: now } },
        ],
      },
      { OR: [{ notBeforeAt: null }, { notBeforeAt: { lte: now } }] },
    ],
  };
}

/** Ticker idle probe; a skipped tick leaves the outbox gauges at their last value. */
export async function hasNotificationOutboxWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.notificationOutbox.findFirst({
    where: outboxDueWhere(now),
    select: { id: true },
  });
  return row !== null;
}

/** Up to `limit` due rows, urgent workflows first. */
async function readDueRows(
  store: NotificationOutboxStore,
  now: Date,
  limit: number,
): Promise<StagedTrigger[]> {
  const dueBatch = (
    workflowId: Prisma.StringFilter<"NotificationOutbox">,
    take: number,
  ) =>
    store.notificationOutbox.findMany({
      where: { AND: [outboxDueWhere(now), { workflowId }] },
      orderBy: [{ nextRetryAt: { sort: "asc", nulls: "first" } }],
      take,
      select: DUE_ROW_SELECT,
    });
  const urgentRows = await dueBatch({ in: [...URGENT_WORKFLOWS] }, limit);
  if (urgentRows.length >= limit) return urgentRows;
  return [
    ...urgentRows,
    ...(await dueBatch(
      { notIn: [...URGENT_WORKFLOWS] },
      limit - urgentRows.length,
    )),
  ];
}

/** Best-effort backlog gauges; never fails the run. */
async function recordGauges(store: NotificationOutboxStore): Promise<void> {
  if (typeof store.notificationOutbox.count !== "function") return;
  try {
    const [pendingCount, deadLetterCount] = await Promise.all([
      store.notificationOutbox.count({
        where: { status: { in: ["PENDING", "RETRY"] } },
      }),
      store.notificationOutbox.count({ where: DEAD_LETTER_BELL_WHERE }),
    ]);
    Sentry.metrics?.gauge?.("notifications.outbox.pending", pendingCount);
    Sentry.metrics?.gauge?.(
      "notifications.outbox.dead_letter",
      deadLetterCount,
    );
  } catch {
    // Best-effort metric gauge; never fail the drain tick.
  }
}

/** Single-tick worker; `now` and the store are injectable for the unit pins. */
export async function runNotificationDrainTick(params: {
  prisma: NotificationOutboxStore;
  now?: () => number;
  maxBatch?: number;
  /** Injectable attempt so the drain's own logic can be pinned without Novu. */
  attempt?: typeof attemptTrigger;
  /** The run's lease; once it aborts no further wave starts. */
  signal?: AbortSignal;
}): Promise<NotificationDrainResult> {
  const runBody = async (
    span?: Sentry.Span,
  ): Promise<NotificationDrainResult> => {
    const now = params.now ?? (() => Date.now());
    const nowDate = new Date(now());
    const tally: Tally = {
      result: {
        scanned: 0,
        sent: 0,
        retried: 0,
        deadLettered: 0,
        expired: 0,
        errors: [],
      },
      failures: [],
      quota: { retrying: 0, exhausted: 0 },
    };
    const { result } = tally;

    const dueRows = await readDueRows(
      params.prisma,
      nowDate,
      params.maxBatch ?? MAX_BATCH,
    );
    const sessionEnds = await legacySessionEnds(params.prisma, dueRows);
    const attempt = (row: StagedTrigger) =>
      (params.attempt ?? attemptTrigger)(row, {
        relay: true,
        now,
        suppressSentry: true,
        sessionEnd: sessionEnds.get(row.id),
      });
    const record = (row: StagedTrigger, outcome: AttemptResult) => {
      recordLag(row, nowDate);
      return tallyOutcome(tally, row, outcome);
    };

    if (dueRows.length > 0 && !params.signal?.aborted) {
      const startedAt = Date.now();
      const firstRow = dueRows[0];
      if (record(firstRow, await attempt(firstRow))) {
        const rest = dueRows.slice(1);
        for (let i = 0; i < rest.length; i += DRAIN_CONCURRENCY) {
          if (
            params.signal?.aborted ||
            Date.now() - startedAt > WAVE_START_BUDGET_MS
          ) {
            break;
          }
          const chunk = rest.slice(i, i + DRAIN_CONCURRENCY);
          const outcomes = await Promise.all(chunk.map(attempt));
          // Every outcome of the wave is recorded before deciding to stop.
          const verdicts = chunk.map((row, j) => record(row, outcomes[j]));
          if (verdicts.includes(false)) break;
        }
      }
    }

    const alertable = await reportTick(tally);

    span?.setAttributes?.({
      "outbox.scanned": result.scanned,
      "outbox.sent": result.sent,
      "outbox.retried": result.retried,
      "outbox.dead_lettered": result.deadLettered,
      "outbox.expired": result.expired,
    });
    Sentry.metrics?.count?.("notifications.outbox.drained", result.sent);
    Sentry.metrics?.count?.("notifications.outbox.retried", result.retried);
    Sentry.metrics?.count?.("notifications.outbox.dead_lettered", alertable);
    await recordGauges(params.prisma);

    return result;
  };

  if (typeof Sentry.startSpan === "function") {
    return Sentry.startSpan(
      { name: "notifications.outbox.drain", op: "queue.process" },
      runBody,
    );
  }
  return runBody(undefined);
}

// Fail-closed like the email relay (#1230): a held or unavailable lock pages
// rather than letting two replicas trigger every row twice; Novu's dedupe on
// the Idempotency-Key is the backstop, not the design.
export async function drainNotificationOutbox(opts?: {
  limit?: number;
}): Promise<NotificationDrainResult> {
  return withCronLock(
    "drain-notification-outbox",
    { failMode: "closed" },
    ({ signal }) =>
      runNotificationDrainTick({ prisma, maxBatch: opts?.limit, signal }),
  );
}
