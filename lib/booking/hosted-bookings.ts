import {
  checkActiveAppointments,
  type ActiveAppointmentsResult,
} from "@/lib/booking/active-appointments";
import { LIVE_SLOT_WHERE } from "@/lib/booking/cancellation-scope";
import type { PrismaLike } from "@/lib/prisma";
import { NOT_DRAFT_EVENT } from "@/utils/scheduling-engine/occupancyPolicy";

/** The removal rule's open bookings, plus the sessions under way that rule stops counting at their start. */
export type HostedBookings = ActiveAppointmentsResult & {
  breakdown: ActiveAppointmentsResult["breakdown"] & {
    /** Live sessions that have started and not ended, on a webinar the user hosts or a webinar or class they co-host. */
    sessionsUnderWay: number;
    /** Ended webinar or class sessions they host or co-host whose attendance the outcome sweep has not classified. */
    sessionsAwaitingOutcome: number;
    /** Free extra sessions they host or co-host that have not been closed, whatever their class or mentorship has become. */
    extraSessions: number;
  };
};

/** "1 session under way", "2 sessions under way"; null for none. */
function sessionPhrase(count: number, state: string, kind = "session") {
  if (count === 0) return null;
  return `${count} ${count === 1 ? kind : `${kind}s`} ${state}`;
}

/**
 * Bookings the user still hosts or co-hosts as an expert; null with no expert
 * profile. Both erasure doors and the expert-profile deletion refuse while any
 * is open: nobody would be left to deliver or cancel it.
 */
export async function hostedBookingsForUser(
  db: PrismaLike,
  userId: string,
  now: Date = new Date(),
): Promise<HostedBookings | null> {
  const profile = await db.expertProfile.findFirst({
    where: { userId },
    select: { id: true },
  });
  if (!profile) return null;
  const acceptedCoHost = {
    collaborators: {
      some: { expertProfileId: profile.id, status: "ACCEPTED" as const },
    },
  };
  const hostsOrCoHosts = {
    OR: [{ expertProfileId: profile.id }, acceptedCoHost],
  };
  const [open, sessionsUnderWay, sessionsAwaitingOutcome, extraSessions] =
    await Promise.all([
      checkActiveAppointments(profile.id, db, "removal", now),
      // The removal rule counts a hosted webinar while `startsAt >= now` and a
      // co-hosted session while `startsAt > now`. Each arm here starts where that
      // one stops, on the same `now`, and runs until the session ends.
      db.appointmentOccurrence.count({
        where: {
          ...LIVE_SLOT_WHERE,
          endsAt: { gt: now },
          OR: [
            {
              startsAt: { lt: now },
              appointment: {
                deletedAt: null,
                ...NOT_DRAFT_EVENT,
                webinar: { webinarPlan: { expertProfileId: profile.id } },
              },
            },
            {
              startsAt: { lte: now },
              appointment: {
                deletedAt: null,
                ...NOT_DRAFT_EVENT,
                OR: [
                  { webinar: { webinarPlan: acceptedCoHost } },
                  { class: { classPlan: acceptedCoHost } },
                ],
              },
            },
          ],
        },
      }),
      // Classified means moved off SCHEDULED by the outcome sweep, about an hour after the end; until
      // then the verdict reads the hosts' presence, which the scrub would take their id off.
      db.appointmentOccurrence.count({
        where: {
          deletedAt: null,
          isTentative: false,
          completionStatus: "SCHEDULED",
          endsAt: { lte: now },
          appointment: {
            deletedAt: null,
            ...NOT_DRAFT_EVENT,
            OR: [
              { webinar: { webinarPlan: hostsOrCoHosts } },
              { class: { classPlan: hostsOrCoHosts } },
            ],
          },
        },
      }),
      db.appointmentOccurrence.count({
        where: {
          deletedAt: null,
          isTentative: false,
          completionStatus: "SCHEDULED",
          appointment: {
            deletedAt: null,
            extraOf: {
              is: {
                OR: [
                  { class: { classPlan: hostsOrCoHosts } },
                  {
                    mentorship: {
                      mentorshipPlan: { expertProfileId: profile.id },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    ]);
  const held = sessionsUnderWay + sessionsAwaitingOutcome + extraSessions;
  const details = [
    open.details,
    sessionPhrase(sessionsUnderWay, "under way"),
    sessionPhrase(
      sessionsAwaitingOutcome,
      "ended and awaiting the attendance check",
    ),
    sessionPhrase(extraSessions, "not finished", "extra session"),
  ];
  return {
    hasActive: open.hasActive || held > 0,
    total: open.total + held,
    breakdown: {
      ...open.breakdown,
      sessionsUnderWay,
      sessionsAwaitingOutcome,
      extraSessions,
    },
    details: details.filter(Boolean).join(", ") || undefined,
  };
}
