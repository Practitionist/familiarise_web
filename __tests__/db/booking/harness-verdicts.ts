/** Session-verdict fixtures for the database tier: a settled room with one stay, a classified report, a confirmation read. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import { createOrReuseSupportCase } from "../../../lib/support/case-service";
import { intakeFor } from "../seed";

/** The session's ended room, its attendance settled at `settledAt`, with each of `stayUserIds` there from start to end. */
export async function settledRoomWithStay(
  occurrenceId: string,
  stayUserIds: string | readonly string[],
  settledAt: Date,
) {
  const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: occurrenceId },
    select: { startsAt: true, endsAt: true },
  });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `occurrence-${occurrenceId}`,
      appointmentOccurrenceId: occurrenceId,
      endedAt: session.endsAt,
      endedReason: "SESSION_TIMEOUT",
      attendanceSettledAt: settledAt,
    },
  });
  await prisma.meetingPresence.createMany({
    data: [stayUserIds].flat().map((userId) => ({
      meetingId: meeting.id,
      appointmentOccurrenceId: occurrenceId,
      userId,
      userSessionId: `${userId}-${randomUUID()}`,
      joinedAt: session.startsAt,
      leftAt: session.endsAt,
    })),
  });
}

/** A no-show report on the session, its reason answered at `answeredAt`. */
export async function fileReport(
  userId: string,
  session: { appointmentId: string; occurrenceId: string },
  flowReason: string,
  answeredAt: Date,
) {
  const { supportCase } = await createOrReuseSupportCase(
    intakeFor(userId, {
      category: "NO_SHOW",
      appointmentId: session.appointmentId,
      appointmentOccurrenceId: session.occurrenceId,
    }),
  );
  await prisma.supportCase.update({
    where: { id: supportCase.id },
    data: { flowReason, flowReasonAt: answeredAt },
  });
  return supportCase;
}

/** When the session's verdict was confirmed, or null. */
export const confirmedAt = async (occurrenceId: string) =>
  (
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: occurrenceId },
      select: { outcomeConfirmedAt: true },
    })
  ).outcomeConfirmedAt;

const HOUR_MS = 3_600_000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

/** A strong host absence on a class session, voided three hours ago with its report window open: `waiterUserId` waited it out. */
export async function openHostVoid(occurrenceId: string, waiterUserId: string) {
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: hoursAgo(3),
      voidedAt: hoursAgo(3),
    },
  });
  await settledRoomWithStay(occurrenceId, waiterUserId, hoursAgo(4));
}

/** Nobody disputed the session's verdict in its 48 hours, and the pass that confirms it runs. */
export async function windowCloses(occurrenceId: string) {
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { outcomeAt: hoursAgo(49) },
  });
  await confirmClosedOutcomes(new Date(), () => false);
}

/** A strong learner absence whose report window closed an hour ago: the host waited, no learner came. */
export async function closedLearnerAbsence(
  occurrenceId: string,
  hostUserId: string,
) {
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { outcome: "LEARNER_ABSENT", outcomeAt: hoursAgo(49) },
  });
  await settledRoomWithStay(occurrenceId, hostUserId, hoursAgo(50));
}
