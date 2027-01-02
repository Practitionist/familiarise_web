// The allocator's one entry point: routes by mode, turns a failure of the write into a
// classified AllocationResult, and after commit attempts the staged notices, which never fail it.

import { storeClassPromise } from "@/lib/booking/class-promise";
import { scheduleReason } from "@/lib/booking/allocation/schedule-choice";
import { reportSentryError } from "@/lib/observability/report";
import {
  AllocationRequest,
  AllocationResult,
  type AllocationErrorCode,
  type AllocationTxOptions,
} from "@/utils/scheduling-engine/types";
import {
  AllocationConflictError,
  AllocationError,
  AllocationIdempotencyMismatchError,
  CohostOutsideHoursError,
  PickedTimesBookedError,
  SlotShortageError,
} from "@/utils/scheduling-engine/errors";
import {
  AllocationRaceError,
  SlotsTakenError,
} from "@/lib/booking/allocation/slot-batch";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { scheduleAfter } from "@/lib/api/after-safe";
import {
  classifyError,
  isLearnerCalendarBusy,
  isModeledOutcome,
} from "@/lib/booking/allocation/classify";
import { SponsorLimitError } from "@/lib/booking/booking-rule-error";
import { autoAllocate } from "@/lib/booking/allocation/modes/auto";
import { manualAllocate } from "@/lib/booking/allocation/modes/manual";
import { useRequestedSlots } from "@/lib/booking/allocation/modes/use-requested";
import { ownClashSentence } from "@/lib/booking/allocation/own-clash";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import { findIdempotentAllocation } from "@/lib/booking/allocation/idempotency";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import {
  renewAppointmentLock,
  withAppointmentLock,
  withEventCheckoutLock,
} from "@/utils/appointmentlock";
import { ranOutOfTime, type RequestDeadline } from "@/lib/api/request-budget";
import {
  allocationDeadline,
  allocatorLockWait,
  eventTierLockWait,
} from "@/lib/booking/allocation/budget";

/**
 * Main entry point for slot allocation
 * Routes to appropriate allocation method based on mode
 */
export async function allocate(
  given: AllocationRequest,
): Promise<AllocationResult> {
  // One deadline for the lock tiers, the search and the write.
  const request = { ...given, deadline: allocationDeadline(given.deadline) };
  let placed: AllocationResult;
  try {
    placed = await underAppointmentLock(request, () => dispatch(request));
  } catch (caught) {
    const replayed = await replayAfterKeyRace(request, caught);
    if (replayed && !(replayed instanceof Error)) return replayed;
    const error: unknown = replayed ?? caught;
    const { errorCode, httpStatus } = classifyError(error);
    // Every failure is reported. A modelled answer (slot taken, limit
    // reached, lost race) goes at info + expected; an outage (locking service
    // down, search out of time) is a warning that ships; anything else is a
    // fault at error level.
    const modeled = isModeledOutcome(error);
    const outage =
      errorCode === "BOOKING_LOCK_UNAVAILABLE" ||
      errorCode === "SEARCH_TIMEOUT" ||
      ranOutOfTime(error);
    reportSentryError(error, {
      subsystem: "scheduling",
      op: "scheduling",
      expected: modeled,
      ...(outage
        ? {
            level: "warning" as const,
            fingerprint: [
              "allocator",
              ranOutOfTime(error) ? "OUT_OF_TIME" : errorCode,
            ],
          }
        : {}),
      extra: {
        mode: request.mode,
        eventType: request.eventType,
        eventId: request.eventId,
        errorCode,
        ...(error instanceof AllocationError && error.details
          ? { details: error.details }
          : {}),
      },
    });
    if (error instanceof SponsorLimitError) {
      await tellSponsor(request, error);
    }
    const ownClash = await ownClashSentence(error, {
      userId: request.actorUserId,
      zone: request.viewer,
    });
    return {
      success: false,
      error: ownClash ?? allocationFailureCopy(error, errorCode, httpStatus),
      // The code tells the grid to show this sentence, not its own list of times.
      errorCode: ownClash ? "SLOT_TAKEN" : errorCode,
      httpStatus,
      // #1206 — a shortage refusal carries the count the client needs to
      // offer "allocate N now, the rest when availability opens".
      ...(error instanceof SlotShortageError
        ? {
            placeableSessions: error.placeableSessions,
            requiredSessions: error.requiredSessions,
            shortPlan: error.shortPlan,
          }
        : {}),
      ...(error instanceof SlotsTakenError ||
      error instanceof PickedTimesBookedError ||
      error instanceof CohostOutsideHoursError
        ? { takenSlotStarts: error.takenSlotStarts }
        : {}),
      ...(error instanceof AllocationRaceError
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    };
  }
  // The mode committed or returned its own refusal: every step below isolates
  // its own failure, so the result is returned whatever a notice step does.
  const { stagedNotices, overageNotice, datesSet, ...result } = placed;
  // The bells, any first-placement confirmation and a plan's started email were staged in
  // the write transaction; only the attempt runs after commit, and the relay delivers a miss.
  const bells = (stagedNotices?.bells ?? []).filter(
    (row): row is StagedTrigger => Boolean(row),
  );
  if (bells.length > 0) {
    void scheduleAfter(async () => {
      for (const staged of bells) await attemptTrigger(staged);
    }, "scheduling.allocate.post-commit");
  }
  if (stagedNotices?.emails?.length) {
    try {
      // Loaded on demand: only a first placement or a plan's first approval stages an email.
      const { flushNotificationsAfter } =
        await import("@/lib/novu/stage-then-attempt");
      await flushNotificationsAfter(
        { emails: stagedNotices.emails },
        "scheduling.allocate.post-commit",
      );
    } catch (noticeErr) {
      // The rows were staged in the write transaction, so the relay delivers what this attempt missed.
      reportSentryError(noticeErr, {
        subsystem: "scheduling",
        op: "allocate.notices",
        level: "warning",
      });
    }
  }
  if (datesSet) {
    try {
      const { finishSeatOpenedNotices } =
        await import("@/lib/booking/event-waitlist");
      await finishSeatOpenedNotices(datesSet);
    } catch (noticeErr) {
      reportSentryError(noticeErr, {
        subsystem: "scheduling",
        op: "allocate.dates-set",
        level: "warning",
      });
    }
  }
  // The allocation transaction has committed, so the overage it settled is real.
  if (overageNotice) {
    try {
      const { notifyOverageDueAfterCommit } =
        await import("@/lib/payments/billing/overage-settlement");
      void notifyOverageDueAfterCommit(overageNotice);
    } catch (notifyErr) {
      // A lost notice never turns a committed allocation into a failure.
      reportSentryError(notifyErr, {
        subsystem: "scheduling",
        op: "allocate.overage-notice",
        level: "warning",
      });
    }
  }
  return result;
}

/** The sponsor hears that its used-up limit stopped a save someone asked for. It never changes the answer. */
async function tellSponsor(
  request: Pick<AllocationRequest, "checkOnly" | "automatic">,
  { limitUsedUp, programAssignmentId }: SponsorLimitError,
): Promise<void> {
  if (!limitUsedUp || request.checkOnly || request.automatic) return;
  await scheduleAfter(async () => {
    // Loaded on demand, so the email stack stays out of the allocator's graph.
    const { tellSponsorLimitRefused } =
      await import("@/lib/payments/checkout/limit-refused-notice");
    await tellSponsorLimitRefused(programAssignmentId, "MENTORSHIP_SESSION");
  }, "scheduling.allocate.limit-refused");
}

/**
 * A same-key submit that lost the race to stamp its key replays the winner's
 * committed batch; the same key with different picks is the caller's 422.
 * Null when the failure was not that race (or the replay found nothing).
 */
async function replayAfterKeyRace(
  request: AllocationRequest,
  error: unknown,
): Promise<AllocationResult | AllocationIdempotencyMismatchError | null> {
  if (
    !request.idempotencyKey ||
    !isUniqueViolationOn(error, "allocationIdempotencyKey")
  ) {
    return null;
  }
  return findIdempotentAllocation(
    request.eventType,
    request.eventId,
    request.idempotencyKey,
    request.mode === "manual" ? request.slots : undefined,
  ).catch((replayError: unknown) =>
    replayError instanceof AllocationIdempotencyMismatchError
      ? replayError
      : null,
  );
}

/**
 * The user copy for a failed allocation: plain, actionable, never raw error
 * text. Typed allocation errors carry their own copy; lock and outage answers
 * get fixed copy (the lock family's messages address the buyer, not the
 * expert); anything else is indeterminate, since a 500 can fire on either side
 * of the commit.
 */
function allocationFailureCopy(
  error: unknown,
  errorCode: AllocationErrorCode,
  httpStatus: number,
): string {
  if (ranOutOfTime(error)) {
    return "We ran out of time before saving these times, so nothing was changed. Please try again in a moment.";
  }
  switch (errorCode) {
    case "LOCK_CONTENTION":
      return isLearnerCalendarBusy(error)
        ? "The learner's calendar is being updated by another booking. Please try again in a moment."
        : "Another change to this booking is in progress. Please try again in a moment.";
    case "BOOKING_LOCK_UNAVAILABLE":
      return "Booking is briefly unavailable. Please try again in a minute.";
    case "ILLEGAL_TRANSITION":
      return "This request was cancelled or expired while you were scheduling it. Reload to see its status.";
    case "SLOT_TAKEN":
      if (!(error instanceof AllocationConflictError)) {
        return "One of these times was just booked. Pick another time and try again.";
      }
      break;
    default:
      break;
  }
  if (httpStatus >= 500 && errorCode !== "SEARCH_TIMEOUT") {
    return "Couldn't save these times — check whether they appear, then retry.";
  }
  return error instanceof Error ? error.message : "Allocation failed";
}

/**
 * Lock order: event checkout → appointment → auto-allocate → learner → slot
 * batch. A webinar or class plans under its checkout key, so no seat is sold
 * mid-plan; an event that already has its booking wrapper is allocated under
 * that wrapper's appointment lock, so no cancel or reschedule interleaves. A
 * caller already holding the grant hands it over and it is renewed, never
 * re-acquired.
 */
async function underAppointmentLock<T>(
  request: AllocationRequest & { deadline: RequestDeadline },
  run: () => Promise<T>,
): Promise<T> {
  if (request.heldAppointmentLock) {
    await renewAppointmentLock(request.heldAppointmentLock);
    return run();
  }
  const underWrapper = async () => {
    const wrapper = await prisma.appointment.findFirst({
      where: {
        [`${request.eventType}Id`]: request.eventId,
        deletedAt: null,
      } as Prisma.AppointmentWhereInput,
      select: { id: true },
    });
    return wrapper
      ? withAppointmentLock(
          wrapper.id,
          run,
          allocatorLockWait(request.deadline),
        )
      : run();
  };
  return request.eventType === "webinar" || request.eventType === "class"
    ? withEventCheckoutLock(
        {
          appointmentType: request.eventType.toUpperCase(),
          eventId: request.eventId,
        },
        underWrapper,
        eventTierLockWait(request.deadline),
      )
    : underWrapper();
}

/** Sessions this run may replace, on the move before it: read on the server so the recorded choice trusts no client flag. */
function releasedBefore(request: AllocationRequest): Promise<number> {
  const relation = `${request.eventType}Id`;
  return prisma.appointmentOccurrence.count({
    where: {
      appointment: {
        [relation]: request.eventId,
        deletedAt: null,
      } as Prisma.AppointmentWhereInput,
      deletedAt: null,
      OR: [
        { isTentative: true, completionStatus: "RESCHEDULED" },
        {
          completionStatus: "SCHEDULED",
          appointment: {
            rescheduleRequests: {
              some: {
                status: { in: RESCHEDULE_OPEN_STATUSES },
                expiresAt: { gt: new Date() },
              },
            },
          },
        },
      ],
    },
  });
}

/**
 * Mode router extracted so allocate() can post-process success uniformly
 * (PR 2c notification) without each mode knowing about it.
 */
export async function dispatch(
  request: AllocationRequest,
): Promise<AllocationResult> {
  const released = await releasedBefore(request);
  const txOptions: AllocationTxOptions = {
    approvableFrom: request.approvableFrom,
    inTx: async (tx, moved) => {
      if (request.eventType === "class") {
        await storeClassPromise(tx, request.eventId, request.weeklyPattern);
      }
      await request.inTx?.(tx, moved);
    },
    actorUserId: request.actorUserId,
    checkOnly: request.checkOnly,
    deadline: request.deadline,
    viewer: request.viewer,
    historyReason: scheduleReason({
      mode:
        request.mode === "auto" || request.mode === "manual"
          ? request.mode
          : "requested",
      releasedBefore: released,
      confirmsReschedule: !!request.excludeRescheduleRequestId,
    }),
  };
  switch (request.mode) {
    case "auto":
      return await autoAllocate(
        request.eventType,
        request.eventId,
        request.idempotencyKey,
        request.initialAllocation,
        request.expectedTentativeSlotCount,
        request.allowPartial,
        request.topUp,
        request.excludeRescheduleRequestId,
        txOptions,
      );

    case "manual":
      if (!request.slots || request.slots.length === 0) {
        return {
          success: false,
          error: "Slots are required for manual allocation",
          errorCode: "VALIDATION_ERROR",
          httpStatus: 400,
        };
      }
      return await manualAllocate(
        request.eventType,
        request.eventId,
        request.slots,
        request.idempotencyKey,
        request.initialAllocation,
        request.expectedTentativeSlotCount,
        request.excludeRescheduleRequestId,
        // The expert explicitly accepting these times as-is. Gated to
        // the event expert by the route (canOverride) before dispatch.
        request.override,
        request.allowPartial,
        request.topUp,
        txOptions,
      );

    case "requested":
      return await useRequestedSlots(
        request.eventType,
        request.eventId,
        request.initialAllocation,
        request.idempotencyKey,
        request.expectedTentativeSlotCount,
        txOptions,
      );

    default:
      return {
        success: false,
        error: `Invalid allocation mode: ${request.mode}`,
        errorCode: "INVALID_MODE",
        httpStatus: 400,
      };
  }
}
