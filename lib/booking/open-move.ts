import type { Prisma } from "@prisma/client";

import { withMovingSessionsGivenUp } from "@/lib/appointments/open-move";
import type { AppointmentWithSlots } from "@/lib/booking/allocation/types";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { AllocationConflictError } from "@/utils/scheduling-engine/errors";
import type { EventType } from "@/utils/scheduling-engine/types";
import {
  RESCHEDULE_OPEN_STATUSES,
  transitionOccurrenceCompletion,
} from "./transitions";

/** The booking's one open move, as `withMovingSessionsGivenUp` reads it. */
export const OPEN_MOVE_READ = {
  where: { status: "PENDING_REVIEW" },
  orderBy: { createdAt: "desc" },
  take: 1,
  select: { expiresAt: true, releasedOccurrenceIds: true },
} satisfies Prisma.Appointment$rescheduleRequestsArgs;

/** An event's appointments as an allocation replaces them: a session on the move counts as given up. */
export async function readEventAppointments(
  db: Pick<PrismaLike, "appointment">,
  eventType: EventType,
  eventId: string,
): Promise<AppointmentWithSlots[]> {
  const rows = await db.appointment.findMany({
    where: {
      [`${eventType}Id`]: eventId,
    } as Prisma.AppointmentWhereInput,
    include: { occurrences: true, rescheduleRequests: OPEN_MOVE_READ },
  });
  return rows.map((row) => withMovingSessionsGivenUp(row));
}

/** What a placement answers when the move it would complete ended first. */
export const moveEndedError = () =>
  new AllocationConflictError(
    "This request to move the session has ended. Reload the booking to see its time.",
    "RESCHEDULE_NO_LONGER_OPEN",
  );

/**
 * Gives up the old times of the sessions a move replaces, in the transaction
 * that writes the new ones. Only an open request inside its deadline may do
 * it: once the request ended, each session keeps its time.
 */
export async function giveUpMovedSessionsInTx(
  tx: Tx,
  sessionIds: readonly string[],
  meta: { actorUserId?: string | null; reason?: string | null } = {},
  now: Date = new Date(),
): Promise<void> {
  if (sessionIds.length === 0) return;
  // A session released by an earlier build has given its time up already.
  const kept = (
    await tx.appointmentOccurrence.findMany({
      where: {
        id: { in: [...sessionIds] },
        completionStatus: "SCHEDULED",
        deletedAt: null,
      },
      select: { id: true },
    })
  ).map((row) => row.id);
  if (kept.length === 0) return;
  const open = await tx.rescheduleRequest.count({
    where: {
      status: { in: RESCHEDULE_OPEN_STATUSES },
      releasedOccurrenceIds: { hasEvery: kept },
      expiresAt: { gt: now },
    },
  });
  if (open === 0) throw moveEndedError();
  const givenUp = await transitionOccurrenceCompletion(tx, {
    ...meta,
    where: { id: { in: kept }, deletedAt: null },
    to: "RESCHEDULED",
    fromIn: ["SCHEDULED"],
    data: { isTentative: true },
    allowZero: true,
  });
  if (givenUp !== kept.length) throw moveEndedError();
}
