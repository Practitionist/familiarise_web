/** The answer a reschedule gives once its request is open, built the same for the run that wrote it and for a rerun that finds it. */
import type { RescheduleRequestStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { ReleasedSessionsSchema } from "@/lib/booking/released-sessions";

export function releaseAnswer(release: {
  /** Chosen mentorship sessions only, not the whole booking. */
  perSession: boolean;
  releasedStarts: readonly Date[];
  slotsMoved: number;
  /** The parent ids the auto-confirm after the commit needs. */
  logContext: {
    consultationId?: string;
    mentorshipId?: string;
    trialId?: string;
  };
  /** The request with the times it carries; null when it names none. */
  proposal: { id: string; expiresAt: Date } | null;
}) {
  const { releasedStarts, proposal } = release;
  const sessionsAffected = releasedStarts.length;
  const wholeOrOne =
    sessionsAffected === 1 ? "individual_session" : "multiple_sessions";
  return {
    success: true,
    rescheduleType: release.perSession ? wholeOrOne : "entire_booking",
    // An auto-confirm replaces the moved rows, so the time they held is kept here.
    releasedAt: releasedStarts.reduce<Date | null>(
      (earliest, at) => (!earliest || at < earliest ? at : earliest),
      null,
    ),
    sessionsAffected,
    slotsAffected: sessionsAffected,
    // Below the count asked for when some were already over and left alone.
    slotsMoved: release.slotsMoved,
    message:
      sessionsAffected === 1
        ? "Your request was sent. The session keeps its time until a new one is set."
        : "Your request was sent. The sessions keep their times until new ones are set.",
    logContext: release.logContext,
    // Only a request with times can auto-confirm or be answered.
    rescheduleRequestId: proposal?.id ?? null,
    proposalExpiresAt: proposal?.expiresAt ?? null,
  };
}

/** The request that already committed under this operation's id, or null when none did. */
export async function readCommittedRelease(
  requestId: string,
  /** The request names the sessions it moves. */
  namesSessions: boolean,
): Promise<{
  status: RescheduleRequestStatus;
  answer: ReturnType<typeof releaseAnswer>;
} | null> {
  const request = await prisma.rescheduleRequest.findUnique({
    where: { id: requestId },
    relationLoadStrategy: "join",
    select: {
      status: true,
      expiresAt: true,
      releasedOccurrenceIds: true,
      releasedSessions: true,
      _count: { select: { proposedTimes: true } },
      appointment: {
        select: {
          consultationId: true,
          mentorshipId: true,
          trial: { select: { id: true } },
        },
      },
    },
  });
  if (!request) return null;
  const { appointment } = request;
  return {
    status: request.status,
    answer: releaseAnswer({
      perSession: namesSessions && appointment.mentorshipId !== null,
      releasedStarts: ReleasedSessionsSchema.parse(
        request.releasedSessions,
      ).map((session) => new Date(session.startsAt)),
      slotsMoved: request.releasedOccurrenceIds.length,
      logContext: {
        consultationId: appointment.consultationId ?? undefined,
        mentorshipId: appointment.mentorshipId ?? undefined,
        trialId: appointment.trial?.id,
      },
      proposal:
        request._count.proposedTimes > 0
          ? { id: requestId, expiresAt: request.expiresAt }
          : null,
    }),
  };
}
