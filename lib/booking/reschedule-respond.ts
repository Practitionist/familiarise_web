/**
 * The other side's answer to a reschedule proposal.
 *
 * Accept hands the proposed times to the allocator (`manual`), which checks
 * hours, caps and both calendars under the booking's locks and writes the new
 * time, the old time's release and the ACCEPTED request in one commit. Times
 * outside the published hours need this explicit yes, so the initiator-role
 * gate of the auto-confirm does not apply.
 *
 * Decline ends the request: the booking kept its time all along. A session an
 * earlier build released first goes back where it was, and when its original
 * time is gone the parent is parked and a person is asked to place it.
 */

import prisma from "@/lib/prisma";
import { reportSentryError } from "@/lib/observability/report";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import type { EventType } from "@/utils/scheduling-engine/types";
import { allocate } from "@/lib/booking/allocation";
import type { RequestDeadline } from "@/lib/api/request-budget";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  withAppointmentLock,
  type ApprovalLock,
} from "@/utils/appointmentlock";
import { transitionRescheduleRequest } from "@/lib/booking/transitions";
import { closeConfirmedProposal } from "@/lib/booking/reschedule-confirm";
import { stageNoticesForFreedWindows } from "@/lib/booking/backup-interest";
import { restoreEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import {
  isRestoreMiss,
  parkParentForUnrestoredEnding,
  reportPartialRestore,
  restoreRescheduledBooking,
  type MoveEndState,
} from "@/lib/booking/reschedule-restore";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  sendMoveNotices,
  stageMoveAccepted,
  stageMoveEnding,
} from "@/lib/booking/reschedule-outcome-notice";

export type RespondOutcome = { done: true } | { done: false; reason: string };

/** `restoredFully` is the ending's own count, read in its transaction: the route words it and never recounts. */
export type DeclineOutcome =
  | {
      done: true;
      restoredFully: boolean;
      /** Set when a session it named was dropped or cancelled meanwhile, so it does not stand. */
      sessionGone?: boolean;
    }
  | { done: false; reason: string };

/** Still unanswered past its deadline: an acceptance that moved nothing missed on the deadline. */
async function lapsedUnanswered(rescheduleRequestId: string): Promise<boolean> {
  const after = await prisma.rescheduleRequest.findUnique({
    where: { id: rescheduleRequestId },
    select: { status: true, expiresAt: true },
  });
  return (
    after?.status === "PENDING_REVIEW" &&
    after.expiresAt.getTime() <= Date.now()
  );
}

export async function acceptProposal(args: {
  rescheduleRequestId: string;
  eventType: EventType;
  eventId: string;
  resolvedById: string;
  /** The booking's appointment lock the caller holds; the allocator renews it. */
  heldAppointmentLock: ApprovalLock;
  /** The caller's request deadline, which the allocation's waits and write end by. */
  deadline?: RequestDeadline;
}): Promise<RespondOutcome> {
  const request = await prisma.rescheduleRequest.findUnique({
    where: { id: args.rescheduleRequestId },
    select: {
      id: true,
      appointmentId: true,
      status: true,
      expiresAt: true,
      proposedTimes: {
        orderBy: { startsAt: "asc" },
        select: { startsAt: true },
      },
    },
  });
  if (!request) return { done: false, reason: "PROPOSAL_NOT_FOUND" };
  if (request.status !== "PENDING_REVIEW") {
    return { done: false, reason: "PROPOSAL_NOT_OPEN" };
  }
  // The status alone does not mean "still answerable": `expireRescheduleProposals`
  // runs hourly, so a lapsed proposal stays PENDING_REVIEW for up to an hour.
  // Honouring the deadline here matters beyond tidiness — expiry is
  // min(now + 72h, earliest released session − 24h), so accepting a lapsed
  // proposal is exactly how a booking lands inside the 24-hour window the
  // reschedule route refuses to move it into.
  //
  // The window between this read and the ACCEPTED write needs no lock of its
  // own: EXPIRED is not in `RESCHEDULE_ALLOWED_FROM.ACCEPTED`, so a cron that
  // wins that race makes the final CAS transition fail rather than accept.
  if (request.expiresAt.getTime() <= Date.now()) {
    return { done: false, reason: "PROPOSAL_EXPIRED" };
  }
  if (request.proposedTimes.length === 0) {
    // A preference-only request (#1065) proposes no concrete times — there is
    // nothing to accept as-is; the expert answers it by allocating.
    return { done: false, reason: "NO_PROPOSED_TIMES" };
  }

  let notices: StagedNotificationBundle = {};
  const result = await allocate({
    eventType: args.eventType,
    eventId: args.eventId,
    heldAppointmentLock: args.heldAppointmentLock,
    deadline: args.deadline,
    mode: "manual",
    slots: request.proposedTimes.map((p) => p.startsAt.toISOString()),
    // #1340 — same exclusion as auto-confirm: the allocator declines every open
    // proposal these released slots carry, and this one is being ACCEPTED, not
    // superseded.
    excludeRescheduleRequestId: request.id,
    actorUserId: args.resolvedById,
    // ACCEPTED commits with the move or not at all.
    inTx: async (tx, moved) => {
      await closeConfirmedProposal(tx, {
        where: { id: request.id },
        to: "ACCEPTED",
        data: { resolvedById: args.resolvedById },
        // The deadline is part of the write: an acceptance that reaches its
        // commit after the proposal lapsed moves nothing.
        whereAnd: { expiresAt: { gt: new Date() } },
      });
      // The payout wait follows the new last session.
      await restoreEarningsHold(tx, request.appointmentId);
      // The original times are free now; waitlisters hear in this commit.
      await stageNoticesForFreedWindows(
        tx,
        moved.expertProfileId,
        moved.freedWindows,
      );
      notices = await stageMoveAccepted(tx, {
        requestId: request.id,
        newStartsAt: request.proposedTimes[0].startsAt,
      });
    },
  });
  if (!result.success) {
    // Nothing was written; the proposal stays open unless it was closed under us.
    // Past its deadline the sessions are no longer on the move, whatever the allocator answered.
    if (await lapsedUnanswered(request.id)) {
      return { done: false, reason: "PROPOSAL_EXPIRED" };
    }
    return { done: false, reason: result.errorCode ?? "VALIDATION_FAILED" };
  }

  await sendMoveNotices(notices, "reschedule-accept");

  return { done: true };
}

/** The proposal fields the restore and the park need, read with the decline. */
const DECLINE_SELECT = {
  id: true,
  appointmentId: true,
  createdAt: true,
  originStatus: true,
  releasedOccurrenceIds: true,
  appointment: { select: { consultationId: true, mentorshipId: true } },
} as const;

export async function declineProposal(args: {
  rescheduleRequestId: string;
  resolvedById: string;
  /** Asked once the lock is held: a role lost while the request waited writes nothing. */
  mayStillAnswer?: () => Promise<boolean>;
}): Promise<DeclineOutcome> {
  const { rescheduleRequestId, resolvedById } = args;

  const request = await prisma.rescheduleRequest.findUnique({
    where: { id: rescheduleRequestId },
    select: DECLINE_SELECT,
  });
  if (!request) return { done: false, reason: "PROPOSAL_NOT_FOUND" };

  // One appointment grant covers the whole decline, the fallback for a taken
  // original time included: no cancel or reschedule may land between its two
  // transactions. The fallback commits the DECLINED on its own, so a park that
  // fails never vetoes a person's answer.
  let end: MoveEndState = { restored: 0, gone: 0 };
  let notices: StagedNotificationBundle = {};
  /** Set when the restore could not land, so the decline still has to commit. */
  let restoreMiss: unknown = null;
  let parkedStatus: string | null = null;
  /** Set when another party had already answered this proposal. */
  let answerLost = false;
  let roleLost = false;

  try {
    await withAppointmentLock(request.appointmentId, async () => {
      if (args.mayStillAnswer && !(await args.mayStillAnswer())) {
        roleLost = true;
        return;
      }
      // The body below takes no Redis lock of its own — every write here is a
      // `tx` call — so it cannot raise a typed lock error, and those rethrown
      // by the OUTER catch below are the atom's own acquisition failures.
      try {
        await prisma.$transaction(async (tx) => {
          // The CAS is the guard: a concurrent accept or expiry answers first and
          // this matches zero rows, so nothing is restored out from under it.
          await transitionRescheduleRequest(tx, {
            where: { id: request.id },
            to: "DECLINED",
            data: { resolvedById },
          });

          try {
            end = await restoreRescheduledBooking(tx, request, {
              actorUserId: resolvedById,
              reason: "reschedule declined",
              op: "reschedule-decline",
            });
          } catch (err) {
            if (!isRestoreMiss(err)) throw err;
            // The expert's original time was taken while the proposal was
            // open, so the booking cannot go back to it. Recorded, then
            // rethrown: this transaction rolls back whole — the proposal stays
            // open and nothing moved — and the fallback below commits the
            // DECLINED on its own. Mirrors the expiry sweep's own two-step.
            restoreMiss = err;
            throw err;
          }
          notices = await stageMoveEnding(tx, {
            requestId: request.id,
            outcome:
              end.restored + end.gone === request.releasedOccurrenceIds.length
                ? "DECLINED"
                : "RELEASED",
            declinedById: resolvedById,
          });
        });
        return;
      } catch (err) {
        // A null `restoreMiss` means the restore never got far enough to be the
        // problem: the proposal's own CAS missed, so another party answered it
        // and that answer wins. Distinguished from a restore miss on purpose —
        // here nothing happened, there the decline has to commit anyway.
        if (restoreMiss === null) {
          if (err instanceof IllegalTransitionError) {
            answerLost = true;
            return;
          }
          throw err;
        }

        // #1846 SM-B15, on the decline edge: the DECLINED stands even though the
        // sessions cannot be restored. Someone decided, and re-offering the
        // proposal because their old time is gone would be asking them the same
        // question again. Committed on its own, exactly as the expiry sweep
        // re-runs its terminal edge once the restore has proved it cannot land.
        try {
          await prisma.$transaction(async (tx) => {
            await transitionRescheduleRequest(tx, {
              where: { id: request.id },
              to: "DECLINED",
              data: { resolvedById },
            });
            const park = await parkParentForUnrestoredEnding(tx, request, {
              actorUserId: resolvedById,
              reason: "reschedule declined; original time no longer available",
              op: "reschedule-decline-park",
            });
            parkedStatus = park.parkedStatus;
            if (park.parkError !== undefined) {
              reportSentryError(park.parkError, {
                subsystem: "bookings",
                op: "reschedule-decline-park",
                extra: {
                  rescheduleRequestId,
                  restoreMiss: String(restoreMiss),
                },
              });
            }
            notices = await stageMoveEnding(tx, {
              requestId: request.id,
              outcome: "RELEASED",
              declinedById: resolvedById,
            });
          });
        } catch (declineErr) {
          if (declineErr instanceof IllegalTransitionError) {
            answerLost = true;
            return;
          }
          throw declineErr;
        }
        end = { restored: 0, gone: 0 };
      }
    });
  } catch (err) {
    // A held lock and an unreachable lock service are the route's answers
    // (423 / 503), not this module's to translate, and not a fault to report.
    if (
      err instanceof AppointmentBusyError ||
      err instanceof BookingLockUnavailableError
    ) {
      throw err;
    }
    reportSentryError(err, {
      subsystem: "bookings",
      op: "reschedule-decline",
      // Carries the restore miss when there was one, so a fault raised by the
      // fallback's own commit is still attributable to the original time being
      // gone rather than reading as a bare decline failure.
      extra: {
        rescheduleRequestId,
        ...(restoreMiss === null ? {} : { restoreMiss: String(restoreMiss) }),
      },
    });
    throw err;
  }

  if (roleLost) return { done: false, reason: "ROLE_LOST" };
  if (answerLost) return { done: false, reason: "PROPOSAL_NOT_OPEN" };

  // Anything short of every released session is a booking that still owes
  // somebody a time, and that is the case an operator has to see: DECLINED's
  // copy asserts the original time is kept, so a stranded booking must not be
  // sent that arm, and a booking left PENDING with released sessions is the
  // shape the refunding sweeps select. The `SystemEvent` row is the durable
  // half — `reportSentryError` alone evaporates, and this is the only trace
  // that the buyer is still owed sessions.
  //
  // `end` is the restore helper's own MATCHED COUNT, assigned from inside
  // the locked transaction above, so this is the writer's answer rather than a
  // re-read of its effect. That distinction is the point: the route used to
  // recount the rows after the lock was released, and a booking whose slots
  // changed in between got a code describing somebody else's write.
  const restoredFully =
    end.restored + end.gone === request.releasedOccurrenceIds.length;

  if (restoreMiss === null) {
    reportPartialRestore(request, end, "reschedule-decline");
  }

  if (!restoredFully) {
    const stranded =
      restoreMiss ?? new Error("reschedule-decline: restore was partial");
    reportSentryError(stranded, {
      subsystem: "bookings",
      op: "reschedule-decline-restore-miss",
      // Modelled — the original time being gone is an answer, not a fault class
      // — but warning-level, because a buyer is still owed a session. The expiry
      // sweep reports the same shape the same way.
      expected: true,
      level: "warning",
      extra: {
        rescheduleRequestId,
        appointmentId: request.appointmentId,
        releasedOccurrenceIds: request.releasedOccurrenceIds,
        restored: end.restored,
        parkedStatus,
      },
    });
    await recordSystemErrorSafe({
      organizationId: null,
      category: "RESCHEDULE",
      summary:
        "Declined reschedule left sessions needing new times; the booking is parked and a person must place them",
      err: stranded,
      context: {
        rescheduleRequestId,
        appointmentId: request.appointmentId,
        consultationId: request.appointment?.consultationId ?? null,
        mentorshipId: request.appointment?.mentorshipId ?? null,
        releasedOccurrenceIds: request.releasedOccurrenceIds,
        restored: end.restored,
        parkedStatus,
        restoreMiss: restoreMiss !== null,
      },
    });
  }

  await sendMoveNotices(notices, "reschedule-decline");

  // The route's DECLINED/RELEASED code and the notification above are both
  // driven by this one `restoredFully`, so the toast the counterparty reads and
  // the toast the initiator gets cannot describe one decline two different ways.
  // Reporting it is also what lets the route stop re-reading the rows: the
  // writer is the authority on what it wrote.
  return { done: true, restoredFully, sessionGone: end.gone > 0 || undefined };
}
