import type { RescheduleInitiatorRole } from "@prisma/client";

import type { Session } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { reportSentryError } from "@/lib/observability/report";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  withAppointmentLock,
} from "@/utils/appointmentlock";
import {
  RESCHEDULE_OPEN_STATUSES,
  transitionRescheduleRequest,
} from "@/lib/booking/transitions";
import {
  reportPartialRestore,
  restoreRescheduledBooking,
  type MoveEndState,
} from "@/lib/booking/reschedule-restore";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import {
  sendMoveNotices,
  stageMoveEnding,
} from "@/lib/booking/reschedule-outcome-notice";
import {
  actsForRescheduleSide,
  learnerUserIdOf,
  isSuspendedLearnerOf,
  RESCHEDULE_SIDE_APPOINTMENT_SELECT,
} from "@/lib/booking/reschedule-side";

const EXPERT_USER = {
  select: { expertProfile: { select: { userId: true } } },
} as const;

/** The side check's fields, plus the plan's expert, the expert side's own party. */
const WITHDRAW_APPOINTMENT_SELECT = {
  ...RESCHEDULE_SIDE_APPOINTMENT_SELECT,
  consultation: {
    select: {
      ...RESCHEDULE_SIDE_APPOINTMENT_SELECT.consultation.select,
      consultationPlan: EXPERT_USER,
    },
  },
  mentorship: {
    select: {
      ...RESCHEDULE_SIDE_APPOINTMENT_SELECT.mentorship.select,
      mentorshipPlan: EXPERT_USER,
    },
  },
} as const;

/** What {@link rescheduleWithdrawAuthority} reads off an open request. */
export const WITHDRAW_AUTHORITY_SELECT = {
  initiatedById: true,
  initiatorRole: true,
  appointment: { select: WITHDRAW_APPOINTMENT_SELECT },
} as const;

type ExpertUser = { expertProfile: { userId: string } };

export type WithdrawableRequest = {
  initiatedById: string;
  initiatorRole: RescheduleInitiatorRole;
  appointment: {
    consultationId: string | null;
    mentorshipId: string | null;
    organizationId: string | null;
    consultation: {
      requestedBy: { userId: string };
      consultationPlan: ExpertUser;
    } | null;
    mentorship: {
      requestedBy: { userId: string };
      mentorshipPlan: ExpertUser;
    } | null;
    trial: {
      expertProfileId: string;
      learnerProfile: { userId: string };
      mentorshipPlan: { organizationId: string | null };
    } | null;
  };
};

export type WithdrawRefusal =
  "NOT_FOUND" | "NO_LONGER_A_PARTY" | "MEMBERSHIP_SUSPENDED";

export type WithdrawAuthority =
  | { allowed: true; sameSideActor: boolean }
  | { allowed: false; refusal: WithdrawRefusal };

/**
 * Whether this caller may withdraw an open reschedule. Its initiator may,
 * while they still act for the side they opened it from. A move an
 * organisation actor opened may also be withdrawn by anyone acting for that
 * same side (the learner for a sponsor admin's, the plan's expert for a
 * host-org operator's); a move the side's own party opened is theirs alone. A
 * learner suspended in the funding organisation moves nothing. The withdraw
 * route and the booking detail's Withdraw button both ask here.
 */
export async function rescheduleWithdrawAuthority(
  open: WithdrawableRequest,
  session: Session,
): Promise<WithdrawAuthority> {
  // Platform staff act for neither side: the expert answers their release.
  if (open.initiatorRole === "OPERATOR") {
    return { allowed: false, refusal: "NOT_FOUND" };
  }
  const isInitiator = open.initiatedById === session.user.id;
  const actsForSide = await actsForRescheduleSide(
    open.initiatorRole,
    open.appointment,
    session,
  );
  const sidePartyUserId =
    open.initiatorRole === "LEARNER"
      ? learnerUserIdOf(open.appointment)
      : (open.appointment.consultation?.consultationPlan.expertProfile.userId ??
        open.appointment.mentorship?.mentorshipPlan.expertProfile.userId);
  const sameSideActor =
    !isInitiator && actsForSide && open.initiatedById !== sidePartyUserId;
  if (!isInitiator && !sameSideActor) {
    return { allowed: false, refusal: "NOT_FOUND" };
  }
  if (!actsForSide) return { allowed: false, refusal: "NO_LONGER_A_PARTY" };
  if (await isSuspendedLearnerOf(open.appointment, session.user.id)) {
    return { allowed: false, refusal: "MEMBERSHIP_SUSPENDED" };
  }
  return { allowed: true, sameSideActor };
}

/**
 * The initiating side takes its reschedule back, and the booking stays exactly
 * as it was, through the ending expiry and decline share
 * (`lib/booking/reschedule-restore.ts`).
 */
export async function withdrawRescheduleRequest(args: {
  rescheduleRequestId: string;
  /** The initiator, unless `sameSideActor` is set. */
  withdrawnById: string;
  /**
   * The caller proved the withdrawer acts for the initiator's side of a move
   * an organisation actor opened, so they need not be the initiator.
   */
  sameSideActor?: boolean;
  /** False when the counterparty never heard of the request, so no notice goes out. */
  notify?: boolean;
  /** Asked once the lock is held: a role lost while the request waited writes nothing. */
  refusalNow?: () => Promise<WithdrawRefusal | null>;
}): Promise<{
  withdrawn: boolean;
  /** Set when a session it named was dropped or cancelled meanwhile, so it does not stand. */
  sessionGone?: boolean;
  reason?: string;
  refusal?: WithdrawRefusal;
}> {
  const {
    rescheduleRequestId,
    withdrawnById,
    sameSideActor = false,
    notify = true,
  } = args;

  const request = await prisma.rescheduleRequest.findUnique({
    where: { id: rescheduleRequestId },
    select: {
      id: true,
      status: true,
      initiatedById: true,
      releasedOccurrenceIds: true,
      appointmentId: true,
      createdAt: true,
      originStatus: true,
      appointment: {
        select: {
          consultationId: true,
          mentorshipId: true,
        },
      },
    },
  });

  if (!request) return { withdrawn: false, reason: "PROPOSAL_NOT_FOUND" };

  // Withdrawal belongs to the initiating side. The other side already has
  // Decline, which ends the same request with a different meaning and a
  // different outcome for the slots — giving them this too would just be a
  // second Decline wearing a friendlier word.
  if (!sameSideActor && request.initiatedById !== withdrawnById) {
    return { withdrawn: false, reason: "NOT_INITIATOR" };
  }
  if (!RESCHEDULE_OPEN_STATUSES.includes(request.status)) {
    return { withdrawn: false, reason: "PROPOSAL_NOT_OPEN" };
  }

  let end: MoveEndState = { restored: 0, gone: 0 };
  let notices: StagedNotificationBundle = {};
  let refusal: WithdrawRefusal | null = null;
  try {
    // #1583 A-P0-04 — the withdraw is a lifecycle mutation like accept and
    // cancel; it serialises on the appointment atom, and the tx opens inside.
    refusal = await withAppointmentLock(request.appointmentId, async () => {
      const refused = (await args.refusalNow?.()) ?? null;
      if (refused) return refused;
      await prisma.$transaction(async (tx) => {
        // The CAS is the guard: if the other party answered while we were
        // deciding, this matches zero rows and throws.
        await transitionRescheduleRequest(tx, {
          actorUserId: withdrawnById,
          appointmentId: request.appointmentId,
          where: { id: request.id },
          to: "WITHDRAWN",
          data: { resolvedById: withdrawnById },
        });

        end = await restoreRescheduledBooking(tx, request, {
          actorUserId: withdrawnById,
          reason: "reschedule withdrawn",
          op: "reschedule-withdraw",
        });
        // Both parties hear the booking keeps its original time, while it has one.
        if (notify) {
          notices = await stageMoveEnding(tx, {
            requestId: request.id,
            outcome: "WITHDRAWN",
          });
        }
      });
      return null;
    });
  } catch (err) {
    // A lost CAS is a MODELLED outcome, not a fault: the other party accepted
    // or declined while this withdrawal was in flight. Reporting it as an error
    // would page on ordinary two-party contention, and the route would answer
    // 500 instead of the 409 this actually is.
    if (err instanceof IllegalTransitionError) {
      return { withdrawn: false, reason: "PROPOSAL_NOT_OPEN" };
    }
    // Only a session an earlier build released can have lost its time: the
    // overlap constraint refuses the flip back, the transaction rolled back
    // whole, and the open proposal is an answer (409), not a fault (500).
    if (isExclusionViolation(err)) {
      return { withdrawn: false, reason: "ORIGINAL_TIME_TAKEN" };
    }
    // A held lock and an unreachable lock service are the route's answers (423 / 503).
    if (
      err instanceof AppointmentBusyError ||
      err instanceof BookingLockUnavailableError
    ) {
      throw err;
    }
    reportSentryError(err, {
      subsystem: "bookings",
      op: "reschedule-withdraw",
      extra: {
        rescheduleRequestId,
        releasedOccurrenceIds: request.releasedOccurrenceIds,
      },
    });
    throw err;
  }

  if (refusal) return { withdrawn: false, reason: refusal, refusal };

  reportPartialRestore(request, end, "reschedule-withdraw");

  await sendMoveNotices(notices, "reschedule-withdraw");

  return { withdrawn: true, sessionGone: end.gone > 0 || undefined };
}
