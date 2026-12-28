// Confirming a held 1:1 takes no new time, but a hold that lapsed reads as free
// and may be booked over, so its confirmation takes the same time try-locks a
// new booking does, before it re-checks the time.

import { AppointmentsType, type Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { liveLearnerSeat } from "@/lib/booking/participants";
import type { LearnerTimeEntry, SlotBatchEntry } from "@/utils/appointmentlock";

/** The time a held 1:1 confirms: its experts' (host, and a buyer who is one) and its learner's. */
export interface HeldTimes {
  sessions: { startsAt: Date; endsAt: Date }[];
  experts: SlotBatchEntry[];
  learners: LearnerTimeEntry[];
}

/**
 * The unconfirmed sessions of a 1:1, read before the confirming transaction so
 * their locks can be its first statement. A group event answers none: its seats
 * may clash by design.
 */
export async function readHeldTimes(
  booking: Prisma.AppointmentWhereInput,
): Promise<HeldTimes> {
  const held = await prisma.appointment.findFirst({
    where: {
      ...booking,
      appointmentType: {
        in: [
          AppointmentsType.CONSULTATION,
          AppointmentsType.MENTORSHIP,
          AppointmentsType.TRIAL,
        ],
      },
    },
    relationLoadStrategy: "join",
    select: {
      occurrences: {
        where: { isTentative: true, ...liveOccurrenceWhere },
        select: { startsAt: true, endsAt: true, expertProfileId: true },
      },
      participants: {
        where: liveLearnerSeat(),
        select: {
          userId: true,
          user: { select: { expertProfile: { select: { id: true } } } },
        },
      },
    },
  });
  const sessions = held?.occurrences ?? [];
  const learners = held?.participants ?? [];
  return {
    sessions,
    experts: sessions.flatMap(({ startsAt, endsAt, expertProfileId }) =>
      [expertProfileId, ...learners.map((l) => l.user.expertProfile?.id)]
        .filter((id): id is string => !!id)
        .map((id) => ({ expertProfileId: id, startsAt, endsAt })),
    ),
    learners: sessions.flatMap(({ startsAt, endsAt }) =>
      learners.map(({ userId }) => ({ userId, startsAt, endsAt })),
    ),
  };
}

/** Whether every session, as the transaction reads it now, is one `held` was read for. */
export function coversSessions(
  held: HeldTimes,
  sessions: Readonly<HeldTimes["sessions"]>,
): boolean {
  const windowOf = (s: HeldTimes["sessions"][number]) =>
    `${s.startsAt.getTime()}-${s.endsAt.getTime()}`;
  const windows = new Set(held.sessions.map(windowOf));
  return sessions.every((session) => windows.has(windowOf(session)));
}
