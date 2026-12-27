/**
 * The learners copied into a class's extra sessions. A copy only marks its learner busy then: the room, the reminders
 * and the calendar read the seat on the class itself, so a missing copy never lets anyone in or keeps anyone out.
 */
import type { Prisma } from "@prisma/client";

import { cancellationReasonLabel } from "@/lib/novu/humanize";
import type { Tx } from "@/lib/prisma";
import {
  LIVE_PARTICIPANT_STATUSES,
  PAID_PARTICIPANT_STATUSES,
  releaseParticipant,
  RELEASED_PARTICIPANT_STATUSES,
  transitionParticipant,
} from "./participants";

/** A learner whose seat on the class is paid for, or free, and still held. */
export const SOLD_LEARNER_SEAT = {
  role: "LEARNER",
  status: { in: PAID_PARTICIPANT_STATUSES },
} satisfies Prisma.AppointmentParticipantWhereInput;

const extrasAhead = (parentAppointmentId: string, now: Date) =>
  ({
    extraOfAppointmentId: parentAppointmentId,
    occurrences: {
      some: {
        completionStatus: "SCHEDULED",
        deletedAt: null,
        startsAt: { gt: now },
      },
    },
  }) satisfies Prisma.AppointmentWhereInput;

/** Whether a class or plan has an extra that has not started; read before its cancel, which ends them. */
export async function hasExtrasAhead(
  db: Pick<Tx, "appointment">,
  parentAppointmentId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const extra = await db.appointment.findFirst({
    where: extrasAhead(parentAppointmentId, now),
    select: { id: true },
  });
  return extra !== null;
}

/** The reason the cancel notice of a class or plan gives, saying also that its extra sessions end with it. */
export const reasonWithExtras = (
  reason: string | undefined,
  hadExtras: boolean,
): string | undefined =>
  hadExtras
    ? `${cancellationReasonLabel(reason)}. Its extra sessions are cancelled too`
    : reason;

/**
 * Brings the learners of every extra still ahead in line with the class's seats. Called in the transaction that
 * confirms or ends a seat; a class with no extra ahead costs one read, and running it again changes nothing.
 */
export async function syncExtraSeats(
  tx: Pick<
    Tx,
    "appointment" | "appointmentParticipant" | "bookingStatusHistory"
  >,
  parentAppointmentId: string,
  now: Date = new Date(),
): Promise<void> {
  const extras = await tx.appointment.findMany({
    where: extrasAhead(parentAppointmentId, now),
    select: { id: true, organizationId: true },
  });
  if (extras.length === 0) return;
  const [seats, copies] = await Promise.all([
    tx.appointmentParticipant.findMany({
      where: { appointmentId: parentAppointmentId, ...SOLD_LEARNER_SEAT },
      select: { userId: true },
    }),
    tx.appointmentParticipant.findMany({
      where: { appointmentId: { in: extras.map((extra) => extra.id) } },
      select: { appointmentId: true, userId: true, status: true },
    }),
  ]);
  const seated = [...new Set(seats.map((seat) => seat.userId))];
  for (const { id: appointmentId, organizationId } of extras) {
    const own = copies.filter((copy) => copy.appointmentId === appointmentId);
    const known = new Set(own.map((copy) => copy.userId));
    const joining = seated.filter((userId) => !known.has(userId));
    if (joining.length > 0) {
      await tx.appointmentParticipant.createMany({
        data: joining.map((userId) => ({
          appointmentId,
          userId,
          role: "LEARNER" as const,
          status: "CONFIRMED" as const,
          organizationId,
        })),
        skipDuplicates: true,
      });
    }
    const returning = own.filter(
      (copy) =>
        RELEASED_PARTICIPANT_STATUSES.includes(copy.status) &&
        seated.includes(copy.userId),
    );
    if (returning.length > 0) {
      await transitionParticipant(
        tx,
        { appointmentId, userId: { in: returning.map((c) => c.userId) } },
        "CONFIRMED",
        { fromIn: RELEASED_PARTICIPANT_STATUSES },
      );
    }
    const leaving = own.filter(
      (copy) =>
        LIVE_PARTICIPANT_STATUSES.includes(copy.status) &&
        !seated.includes(copy.userId),
    );
    if (leaving.length > 0) {
      await releaseParticipant(tx, {
        appointmentId,
        userId: { in: leaving.map((c) => c.userId) },
      });
    }
  }
}
