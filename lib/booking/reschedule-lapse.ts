import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import prisma from "@/lib/prisma";
import { transitionRescheduleRequest } from "@/lib/booking/transitions";
import {
  isRestoreMiss,
  restoreRescheduledBooking,
} from "@/lib/booking/reschedule-restore";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  withAppointmentLock,
} from "@/utils/appointmentlock";

const LAPSE_REASON = "Proposal lapsed without an answer";

/**
 * Ends a move past its deadline ahead of the expiry job, under the appointment
 * lock: a new move may open at once, and a session an earlier build released
 * opens at its original time. A taken original time or a busy lock is left to
 * the job. Returns whether the booking stands as it was.
 */
export async function settleLapsedProposal(
  appointmentId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const row = await prisma.rescheduleRequest.findFirst({
    where: { openForAppointmentId: appointmentId, expiresAt: { lte: now } },
    select: {
      id: true,
      appointmentId: true,
      createdAt: true,
      originStatus: true,
      releasedOccurrenceIds: true,
      appointment: { select: { consultationId: true, mentorshipId: true } },
    },
  });
  if (!row) return false;
  // Loaded on use: the booking readers import this module and must not load the notifier.
  const { stageMoveEnding, sendMoveNotices } =
    await import("@/lib/booking/reschedule-outcome-notice");
  let ended: { restored: number; notices: StagedNotificationBundle };
  try {
    ended = await withAppointmentLock(appointmentId, () =>
      prisma.$transaction(async (tx) => {
        await transitionRescheduleRequest(tx, {
          where: { id: row.id },
          to: "EXPIRED",
          whereAnd: { expiresAt: { lte: now } },
          reason: LAPSE_REASON,
        });
        const { restored } = await restoreRescheduledBooking(tx, row, {
          actorUserId: null,
          reason: LAPSE_REASON,
          op: "reschedule-lapse",
        });
        const notices =
          restored > 0
            ? await stageMoveEnding(tx, {
                requestId: row.id,
                outcome: "EXPIRED",
              })
            : {};
        return { restored, notices };
      }),
    );
  } catch (error) {
    if (
      error instanceof IllegalTransitionError ||
      error instanceof AppointmentBusyError ||
      error instanceof BookingLockUnavailableError ||
      isRestoreMiss(error)
    ) {
      return false;
    }
    throw error;
  }
  await sendMoveNotices(ended.notices, "reschedule-lapse");
  return ended.restored > 0;
}
