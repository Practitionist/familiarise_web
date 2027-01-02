/**
 * Ends the moves nobody answered by their deadline (`computeProposalExpiry`:
 * the earlier of 72 hours and 24 hours before the first session). The booking
 * kept its time all along, so the request closes and both parties hear it.
 *
 * A move opened by a build that released its sessions first is put back here;
 * when its original time was taken meanwhile, it closes without that, the
 * sessions stay released for the expert to place, and a person is told.
 *
 * Registered in lib/cron/cleanup-registry.ts; runs on the 15-minute ticker.
 */

import * as Sentry from "@sentry/nextjs";
import prisma, { type Tx, type PrismaLike } from "../../lib/prisma";
import {
  RESCHEDULE_OPEN_STATUSES,
  transitionRescheduleRequest,
} from "@/lib/booking/transitions";
import {
  isRestoreMiss,
  parkParentForUnrestoredEnding,
  reportPartialRestore,
  restoreRescheduledBooking,
  type RestorableRequest,
} from "@/lib/booking/reschedule-restore";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline } from "@/lib/cron/run-deadline";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { errorMessageOf, reportSentryError } from "@/lib/observability/report";
import {
  sendMoveNotices,
  stageMoveEnding,
} from "@/lib/booking/reschedule-outcome-notice";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  AppointmentBusyError,
  withAppointmentLock,
} from "@/utils/appointmentlock";

export interface RescheduleProposalExpiryResult {
  success: boolean;
  proposalsExpired: number;
  /** Expired, but the original time was taken, so the slots stay released. */
  proposalsExpiredUnrestored: number;
  /** The run stopped on its budget or deadline with lapsed proposals left. */
  hasMore: boolean;
  errors: string[];
  timestamp: string;
}

// #476 — locked at the core so every entry (GH Actions / HTTP) shares one
// mutual exclusion; fail-open because the work is idempotent.
//
// `maxPerRun` is the Netlify ticker's bite (#1583 P1). It bounds a RUN rather
// than a batch: the cohort is a loop of 500-row batches, so 4 × 500 is 2,000
// per-row transactions with an appointment lock and a restore each, against a
// 20 s abort. Every row leaves the cohort on EXPIRED and there is no persisted
// cursor, so a smaller cap is a budget and not a drop.
export async function expireRescheduleProposals(opts?: {
  maxPerRun?: number;
}): Promise<RescheduleProposalExpiryResult> {
  const maxPerRun =
    opts?.maxPerRun && opts.maxPerRun > 0
      ? Math.floor(opts.maxPerRun)
      : BATCH_SIZE * MAX_BATCHES_PER_RUN;
  return withCronLock("expire-reschedule-proposals", { failMode: "open" }, () =>
    expireRescheduleProposalsUnlocked(maxPerRun),
  );
}

const EXPIRY_REASON = "Proposal lapsed without an answer";

/**
 * One guarded transition per lapsed proposal rather than a bulk updateMany:
 * the helper bakes the open-from set into the UPDATE's WHERE clause (a
 * proposal answered between the read and the write matches zero rows instead
 * of being overwritten) and appends the BookingStatusHistory row every other
 * writer emits. Idempotent by construction: EXPIRED leaves the open set, so a
 * re-run after a partial failure picks up precisely what is left. Clearing
 * openForAppointmentId releases the nullable-unique reservation so the pair can
 * try again.
 *
 * Bounded batches: a pathological backlog must not load every id or hold the
 * cron past the function ceiling. Capped per invocation too: the GH Actions
 * workflow times out at 10 minutes, and per-row transactions on a huge backlog
 * could outrun it.
 */
const BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 4;

/** The proposal fields the restore needs, read with the cohort. */
const EXPIRY_SELECT = {
  id: true,
  appointmentId: true,
  createdAt: true,
  originStatus: true,
  releasedOccurrenceIds: true,
  appointment: { select: { consultationId: true, mentorshipId: true } },
} as const;

type ExpiryOutcome = "restored" | "unrestored" | "skipped";

// Shared by the cohort read, the ticker's idle probe and the scheduling gauge.
export function lapsedProposalWhere(now: Date) {
  return { status: { in: RESCHEDULE_OPEN_STATUSES }, expiresAt: { lt: now } };
}

export async function hasRescheduleProposalWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.rescheduleRequest.findFirst({
    where: lapsedProposalWhere(now),
    select: { id: true },
  });
  return row !== null;
}

/** The guarded EXPIRED edge, with the cohort's stale-time predicate repeated. */
function expireProposal(tx: Tx, id: string, now: Date): Promise<void> {
  return transitionRescheduleRequest(tx, {
    where: { id },
    to: "EXPIRED",
    // Repeat the cohort's stale-time predicate inside the CAS: expiry is
    // creation-only (no writer extends it), but the predicate costs nothing
    // and keeps the sweep honest if one ever appears.
    whereAnd: { expiresAt: { lt: now } },
    reason: EXPIRY_REASON,
  });
}

interface RestoreMisses {
  firstError?: unknown;
  ids: string[];
}

/**
 * Expire one lapsed proposal under the appointment lock every other lifecycle
 * writer takes, so an answer or a cancel cannot interleave with the ending. Throws on anything but a lost race or a
 * held lock so the caller aborts the batch loudly instead of skipping rows
 * silently.
 */
async function expireOneProposal(
  row: RestorableRequest,
  now: Date,
  misses: RestoreMisses,
): Promise<ExpiryOutcome> {
  try {
    return await withAppointmentLock(row.appointmentId, async () => {
      let notices: StagedNotificationBundle = {};
      try {
        const restored = await prisma.$transaction(async (tx) => {
          await expireProposal(tx, row.id, now);
          const end = await restoreRescheduledBooking(tx, row, {
            actorUserId: null,
            reason: EXPIRY_REASON,
            op: "reschedule-expiry",
          });
          // Nothing stands when an allocation already replaced the sessions.
          if (end.restored > 0) {
            notices = await stageMoveEnding(tx, {
              requestId: row.id,
              outcome: "EXPIRED",
            });
          }
          return end;
        });
        reportPartialRestore(row, restored, "reschedule-expiry");
        await sendMoveNotices(
          notices,
          "reschedule-expiry",
          EMAIL_BUDGET_MS.JOB,
        );
        return "restored";
      } catch (error) {
        if (!isRestoreMiss(error)) throw error;
        // The original time was booked while the sessions were released, or
        // the parent moved off PENDING. The transaction rolled back whole, so
        // the request closes on its own, the parent parks at its origin and a
        // system event asks for a person.
        misses.firstError ??= error;
        misses.ids.push(row.id);
        let parkedStatus: string | null = null;
        await prisma.$transaction(async (tx) => {
          await expireProposal(tx, row.id, now);
          const park = await parkParentForUnrestoredEnding(tx, row, {
            actorUserId: null,
            reason: `${EXPIRY_REASON}; original time no longer available`,
            op: "reschedule-expiry-park",
          });
          parkedStatus = park.parkedStatus;
          if (park.parkError !== undefined) {
            if (!isRestoreMiss(park.parkError)) throw park.parkError;
            reportSentryError(park.parkError, {
              subsystem: "jobs",
              op: "reschedule-expiry-park-miss",
              expected: true,
              extra: {
                rescheduleRequestId: row.id,
                appointmentId: row.appointmentId,
              },
            });
          }
          // Both parties hear the original time is gone and the expert sets new times.
          notices = await stageMoveEnding(tx, {
            requestId: row.id,
            outcome: "RELEASED",
          });
        });
        // A durable row per proposal; Sentry hears once per run (the overlap summary).
        await recordSystemEventSafe({
          organizationId: null,
          category: "RESCHEDULE",
          severity: "ERROR",
          message: `Expired reschedule proposal left sessions needing new times; the booking is parked and a person must place them: ${errorMessageOf(error)}`,
          context: {
            rescheduleRequestId: row.id,
            appointmentId: row.appointmentId,
            consultationId: row.appointment?.consultationId ?? null,
            mentorshipId: row.appointment?.mentorshipId ?? null,
            releasedOccurrenceIds: row.releasedOccurrenceIds,
            parkedStatus,
          },
        });
        await sendMoveNotices(
          notices,
          "reschedule-expiry-released",
          EMAIL_BUDGET_MS.JOB,
        );
        return "unrestored";
      }
    });
  } catch (error) {
    // Answered between the read and the write — the answer wins, and there
    // is nothing left to expire. A held appointment lock means a live writer
    // is on this booking right now; the next tick takes the row.
    if (
      error instanceof IllegalTransitionError ||
      error instanceof AppointmentBusyError
    ) {
      return "skipped";
    }
    throw error;
  }
}

async function expireRescheduleProposalsUnlocked(
  maxPerRun: number,
): Promise<RescheduleProposalExpiryResult> {
  const errors: string[] = [];
  const misses: RestoreMisses = { ids: [] };
  const failures = createRunFailureReporter("jobs");
  const outOfTime = startDeadline();
  let proposalsExpired = 0;
  let proposalsExpiredUnrestored = 0;
  let hasMore = false;

  console.log("⏳ Expiring lapsed reschedule proposals...");

  try {
    const now = new Date();
    // Rows this run already took (expired, skipped or failed) are not re-read,
    // and a failed row is rotated to the back so it cannot block the queue.
    const seen: string[] = [];
    let processed = 0;
    batches: for (;;) {
      if (processed >= maxPerRun) {
        hasMore = true;
        break;
      }
      const stale = await prisma.rescheduleRequest.findMany({
        where: {
          ...lapsedProposalWhere(now),
          ...(seen.length > 0 ? { id: { notIn: seen } } : {}),
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: Math.min(BATCH_SIZE, maxPerRun - processed),
        select: EXPIRY_SELECT,
      });
      if (stale.length === 0) break;

      for (const row of stale) {
        if (outOfTime()) {
          hasMore = true;
          break batches;
        }
        seen.push(row.id);
        processed += 1;
        try {
          const outcome = await expireOneProposal(row, now, misses);
          if (outcome !== "skipped") proposalsExpired += 1;
          if (outcome === "unrestored") proposalsExpiredUnrestored += 1;
        } catch (error) {
          errors.push(`${row.id}: ${errorMessageOf(error)}`);
          failures.add("reschedule-expiry-row", error, {
            rescheduleRequestId: row.id,
            appointmentId: row.appointmentId,
          });
          await prisma.rescheduleRequest
            .updateMany({
              where: { id: row.id, status: { in: RESCHEDULE_OPEN_STATUSES } },
              data: { updatedAt: new Date() },
            })
            .catch(() => undefined);
        }
      }
    }

    if (proposalsExpired > 0) {
      console.log(`   Expired ${proposalsExpired} proposal(s)`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push(message);
    console.error("❌ Reschedule proposal expiry failed:", message);
    // Neither caller sees a throw from this function — the failure is folded
    // into the result — so this is the only place left to report it.
    Sentry.captureException(
      error instanceof Error ? error : new Error(message),
      { tags: { subsystem: "jobs", job: "expire-reschedule-proposals" } },
    );
  }
  failures.flush();

  if (misses.ids.length > 0) {
    reportSentryError(misses.firstError, {
      subsystem: "jobs",
      op: "reschedule-expiry-overlap",
      expected: true,
      level: "warning",
      fingerprint: ["reschedule-expiry-overlap"],
      extra: { failed: misses.ids.length, sample: misses.ids.slice(0, 10) },
    });
  }

  return {
    success: errors.length === 0,
    proposalsExpired,
    proposalsExpiredUnrestored,
    hasMore,
    errors,
    timestamp: new Date().toISOString(),
  };
}
