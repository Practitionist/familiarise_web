import { DISPUTE_FREEZE_REASON } from "@/lib/booking/released-sessions";
import { bookingIsFrozen } from "@/lib/payments/dispute-guard";
import type { Tx } from "@/lib/prisma";
import { AppointmentStatus } from "@prisma/client";
import { z } from "zod";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";

import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { restoreEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import { ReleasedSessionsSchema } from "./released-sessions";
import {
  HISTORY_FROM_UNKNOWN,
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
  transitionMentorshipRequest,
} from "./transitions";

/**
 * How a move that set no new time ends: withdrawn, declined or expired. Every
 * session it named kept its time, so the ending changes nothing else and costs
 * nobody a reschedule.
 *
 * A move opened by a build that released its sessions first is put back here
 * from its stored origin. Its original time may have been taken meanwhile: the
 * flip back then meets `occurrence_no_confirmed_overlap` and aborts the
 * caller's transaction, which answers it ({@link isRestoreMiss}).
 */

export interface RestorableRequest {
  id: string;
  appointmentId: string;
  createdAt: Date;
  /** The parent's status before the release; null on a request opened before it was recorded. */
  originStatus: string | null;
  releasedOccurrenceIds: string[];
  appointment: {
    consultationId: string | null;
    mentorshipId: string | null;
  } | null;
}

export interface RestoreMeta {
  actorUserId: string | null;
  reason: string;
  /** The Sentry op prefix, so each ending's reports stay apart. */
  op: string;
}

type RestoreTx = Tx;

/**
 * The status the parent held before the release: the request's own record, or
 * for a request opened before that was written, the PENDING history row the
 * release wrote beside it. `undefined` means neither exists.
 */
async function readRescheduleOrigin(
  tx: Pick<Tx, "bookingStatusHistory">,
  entity: "CONSULTATION" | "MENTORSHIP",
  entityId: string,
  request: Pick<RestorableRequest, "createdAt" | "originStatus">,
): Promise<string | undefined> {
  if (request.originStatus) return request.originStatus;
  const requestCreatedAt = request.createdAt;
  const skewMs = 5_000;
  const origin = await tx.bookingStatusHistory.findFirst({
    where: {
      entity,
      entityId,
      toStatus: "PENDING",
      createdAt: {
        gte: new Date(requestCreatedAt.getTime() - skewMs),
        lte: new Date(requestCreatedAt.getTime() + skewMs),
      },
    },
    orderBy: { createdAt: "desc" },
    select: { fromStatus: true },
  });
  // appendHistory renders a lost pre-read as HISTORY_FROM_UNKNOWN (A12); that is
  // no origin either, so the fallback and its report fire for it too.
  if (!origin || origin.fromStatus === HISTORY_FROM_UNKNOWN) return undefined;
  return origin.fromStatus;
}

/**
 * Where a restored request goes back to. A never-approved PENDING request
 * must not come back APPROVED (expert-gate bypass) and an unpaid
 * APPROVED_PENDING_PAYMENT one must not come back APPROVED (payment bypass).
 * `null` writes nothing: the parent never left PENDING, or its origin is unknown.
 */
const AppointmentStatusSchema = z.nativeEnum(AppointmentStatus);

function restoreTargetFor(
  origin: string | undefined,
): AppointmentStatus | null {
  const parsed = AppointmentStatusSchema.safeParse(origin);
  if (!parsed.success) return null;
  switch (parsed.data) {
    case AppointmentStatus.APPROVED_PENDING_PAYMENT:
      return AppointmentStatus.APPROVED_PENDING_PAYMENT;
    case AppointmentStatus.APPROVED:
      return AppointmentStatus.APPROVED;
    default:
      return null;
  }
}

/**
 * Moves the parent of a move that released its sessions back off PENDING. Left
 * there with no live session and no open request, a paid booking is what the
 * 48-hour unallocated sweep refunds in full.
 */
export async function settleParentAfterReschedule(
  tx: RestoreTx,
  request: RestorableRequest,
  meta: RestoreMeta,
): Promise<void> {
  const auditMeta = {
    actorUserId: meta.actorUserId,
    appointmentId: request.appointmentId,
    reason: meta.reason,
  };
  const reportMissingOrigin = (entity: "CONSULTATION" | "MENTORSHIP") =>
    reportSentryMessage("Reschedule restore found no origin history row", {
      subsystem: "bookings",
      op: `${meta.op}-origin`,
      expected: true,
      extra: { rescheduleRequestId: request.id, entity },
    });

  // A consultation reschedule sends the booking back to PENDING so it
  // re-enters the expert's queue; restoring has to undo that or the
  // learner is left with a confirmed-looking booking still sitting in
  // someone's inbox.
  //
  // fromIn narrows to PENDING rather than the map's default: this edge is
  // only ever undoing the reschedule's own flip, so an APPROVED booking
  // reaching here means the state moved under us and should throw, not be
  // re-stamped.
  //
  // "Back to what it was" is the ORIGIN status: a PENDING origin writes
  // nothing, an unpaid origin stays unpaid, and an unknown origin is refused
  // (no write, reported once) rather than guessed as APPROVED.
  const consultationId = request.appointment?.consultationId;
  if (consultationId) {
    const origin = await readRescheduleOrigin(
      tx,
      "CONSULTATION",
      consultationId,
      request,
    );
    if (origin === undefined) reportMissingOrigin("CONSULTATION");
    const to = restoreTargetFor(origin);
    if (to) {
      await transitionConsultationRequest(tx, {
        ...auditMeta,
        where: { id: consultationId },
        to,
        fromIn: ["PENDING"],
      });
    }
  }

  // E2E-audit P1 fix — mentorships need the same undo. #448 kept PARTIAL
  // mentorship reschedules from flipping the parent, but the whole-booking
  // reschedule (no slotIds) DOES flip it to PENDING via the reschedule route.
  // Leaving a restored, paid plan in PENDING strands it in the expert's
  // request queue, where expirePendingMentorships can EXPIRE + refund a plan
  // that still owes (or already delivered) sessions. Restore only when the
  // parent actually sits in PENDING — i.e., this proposal was a whole-booking
  // flip; partial proposals left the parent APPROVED and must not be touched
  // (#448). The CAS keeps the concurrent-answer race modelled.
  const mentorshipId = request.appointment?.mentorshipId;
  if (mentorshipId) {
    const sub = await tx.mentorship.findUnique({
      where: { id: mentorshipId },
      select: { status: true },
    });
    if (sub?.status === "PENDING") {
      const origin = await readRescheduleOrigin(
        tx,
        "MENTORSHIP",
        mentorshipId,
        request,
      );
      if (origin === undefined) reportMissingOrigin("MENTORSHIP");
      // No origin row and the parent sits in PENDING: the request row cannot
      // tell a whole-booking flip from a PARTIAL proposal on a never-approved
      // mentorship (#448 leaves that parent untouched), so the safe
      // direction is no write — promoting it would be the expert-gate
      // bypass this restore exists to prevent.
      const to = restoreTargetFor(origin);
      if (to) {
        await transitionMentorshipRequest(tx, {
          ...auditMeta,
          where: { id: mentorshipId },
          to,
          fromIn: ["PENDING"],
        });
      }
    }
  }
}

/** The released ids that were unconfirmed holds when released, from the release record. */
async function heldAtRelease(
  tx: Pick<Tx, "rescheduleRequest" | "payment">,
  request: Pick<
    RestorableRequest,
    "id" | "appointmentId" | "releasedOccurrenceIds"
  >,
): Promise<ReadonlySet<string>> {
  const row = await tx.rescheduleRequest.findUnique({
    where: { id: request.id },
    select: { releasedSessions: true },
  });
  const parsed = ReleasedSessionsSchema.safeParse(row?.releasedSessions);
  if (!parsed.success) return new Set();
  const held = request.releasedOccurrenceIds.filter(
    (_, i) => parsed.data[i]?.tentative,
  );
  if (held.length === 0) return new Set();
  // A hold paid for since the release comes back confirmed.
  const paid = await tx.payment.count({
    where: {
      appointmentId: request.appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
  });
  return paid > 0 ? new Set() : new Set(held);
}

/** What an ended move leaves of the sessions it named. */
export interface MoveEndState {
  /** Booked at their own time. */
  restored: number;
  /** No longer booked, for a reason of their own such as a drop: the move owes them no time. */
  gone: number;
}

/**
 * Ends the move on the caller's transaction, which has already closed the
 * request through its CAS, and says what stands of the sessions it named.
 */
export async function restoreRescheduledBooking(
  tx: RestoreTx,
  request: RestorableRequest,
  meta: RestoreMeta,
): Promise<MoveEndState> {
  const named = {
    id: { in: request.releasedOccurrenceIds },
    deletedAt: null,
  };
  const releasedFirst = await tx.appointmentOccurrence.findMany({
    where: { ...named, completionStatus: { in: ["RESCHEDULED"] } },
    select: { id: true },
  });
  if (releasedFirst.length > 0) {
    return {
      restored: await restoreReleasedSessions(tx, request, meta),
      gone: 0,
    };
  }
  await tx.rescheduleRequest.updateMany({
    where: { id: request.id },
    data: { restoredAt: new Date() },
  });
  const { length: restored } = await tx.appointmentOccurrence.findMany({
    where: { ...named, completionStatus: "SCHEDULED" },
    select: { id: true },
  });
  return { restored, gone: request.releasedOccurrenceIds.length - restored };
}

/** Puts the sessions an earlier build released, and their parent, back as the release found them. */
async function restoreReleasedSessions(
  tx: RestoreTx,
  request: RestorableRequest,
  meta: RestoreMeta,
): Promise<number> {
  // Each row goes back as the release found it: firm, or an unpaid hold.
  const held = await heldAtRelease(tx, request);
  // A frozen booking takes no session back: the released rows return to the
  // plan, and the ending costs neither side a reschedule.
  if (await bookingIsFrozen(tx, { appointmentId: request.appointmentId })) {
    await transitionOccurrenceCompletion(tx, {
      actorUserId: meta.actorUserId,
      reason: meta.reason,
      where: { id: { in: request.releasedOccurrenceIds } },
      to: "CANCELLED",
      fromIn: ["RESCHEDULED"],
      allowZero: true,
    });
    await settleParentAfterReschedule(tx, request, meta);
    await tx.rescheduleRequest.updateMany({
      where: { id: request.id, resolutionNote: null },
      data: { resolutionNote: DISPUTE_FREEZE_REASON },
    });
    return 0;
  }
  let restored = 0;
  for (const isTentative of [false, true]) {
    const ids = request.releasedOccurrenceIds.filter(
      (id) => held.has(id) === isTentative,
    );
    if (ids.length === 0) continue;
    restored += await transitionOccurrenceCompletion(tx, {
      actorUserId: meta.actorUserId,
      reason: meta.reason,
      where: { id: { in: ids } },
      to: "SCHEDULED",
      data: { isTentative },
      fromIn: ["RESCHEDULED"],
      allowZero: true,
    });
  }

  await settleParentAfterReschedule(tx, request, meta);
  if (restored > 0) {
    // The booking is back as it was: this request costs no reschedule.
    await tx.rescheduleRequest.updateMany({
      where: { id: request.id },
      data: { restoredAt: new Date() },
    });
    // The sessions are back where they were, so the payout wait is too.
    await restoreEarningsHold(tx, request.appointmentId);
  }
  return restored;
}

/**
 * Parks the parent of a released-first move whose original time was taken: it
 * goes back to its origin status, out of the 48-hour unallocated refund's
 * reach, while its sessions wait for the expert. Returns the status it holds.
 *
 * It runs in a savepoint and hands a failed park back as `parkError`, so the
 * caller's ending still commits. Anything it throws left `tx` unusable.
 */
export async function parkParentForUnrestoredEnding(
  tx: RestoreTx,
  request: RestorableRequest,
  meta: RestoreMeta,
): Promise<
  | { parkedStatus: AppointmentStatus | null; parkError?: undefined }
  | { parkedStatus: null; parkError: unknown }
> {
  await tx.$executeRaw`SAVEPOINT sp_reschedule_park`;
  try {
    const parkedStatus = await settledParentStatus(tx, request, meta);
    await tx.$executeRaw`RELEASE SAVEPOINT sp_reschedule_park`;
    return { parkedStatus };
  } catch (parkError) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_reschedule_park`;
    return { parkedStatus: null, parkError };
  }
}

/** Settle the 1:1 parent to its origin and read back the status it holds. */
async function settledParentStatus(
  tx: RestoreTx,
  request: RestorableRequest,
  meta: RestoreMeta,
): Promise<AppointmentStatus | null> {
  await settleParentAfterReschedule(tx, request, meta);

  const parent = request.appointment?.consultationId
    ? await tx.consultation.findUnique({
        where: { id: request.appointment.consultationId },
        select: { status: true },
      })
    : request.appointment?.mentorshipId
      ? await tx.mentorship.findUnique({
          where: { id: request.appointment.mentorshipId },
          select: { status: true },
        })
      : null;
  return parent?.status ?? null;
}

/**
 * A restore that cannot land: the overlap constraint, or a parent request CAS
 * that missed. The proposal's own CAS miss is NOT one — that means it was
 * answered, and the answer wins.
 *
 * The single definition of "the restore could not happen", so every ending that
 * attempts one asks the same question instead of deciding it again. The
 * distinction matters because a restore miss is not a fault to retry: the
 * original time is gone, and no amount of waiting brings it back.
 */
export function isRestoreMiss(error: unknown): boolean {
  if (isExclusionViolation(error)) return true;
  return (
    error instanceof IllegalTransitionError &&
    error.entity !== "RescheduleRequest"
  );
}

/**
 * The CAS moves RESCHEDULED rows only, so a row whose status drifted stays
 * released while the request has already ended — a half-restored booking that
 * otherwise reports success and shows nothing anywhere. The ending itself is
 * committed and correct, so this reports rather than throws.
 *
 * Restoring NOTHING is a different animal and must not page: it means the
 * released rows are simply gone, which is what an allocation replacing them
 * does. A PARTIAL restore is the genuine anomaly, because it leaves one
 * booking in two states at once.
 */
export function reportPartialRestore(
  request: Pick<RestorableRequest, "id" | "releasedOccurrenceIds">,
  { restored, gone }: MoveEndState,
  op: string,
): void {
  if (restored + gone === request.releasedOccurrenceIds.length) return;
  reportSentryError(
    new Error(
      `${op}: restored ${restored} of ${request.releasedOccurrenceIds.length} released slots.`,
    ),
    {
      subsystem: "bookings",
      op: `${op}-partial`,
      expected: restored === 0,
      extra: {
        rescheduleRequestId: request.id,
        releasedOccurrenceIds: request.releasedOccurrenceIds,
        restored,
      },
    },
  );
}
