/**
 * Moderation enforcement retry sweep (#1270).
 *
 * The moderation action route runs its Stream write best-effort: the ban row,
 * the session revocation, the cancellations and the refunds all commit, and if
 * Stream happens to be down (or the circuit breaker is open) the harasser's
 * existing chat token keeps working for up to an hour. The failure was recorded
 * in `ModerationAction.sideEffects` and then nothing ever retried it, because
 * the route's 409 idempotency guard — which is what stops a double refund —
 * also blocks the only path that could have re-run the Stream step.
 *
 * This sweep drains exactly that queue. It reuses the durability shape of
 * `sweep-stuck-webhook-events`: select the rows whose recorded outcome says
 * "failed", re-drive the same code the live path runs, write the new outcome
 * back, and stamp a terminal marker once a row has aged or been attempted past
 * its budget so a permanently broken one stops churning. The `sideEffects` JSON
 * IS the outbox — there is no second table to keep in step with it.
 *
 * Re-driving is safe because every Stream step is idempotent (see
 * applyStreamEnforcement) and because a step is skipped outright once the state
 * that justified it is gone: a lifted ban is never re-revoked.
 *
 * #1580 — the same queue carries a failed collaborator revocation
 * (`sideEffects.collaboratorRevocation`): the rows are REMOVED for good, so
 * the per-plan Stream removal is re-driven regardless of the ban's fate.
 *
 * A reject whose post-commit ending of the expert's unpaid sales failed
 * (`sideEffects.unpaidSales`) is re-driven too, while the expert stays
 * unverified; every ending is a CAS, so a re-run is safe.
 */
import type {
  CollaboratorType,
  ModerationActionType,
  ModerationReportType,
  Prisma,
  StreamRevocationKind,
} from "@prisma/client";
import type { AccessRevocationRow } from "@/lib/stream/access-revocation";
import type { SweepRun } from "@/lib/stream/live-voices";
import type { PlanRef } from "@/lib/collaborators/team";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import {
  isPublicExpertProfile,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";
import { nextRetryAt } from "@/lib/retry/backoff";
import { OUTBOX_DRAINABLE } from "@/lib/outbox/status";
import { removeErasedAccount } from "@/lib/compliance/erasure/account-removal";
import { runStreamDeletionStep } from "@/lib/compliance/erasure/stream-deletion";
import {
  hasUnscrubbedSentNotice,
  scrubSentCompletionNotices,
} from "@/lib/compliance/erasure/notices";
import {
  completeErasureRequestIfSettled,
  SETTLED_ERASURE_WHERE,
} from "@/lib/compliance/erasure/request-completion";
import {
  recordVendorStep,
  type VendorStepOutcome,
} from "@/lib/compliance/erasure/vendor-step";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import {
  startDeadlineShare,
  SWEEP_START_DEADLINE_MS,
} from "@/lib/cron/run-deadline";
import { createRunReport } from "@/lib/email/send-report";
import { reportSentryError } from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import {
  isUncappedRevocationKind,
  PAST_CAP_RETRY_MS,
  REVOCATION_ATTEMPT_CAP,
  UNCAPPED_REVOCATION_KINDS,
} from "@/lib/stream/revocation-retry-policy";
import {
  applyStreamEnforcement,
  restoreStreamAccess,
  streamErrorPrefix,
  type ModerationReportRef,
  type SideEffectSummary,
} from "@/lib/moderation/side-effects";

export interface ModerationRetryResult {
  success: boolean;
  scanned: number;
  /** The Stream step landed on this attempt. */
  recovered: number;
  /** Still failing; will be attempted again next run. */
  stillFailing: number;
  /** Terminally capped — out of attempts or too old for the retry to mean anything. */
  gaveUp: number;
  /** No longer applicable: the ban was lifted, so re-revoking would be harmful. */
  skipped: number;
  /** #1580 — collaborator Stream revocations that landed on this attempt. */
  collaboratorRecovered: number;
  /** Rejected experts' unpaid sales ended on this attempt. */
  unpaidSalesRecovered: number;
  /** #1593 — erasure requests whose owed Stream revocations were re-driven. */
  erasureRevocationsRecovered: number;
  /** Queued cancellation, collaborator and org-removal revocations that landed. */
  accessRevocationsRecovered: number;
  /** Owed Stream revocations and erasures left untouched because Stream's keys are missing or refused. */
  streamUnconfigured: number;
  errors: string[];
}

export interface ModerationRetryOptions {
  /** Attempts, counting the original one made by the action route. */
  maxAttempts?: number;
  /**
   * Past this age a retry stops being a repair. A ban whose Stream revocation
   * never landed in three days needs an operator, not a seventh attempt.
   */
  giveUpAfterHours?: number;
  limit?: number;
}

// Per-row give-ups and write failures collapse to one event per op per run.
const runFailures = createRunFailureReporter("moderation");

const MAX_ATTEMPTS = REVOCATION_ATTEMPT_CAP;

/** A claimed vendor erasure is not due again until a whole half-hourly run has passed it by. */
const VENDOR_CLAIM_MS = 45 * 60_000;

/** A seat or refund revocation is not started with less than this left before the run deadline. */
const MIN_SEAT_REVOCATION_SLICE_MS = 5_000;

/** How long the first Stream drain may start rows before the oldest vendor step gets its turn. */
const FIRST_STREAM_SLICE_MS = 7_000;

const RETRYABLE_ACTIONS: ModerationActionType[] = [
  "USER_BANNED",
  "USER_SUSPENDED",
  "CONTENT_REMOVED",
  "USER_REINSTATED",
];

/** A reject's ending is left to its own phase 2 this long before the sweep takes it. */
const UNPAID_SALES_GRACE_MS = 5 * 60_000;
/** The action rows' share of the start window; the rest is the Stream drain's. */
const ACTION_ROWS_START_SHARE = 0.5;

// `stream: "failed"` and `collaboratorRevocation: "failed"` are the queue; a
// capped row is marked "gave_up" and so falls out of this selector by construction.
const failedEnforcementWhere = (
  now: Date,
): Prisma.ModerationActionWhereInput => ({
  OR: [
    {
      actionType: { in: RETRYABLE_ACTIONS },
      OR: [
        { sideEffects: { path: ["stream"], equals: "failed" } },
        {
          sideEffects: { path: ["collaboratorRevocation"], equals: "failed" },
        },
      ],
    },
    {
      actionType: "PROFILE_UNVERIFIED",
      sideEffects: { path: ["unpaidSales"], equals: "failed" },
      createdAt: { lt: new Date(now.getTime() - UNPAID_SALES_GRACE_MS) },
    },
  ],
});

/** Owed revocations due now; a capped kind past the attempt budget already wrote its give-up. The scheduling gauge reads it too. */
export function streamRevocationDueWhere(
  now: Date,
): Prisma.StreamRevocationOutboxWhereInput {
  return {
    status: { in: [...OUTBOX_DRAINABLE] },
    AND: [
      {
        OR: [
          { attempts: { lt: MAX_ATTEMPTS } },
          { kind: { in: [...UNCAPPED_REVOCATION_KINDS] } },
        ],
      },
      { OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
    ],
  };
}

function vendorErasureDueWhere(
  now: Date,
): Prisma.VendorErasureOutboxWhereInput {
  return {
    status: { in: [...OUTBOX_DRAINABLE] },
    attempts: { lt: MAX_ATTEMPTS },
    OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
  };
}

/** Ticker idle probe: a failed enforcement, an owed revocation, a vendor erasure due now, an erasure request left to complete, or a sent completion notice to scrub. */
export async function hasModerationRetryWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const action = await db.moderationAction.findFirst({
    where: failedEnforcementWhere(now),
    select: { id: true },
  });
  if (action) return true;
  if (outOfTime()) return true;
  const revocation = await db.streamRevocationOutbox.findFirst({
    where: streamRevocationDueWhere(now),
    select: { id: true },
  });
  if (revocation) return true;
  if (outOfTime()) return true;
  const erasure = await db.vendorErasureOutbox.findFirst({
    where: vendorErasureDueWhere(now),
    select: { id: true },
  });
  if (erasure) return true;
  if (outOfTime()) return true;
  const settled = await db.erasureRequest.findFirst({
    where: SETTLED_ERASURE_WHERE,
    select: { id: true },
  });
  if (settled) return true;
  if (outOfTime()) return true;
  return hasUnscrubbedSentNotice(db);
}

type ActionRow = {
  id: string;
  actionType: ModerationActionType;
  createdAt: Date;
  takenById: string | null;
  sideEffects: unknown;
  report: {
    id: string;
    type: ModerationReportType;
    targetUserId: string;
    reviewId: string | null;
    streamMessageId: string | null;
    streamChannelCid: string | null;
  };
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function summaryOf(row: ActionRow): SideEffectSummary {
  return (row.sideEffects ?? {}) as SideEffectSummary;
}

function reportRefOf(row: ActionRow): ModerationReportRef {
  return {
    id: row.report.id,
    type: row.report.type,
    targetUserId: row.report.targetUserId,
    reviewId: row.report.reviewId,
    streamMessageId: row.report.streamMessageId,
    // #1270 review — the delete needs the channel too. Selecting only the id
    // meant the re-drive could not address the message it was retrying.
    streamChannelCid: row.report.streamChannelCid,
  };
}

async function writeSummary(
  actionId: string,
  summary: SideEffectSummary,
): Promise<void> {
  await prisma.moderationAction.update({
    where: { id: actionId },
    // NOT structuredClone (Sonar S7784) — see the note in
    // lib/moderation/side-effects.ts. Optional fields must be dropped, not
    // preserved as `undefined`, for Prisma's InputJsonValue.
    data: { sideEffects: JSON.parse(JSON.stringify(summary)) },
  });
}

/**
 * Is the account state that justified this Stream step still in force?
 *
 * A ban that has since been lifted must not be re-enforced — re-revoking a
 * reinstated user's tokens would kick them out of chat all over again, which is
 * the very defect the reinstatement was undoing. A suspension whose `banExpires`
 * has passed is over for the same reason, even though the column stays `true`
 * until the target next signs in and the auth plugin clears it lazily.
 */
async function stillApplicable(row: ActionRow): Promise<boolean> {
  if (row.actionType === "CONTENT_REMOVED") return true;
  if (row.actionType === "USER_REINSTATED") return true;

  const user = await prisma.user.findUnique({
    where: { id: row.report.targetUserId },
    select: { banned: true, banExpires: true },
  });
  if (!user?.banned) return false;
  return !(user.banExpires && user.banExpires.getTime() <= Date.now());
}

// #476 — every scheduled entry shares one mutual exclusion. Fail-closed: two
// concurrent sweeps could both read `attempts: 2` and burn the budget twice.
export async function retryModerationEnforcement(
  opts: ModerationRetryOptions = {},
): Promise<ModerationRetryResult> {
  // Flush inside the lock: a call refused by the lock never flushes the
  // running sweep's failures.
  return withCronLock(
    "drain-vendor-revocations",
    { failMode: "closed" },
    async () => {
      try {
        return await retryModerationEnforcementUnlocked(opts);
      } finally {
        runFailures.flush();
      }
    },
  );
}

async function retryModerationEnforcementUnlocked(
  opts: ModerationRetryOptions = {},
): Promise<ModerationRetryResult> {
  const runStartedAt = Date.now();
  const maxAttempts = opts.maxAttempts ?? 6;
  const giveUpAfterHours = opts.giveUpAfterHours ?? 72;
  const limit = opts.limit ?? 100;
  const giveUpOlderThan = new Date(Date.now() - giveUpAfterHours * 3_600_000);

  const rows = (await prisma.moderationAction.findMany({
    where: failedEnforcementWhere(new Date(runStartedAt)),
    select: {
      id: true,
      actionType: true,
      createdAt: true,
      takenById: true,
      sideEffects: true,
      report: {
        select: {
          id: true,
          type: true,
          targetUserId: true,
          reviewId: true,
          streamMessageId: true,
          streamChannelCid: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: limit,
  })) as ActionRow[];

  const result: ModerationRetryResult = {
    success: true,
    scanned: rows.length,
    recovered: 0,
    stillFailing: 0,
    gaveUp: 0,
    skipped: 0,
    collaboratorRecovered: 0,
    unpaidSalesRecovered: 0,
    erasureRevocationsRecovered: 0,
    accessRevocationsRecovered: 0,
    streamUnconfigured: 0,
    errors: [],
  };

  const rowsOutOfTime = startDeadlineShare(
    ACTION_ROWS_START_SHARE,
    runStartedAt,
  );
  const runDeadlineMs = runStartedAt + SWEEP_START_DEADLINE_MS;
  const settledRequestIds = new Set<string>();
  // One drain's failure is reported once a run and leaves the others their turn.
  const attempt = async (drain: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      result.errors.push(`${drain}: ${errMsg(error)}`);
      runFailures.add("drain-failed", error, { drain });
    }
  };
  const drainStream = (startUntilMs: number) =>
    attempt("Stream revocations", () =>
      drainErasureRevocations(
        result,
        limit,
        settledRequestIds,
        runDeadlineMs,
        startUntilMs,
      ),
    );
  const drainVendors = (
    steps: Awaited<ReturnType<typeof dueVendorErasureSteps>>,
    startUntilMs: number,
  ) =>
    drainVendorErasureRetries(steps, result, settledRequestIds, startUntilMs);

  // One thing at a time: on a one-connection pool, work run side by side times out waiting.
  try {
    await attempt("moderation actions", async () => {
      for (const row of rows) {
        // An unstarted row stays failed and due; the drains below still get their start window.
        if (rowsOutOfTime()) break;
        const summary = summaryOf(row);
        const budget = {
          maxAttempts,
          giveUpOlderThan,
          outOfTime: rowsOutOfTime,
        };
        if (summary.stream === "failed")
          await retryOne(row, summary, budget, result);
        if (summary.collaboratorRevocation === "failed") {
          await retryCollaboratorRevocation(row, summary, budget, result);
        }
        if (summary.unpaidSales === "failed") {
          await retryUnpaidSalesEnding(row, summary, budget, result);
        }
      }
    });

    // The erasure scrub records the Stream revocations and vendor erasures it could not land;
    // there is no erasure sweep of its own, so this one drains them.
    const { isStreamConfigured } = await import("@/lib/stream-client");
    const streamReady = isStreamConfigured();
    // Revocations first, so a slow file deletion cannot hold one up; then the oldest vendor
    // step whatever is left of the run, so a busy Stream queue cannot hold that up.
    if (streamReady) await drainStream(Date.now() + FIRST_STREAM_SLICE_MS);
    let vendorSteps: Awaited<ReturnType<typeof dueVendorErasureSteps>> = [];
    await attempt("vendor steps", async () => {
      vendorSteps = await dueVendorErasureSteps(result, limit, streamReady);
      await drainVendors(vendorSteps.slice(0, 1), Number.POSITIVE_INFINITY);
    });
    if (streamReady) {
      await drainStream(runDeadlineMs);
    } else {
      await attempt("Stream revocations", async () => {
        result.streamUnconfigured += await prisma.streamRevocationOutbox.count({
          where: streamRevocationDueWhere(new Date()),
        });
      });
    }
    await attempt("vendor steps", () =>
      drainVendors(vendorSteps.slice(1), runDeadlineMs),
    );
  } finally {
    await finalizeCompletedErasureRequests(settledRequestIds, limit);
    // After the completions, so a notice one of them staged and sent inline is scrubbed this run.
    await attempt("completion notices", async () => {
      await scrubSentCompletionNotices(prisma, limit);
    });
  }
  if (result.streamUnconfigured > 0) await reportStreamUnconfigured(result);

  // #1270 review — a sweep that left enforcement unlanded did not succeed.
  // `jobs/` reads this to decide the workflow's exit code.
  result.success = result.errors.length === 0 && result.gaveUp === 0;

  return result;
}

/** The rows were not attempted, so they keep their attempts and stay due; Sentry hears once a day across instances. */
async function reportStreamUnconfigured(
  result: ModerationRetryResult,
): Promise<void> {
  const message = `Stream not configured: ${result.streamUnconfigured} owed Stream revocations or erasures left pending`;
  result.errors.push(message);
  console.warn(
    JSON.stringify({
      event: "cron.config-skip",
      job: "drain-vendor-revocations",
      skipped: "Stream not configured",
      rows: result.streamUnconfigured,
    }),
  );
  await reportStandingFinding(
    {
      key: "drain-vendor-revocations:stream-unconfigured",
      ids: ["stream-keys"],
      message: "Stream not configured: owed Stream revocations stay pending",
    },
    () =>
      reportSentryError(new Error(message), {
        subsystem: "moderation",
        op: "stream-unconfigured",
        level: "warning",
        extra: { rows: result.streamUnconfigured },
      }),
  );
}

async function executeErasureRevocationRow(
  row: {
    planType: string | null;
    planId: string;
    userId: string;
  },
  deps: {
    driveCollaboratorRevocation: (
      ref: PlanRef,
      userId: string,
      deadlineMs: number,
    ) => Promise<string | null>;
  },
): Promise<string | null> {
  if (!row.planType) return "Erasure retry has no plan type";
  const planType = row.planType === "WEBINAR" ? "webinar" : "class";
  try {
    return await deps.driveCollaboratorRevocation(
      { planType, planId: row.planId },
      row.userId,
      Number.POSITIVE_INFINITY,
    );
  } catch (error_) {
    return errMsg(error_);
  }
}

/** How one attempt at an owed Stream revocation or vendor step was recorded. */
type RecordedAttempt = {
  rowId: string;
  erasureRequestId: string | null;
  errorLabel: string;
  error: string | null;
  attempts: number;
  gaveUp: boolean;
  recovered: "erasureRevocationsRecovered" | "accessRevocationsRecovered";
  /** The failed attempt that is reported; attempts only grow, so a row is reported once. */
  reportAt: number;
};

/** Counts a recorded attempt into the run's result and its give-up reports. */
function countRecordedAttempt(
  attempt: RecordedAttempt,
  result: ModerationRetryResult,
  settledRequestIds: Set<string>,
): void {
  const { rowId, error, errorLabel, attempts } = attempt;
  if (!error) {
    result[attempt.recovered]++;
    if (attempt.erasureRequestId) {
      settledRequestIds.add(attempt.erasureRequestId);
    }
    return;
  }
  if (attempt.gaveUp) {
    result.gaveUp++;
    runFailures.add(
      "erasure-retry-gave-up",
      new Error(`${errorLabel} retry gave up`),
      { rowId, attempts, lastError: error },
      { level: "error" },
    );
  } else {
    result.stillFailing++;
    if (attempts === attempt.reportAt) {
      runFailures.add(
        "revocation-past-cap",
        new Error(`${errorLabel} is still owed after ${attempts} attempts`),
        { rowId, attempts, lastError: error },
        { level: "error" },
      );
    }
  }
  result.errors.push(`${errorLabel} ${rowId}: ${error}`);
}

/** The state a revocation attempt leaves, computed from the attempt count it read. */
function revocationWrite(
  seenAttempts: number,
  error: string | null,
  uncapped: boolean,
  now: Date,
) {
  const attempts = seenAttempts + 1;
  if (!error) {
    return { status: "SENT" as const, attempts, completedAt: now };
  }
  const pastCap = attempts >= MAX_ATTEMPTS;
  const gaveUp = pastCap && !uncapped;
  const retryAt = pastCap
    ? new Date(now.getTime() + PAST_CAP_RETRY_MS)
    : nextRetryAt(attempts, now);
  return {
    status: gaveUp ? ("DEAD_LETTER" as const) : ("RETRY" as const),
    attempts,
    lastError: error,
    nextRetryAt: gaveUp ? null : retryAt,
  };
}

function revocationLabel(kind: StreamRevocationKind): string {
  if (kind === "ERASURE_REVOKE") return "erasure-revoke";
  return kind === "RECORDING_STOP" ? "recording-stop" : "access-revoke";
}

async function recordRevocationOutcome(params: {
  row: {
    id: string;
    kind: StreamRevocationKind;
    attempts: number;
    nextRetryAt: Date | null;
    erasureRequestId: string | null;
  };
  error: string | null;
  now: Date;
  result: ModerationRetryResult;
  settledRequestIds: Set<string>;
}): Promise<void> {
  const { row, error, now, result, settledRequestIds } = params;
  const isErasure = row.kind === "ERASURE_REVOKE";
  // Written only over the state this attempt read. The inline drive settles SENT without moving
  // the generation (`attempts`, `nextRetryAt`), so the status fences it too.
  const data = revocationWrite(
    row.attempts,
    error,
    isUncappedRevocationKind(row.kind),
    now,
  );
  const { count } = await prisma.streamRevocationOutbox.updateMany({
    where: {
      id: row.id,
      status: { in: [...OUTBOX_DRAINABLE] },
      attempts: row.attempts,
      nextRetryAt: row.nextRetryAt,
    },
    data,
  });
  if (count === 0) {
    // Re-armed or settled by another writer during this attempt; nothing here to record.
    console.warn(
      JSON.stringify({ event: "access_revocation_rearmed", rowId: row.id }),
    );
    return;
  }
  countRecordedAttempt(
    {
      rowId: row.id,
      erasureRequestId: row.erasureRequestId,
      errorLabel: revocationLabel(row.kind),
      error,
      attempts: data.attempts,
      gaveUp: data.status === "DEAD_LETTER",
      recovered: isErasure
        ? "erasureRevocationsRecovered"
        : "accessRevocationsRecovered",
      // Its own request already tried, and someone may be heard in it: staff hear at the first miss.
      reportAt: row.kind === "RECORDING_STOP" ? 1 : MAX_ATTEMPTS,
    },
    result,
    settledRequestIds,
  );
}

function canStartRevocationRow(
  kind: StreamRevocationKind,
  runDeadlineMs: number,
): boolean {
  const remainingMs = runDeadlineMs - Date.now();
  if (remainingMs <= 0) return false;
  const isSeatKind =
    kind === "SEAT_ACCESS_REVOKE" ||
    kind === "REFUND_ACCESS_REVOKE" ||
    kind === "CONDUCT_CALL_BLOCK" ||
    kind === "COLLAB_REVOKE" ||
    kind === "RECORDING_STOP" ||
    kind === "RECORDING_START_CHECK" ||
    kind === "CLASS_VOICE_CHECK";
  return !isSeatKind || remainingMs >= MIN_SEAT_REVOCATION_SLICE_MS;
}

type RevocationDrainRow = {
  kind: StreamRevocationKind;
  planType: CollaboratorType | null;
  planId: string;
  userId: string | null;
  createdAt: Date;
  nextRetryAt: Date | null;
  erasureRequest: { userId: string | null } | null;
};

type RevocationDrainDeps = Parameters<typeof executeErasureRevocationRow>[1] & {
  redriveAccessRevocation: (
    row: AccessRevocationRow,
    opts: SweepRun,
  ) => Promise<string | null>;
};

async function redriveRevocationRow(
  row: RevocationDrainRow,
  deps: RevocationDrainDeps,
  runDeadlineMs: number,
): Promise<string | null> {
  const { kind } = row;
  if (kind === "ERASURE_REVOKE") {
    return row.erasureRequest?.userId
      ? executeErasureRevocationRow(
          { ...row, userId: row.erasureRequest.userId },
          deps,
        )
      : "Erasure retry has no user";
  }
  if (!row.userId) return `${kind} retry has no user`;
  return deps
    .redriveAccessRevocation(
      { ...row, kind, userId: row.userId },
      { deadlineMs: runDeadlineMs, failures: runFailures },
    )
    .catch((error_: unknown) => errMsg(error_));
}

/**
 * Stops starting rows at `startUntilMs` or `runDeadlineMs`, and before a seat, refund or block
 * row once less than its minimum slice is left; an unstarted row stays due for the next run.
 */
async function drainErasureRevocations(
  result: ModerationRetryResult,
  limit: number,
  settledRequestIds: Set<string>,
  runDeadlineMs: number,
  startUntilMs: number,
): Promise<void> {
  if (!prisma.streamRevocationOutbox?.findMany) return;
  const now = new Date();
  // The outbox `scrubUser` writes inside its own transaction; a row is owed
  // until SENT, and RETRY rows wait out their backoff slot.
  const rows = await prisma.streamRevocationOutbox.findMany({
    where: streamRevocationDueWhere(now),
    select: {
      id: true,
      kind: true,
      erasureRequestId: true,
      userId: true,
      planType: true,
      planId: true,
      attempts: true,
      nextRetryAt: true,
      createdAt: true,
      erasureRequest: { select: { userId: true } },
    },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  if (rows.length === 0) return;

  const { driveCollaboratorRevocation } =
    await import("@/lib/stream/collaborator-access");
  const { redriveAccessRevocation } =
    await import("@/lib/stream/access-revocation");
  const deps = {
    driveCollaboratorRevocation,
    redriveAccessRevocation,
  };
  for (const row of rows) {
    if (Date.now() >= startUntilMs) return;
    if (!canStartRevocationRow(row.kind, runDeadlineMs)) return;
    await recordRevocationOutcome({
      row,
      error: await redriveRevocationRow(row, deps, runDeadlineMs),
      now,
      result,
      settledRequestIds,
    });
  }
}

type RazorpayRetryPayload = {
  customerId?: string | null;
  payoutAccounts?: {
    razorpayContactId: string | null;
    razorpayFundAccId: string | null;
  }[];
};

/** The vendor steps due now, oldest first, counting the STREAM ones left unattempted. */
async function dueVendorErasureSteps(
  result: ModerationRetryResult,
  limit: number,
  streamReady: boolean,
) {
  if (!prisma.vendorErasureOutbox?.findMany) return [];
  const now = new Date();
  // Unattemptable STREAM rows are counted, not fetched, so they cannot fill the page ahead of other vendors.
  if (!streamReady) {
    result.streamUnconfigured += await prisma.vendorErasureOutbox.count({
      where: { ...vendorErasureDueWhere(now), vendor: "STREAM" },
    });
  }
  return prisma.vendorErasureOutbox.findMany({
    where: streamReady
      ? vendorErasureDueWhere(now)
      : { ...vendorErasureDueWhere(now), vendor: { not: "STREAM" } },
    select: {
      id: true,
      erasureRequestId: true,
      vendor: true,
      vendorRef: true,
      payload: true,
      status: true,
      attempts: true,
      nextRetryAt: true,
      createdAt: true,
    },
    // A claim moves a step behind the others, so one whose pass never ends cannot hold them up.
    orderBy: [
      { nextRetryAt: { sort: "asc", nulls: "first" } },
      { createdAt: "asc" },
      // ACCOUNT is declared last, so a request's account row is reached after its other steps.
      { vendor: "asc" },
    ],
    take: limit,
  });
}

/** Claims and re-drives each step, stopping before one that would start past `runDeadlineMs`. */
async function drainVendorErasureRetries(
  rows: Awaited<ReturnType<typeof dueVendorErasureSteps>>,
  result: ModerationRetryResult,
  settledRequestIds: Set<string>,
  runDeadlineMs: number,
): Promise<void> {
  if (rows.length === 0) return;
  const now = new Date();

  const {
    offboardNotificationVendor,
    offboardPaymentVendors,
    redriveErasedUserStoredFiles,
    streamPrincipalCalls,
  } = await import("@/lib/compliance/erasure/scrub-user");

  for (const row of rows) {
    if (Date.now() >= runDeadlineMs) return;
    const { id, status, attempts, nextRetryAt: dueAt } = row;
    const claimed = await prisma.vendorErasureOutbox.updateMany({
      where: { id, status, attempts, nextRetryAt: dueAt },
      data: { nextRetryAt: new Date(Date.now() + VENDOR_CLAIM_MS) },
    });
    if (claimed.count === 0) continue;
    const targetUserId = row.vendorRef;
    let outcome: VendorStepOutcome;
    try {
      let failures: string[] = [];
      if (row.vendor === "NOVU") {
        failures = await offboardNotificationVendor(targetUserId);
      } else if (row.vendor === "RAZORPAY") {
        const payload = (row.payload ?? {}) as RazorpayRetryPayload;
        failures = await offboardPaymentVendors(prisma, {
          userId: targetUserId,
          razorpayCustomerId: payload.customerId ?? null,
          payoutAccounts: payload.payoutAccounts ?? [],
        });
      }
      if (row.vendor === "STREAM") {
        outcome = await runStreamDeletionStep(
          prisma,
          { erasureRequestId: row.erasureRequestId, userId: targetUserId },
          now,
          streamPrincipalCalls,
        );
      } else if (row.vendor === "STORAGE") {
        outcome = await redriveErasedUserStoredFiles(
          prisma,
          targetUserId,
          row.createdAt,
        );
      } else if (row.vendor === "ACCOUNT") {
        outcome = await removeErasedAccount(
          prisma,
          row.erasureRequestId,
          targetUserId,
          now,
        );
      } else if (failures.length > 0) {
        outcome = { kind: "failed", error: failures.join("; ") };
      } else {
        outcome = { kind: "sent" };
      }
    } catch (error_) {
      outcome = { kind: "failed", error: errMsg(error_) };
    }

    const recorded = await recordVendorStep(
      prisma,
      {
        erasureRequestId: row.erasureRequestId,
        vendor: row.vendor,
        vendorRef: row.vendorRef,
      },
      outcome,
      now,
    );
    // A held step waits for its own due time; it neither failed nor recovered.
    if (!recorded || outcome.kind === "held") continue;
    countRecordedAttempt(
      {
        rowId: row.id,
        erasureRequestId: row.erasureRequestId,
        errorLabel: `vendor-erasure ${row.vendor.toLowerCase()}`,
        error: outcome.kind === "failed" ? outcome.error : null,
        attempts: recorded.attempts,
        gaveUp: recorded.status === "DEAD_LETTER",
        recovered: "erasureRevocationsRecovered",
        reportAt: MAX_ATTEMPTS,
      },
      result,
      settledRequestIds,
    );
  }
}

async function finalizeCompletedErasureRequests(
  settledRequestIds: Set<string>,
  limit: number,
): Promise<void> {
  if (!prisma.erasureRequest) return;
  const now = new Date();
  // Read from the rows too: an earlier run may have stopped before its own completions.
  const left = await prisma.erasureRequest.findMany({
    where: SETTLED_ERASURE_WHERE,
    select: { id: true },
    orderBy: { requestedAt: "asc" },
    take: limit,
  });
  // The completion notices' send failures reach Sentry once for the sweep, also when it stops early.
  const report = createRunReport();
  try {
    for (const erasureRequestId of new Set([
      ...settledRequestIds,
      ...left.map(({ id }) => id),
    ])) {
      // A dead-lettered leg is still owed: the vendor never confirmed the erasure.
      await completeErasureRequestIfSettled(
        prisma,
        erasureRequestId,
        now,
        undefined,
        report,
      );
    }
  } finally {
    report.flush();
  }
}

type Budget = {
  maxAttempts: number;
  giveUpOlderThan: Date;
  /** Stops new gateway reads inside an ending. */
  outOfTime: () => boolean;
};

async function retryOne(
  row: ActionRow,
  summary: SideEffectSummary,
  budget: Budget,
  result: ModerationRetryResult,
): Promise<void> {
  const attempts = summary.streamAttempts ?? 1;

  if (
    attempts >= budget.maxAttempts ||
    row.createdAt < budget.giveUpOlderThan
  ) {
    await cap(row, summary, result, "out of retry budget");
    return;
  }

  let applicable: boolean;
  try {
    applicable = await stillApplicable(row);
  } catch (error) {
    result.stillFailing++;
    result.errors.push(`${row.id}: ${errMsg(error)}`);
    return;
  }
  if (!applicable) {
    // Not a failure and not a success: the enforcement was reversed while the
    // Stream step was still owed, so there is nothing left to enforce.
    summary.stream = "skipped";
    summary.errors = appendNote(
      summary.errors,
      "stream: not retried — the ban was lifted before the retry ran",
    );
    await writeSummary(row.id, summary).catch(captureRetryError);
    result.skipped++;
    return;
  }

  try {
    if (row.actionType === "USER_REINSTATED") {
      await restoreStreamAccess(row.report.targetUserId);
    } else {
      await applyStreamEnforcement(
        row.actionType,
        reportRefOf(row),
        row.createdAt,
      );
    }
    summary.stream = "ok";
    summary.streamAttempts = attempts + 1;
    await writeSummary(row.id, summary);
    result.recovered++;
    console.log(`✅ Re-drove moderation enforcement for action ${row.id}`);
  } catch (error) {
    summary.stream = "failed";
    summary.streamAttempts = attempts + 1;
    summary.errors = appendNote(
      summary.errors,
      `${streamErrorPrefix(row.actionType)}: ${errMsg(error)} (attempt ${attempts + 1})`,
    );
    await writeSummary(row.id, summary).catch(captureRetryError);
    result.stillFailing++;
    result.errors.push(`${row.id}: ${errMsg(error)}`);
  }
}

/**
 * Re-drives the collaborator revocation for every plan the action flipped.
 * Always applicable: the rows are REMOVED whatever became of the ban, and the
 * Stream removal is idempotent. Shares the attempt and age budget above.
 */
async function retryCollaboratorRevocation(
  row: ActionRow,
  summary: SideEffectSummary,
  budget: Budget,
  result: ModerationRetryResult,
): Promise<void> {
  const attempts = summary.collaboratorRevocationAttempts ?? 1;
  const plans = summary.collaborationsRemoved ?? [];

  if (
    attempts >= budget.maxAttempts ||
    row.createdAt < budget.giveUpOlderThan
  ) {
    summary.collaboratorRevocation = "gave_up";
    summary.errors = appendNote(
      summary.errors,
      "collaborator-revoke: gave up — out of retry budget",
    );
    await writeSummary(row.id, summary).catch(captureRetryError);
    result.gaveUp++;
    result.errors.push(`${row.id}: collaborator-revoke gave up`);
    runFailures.add(
      "collaborator-revocation-gave-up",
      new Error("Collaborator revocation gave up"),
      { actionId: row.id, actionType: row.actionType },
      { level: "error" },
    );
    return;
  }

  // Lazy, as in side-effects.ts: only a row with plans needs Stream.
  const { driveCollaboratorRevocation } =
    await import("@/lib/stream/collaborator-access");
  const failed: string[] = [];
  for (const { planType, planId } of plans) {
    try {
      const error = await driveCollaboratorRevocation(
        { planType, planId },
        row.report.targetUserId,
        Number.POSITIVE_INFINITY,
      );
      if (error) failed.push(`${planType}:${planId}`);
    } catch (error) {
      failed.push(`${planType}:${planId} (${errMsg(error)})`);
    }
  }

  summary.collaboratorRevocationAttempts = attempts + 1;
  if (failed.length === 0) {
    summary.collaboratorRevocation = "ok";
    await writeSummary(row.id, summary);
    result.collaboratorRecovered++;
    console.log(`✅ Re-drove collaborator revocation for action ${row.id}`);
    return;
  }
  summary.collaboratorRevocation = "failed";
  summary.errors = appendNote(
    summary.errors,
    `collaborator-revoke: ${failed.join(", ")} (attempt ${attempts + 1})`,
  );
  await writeSummary(row.id, summary).catch(captureRetryError);
  result.stillFailing++;
  result.errors.push(`${row.id}: collaborator-revoke ${failed.join(", ")}`);
}

/**
 * Re-runs a reject's ending of the expert's unpaid sales. Skipped once the
 * expert is verified again (their sales are live again); shares the budget above.
 */
async function retryUnpaidSalesEnding(
  row: ActionRow,
  summary: SideEffectSummary,
  budget: Budget,
  result: ModerationRetryResult,
): Promise<void> {
  const attempts = summary.unpaidSalesAttempts ?? 1;
  const expertProfileId = summary.unverifiedExpertProfileId;
  if (
    !expertProfileId ||
    attempts >= budget.maxAttempts ||
    row.createdAt < budget.giveUpOlderThan
  ) {
    summary.unpaidSales = "gave_up";
    summary.errors = appendNote(
      summary.errors,
      "unpaidSales: gave up — out of retry budget",
    );
    await writeSummary(row.id, summary).catch(captureRetryError);
    result.gaveUp++;
    result.errors.push(`${row.id}: unpaid-sales ending gave up`);
    runFailures.add(
      "unpaid-sales-ending-gave-up",
      new Error("Unpaid-sales ending gave up"),
      { actionId: row.id },
      { level: "error" },
    );
    return;
  }

  let profile;
  try {
    profile = await prisma.expertProfile.findUnique({
      where: { id: expertProfileId },
      select: publicProfileFacts,
    });
  } catch (error) {
    // Left as it is: still failed, still due, its attempts unspent.
    result.errors.push(
      `${row.id}: unpaid-sales standing read ${errMsg(error)}`,
    );
    return;
  }
  if (!profile || isPublicExpertProfile(profile)) {
    summary.unpaidSales = "skipped";
    summary.errors = appendNote(
      summary.errors,
      "unpaidSales: not retried — the expert is verified again",
    );
    await writeSummary(row.id, summary).catch(captureRetryError);
    result.skipped++;
    return;
  }

  summary.unpaidSalesAttempts = attempts + 1;
  try {
    // Lazy: the booking and gateway graph loads only for a row that needs it.
    const { endUnverifiedExpertSales } =
      await import("@/lib/booking/unverified-expert-notices");
    // The learner notices are staged in their outboxes; the drain delivers them.
    const outcome = await endUnverifiedExpertSales({
      expertProfileId,
      actorUserId: row.takenById ?? row.report.targetUserId,
      outOfTime: budget.outOfTime,
    });
    summary.payLinksClosed = outcome.payLinksClosed;
    summary.requestsDeclined = outcome.requestsDeclined;
    summary.trialHoldsReleased = outcome.trialHoldsReleased;
    summary.seatsReleased = outcome.seatsReleased;
    summary.salesKept = outcome.salesKept;
    if (outcome.skipped) {
      summary.unpaidSales = "skipped";
      await writeSummary(row.id, summary);
      result.skipped++;
      return;
    }
    if (!outcome.complete) {
      // Orders left unread for time; the next run ends the rest.
      summary.unpaidSales = "failed";
      await writeSummary(row.id, summary);
      result.stillFailing++;
      return;
    }
    summary.unpaidSales = "ok";
    await writeSummary(row.id, summary);
    result.unpaidSalesRecovered++;
  } catch (error) {
    summary.unpaidSales = "failed";
    summary.errors = appendNote(
      summary.errors,
      `unpaidSales: ${errMsg(error)} (attempt ${attempts + 1})`,
    );
    await writeSummary(row.id, summary).catch(captureRetryError);
    result.stillFailing++;
    result.errors.push(`${row.id}: unpaid-sales ending ${errMsg(error)}`);
  }
}

async function cap(
  row: ActionRow,
  summary: SideEffectSummary,
  result: ModerationRetryResult,
  reason: string,
): Promise<void> {
  summary.stream = "gave_up";
  summary.errors = appendNote(
    summary.errors,
    `${streamErrorPrefix(row.actionType)}: gave up — ${reason}`,
  );
  await writeSummary(row.id, summary).catch(captureRetryError);
  result.gaveUp++;
  result.errors.push(`${row.id}: gave up — ${reason}`);
  // A capped row means an account is enforced in the database and unenforced on
  // Stream, indefinitely. That needs a human, so it pages.
  runFailures.add(
    "enforcement-gave-up",
    new Error("Moderation enforcement gave up"),
    { actionId: row.id, actionType: row.actionType },
    { level: "error" },
  );
}

// Keep the whole attempt history rather than overwriting: which attempt started
// failing, and how the message changed, is what tells an operator whether this
// is an outage or a permanently bad row.
function appendNote(errors: string[] | undefined, note: string): string[] {
  return [...(errors ?? []), note];
}

function captureRetryError(error: unknown): void {
  runFailures.add("write-summary", error);
}
