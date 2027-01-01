import type { Prisma } from "@prisma/client";

import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import type { PrismaLike } from "@/lib/prisma";
import type { ProposedTimeWire } from "@/lib/scheduling/proposed-times";

const LEARNER_NAME = {
  select: { user: { select: { name: true } } },
} satisfies Prisma.LearnerProfileDefaultArgs;

/**
 * The times this expert has proposed for a move and the learner can still accept,
 * inside the window, in time order. They hold nothing; only the expert's own grid
 * shows them, because they name the learner.
 */
export async function readProposedTimes(
  db: PrismaLike,
  expertProfileId: string,
  window: { startsAt: Date; endsAt: Date },
  now: Date,
): Promise<ProposedTimeWire[]> {
  const inWindow = {
    startsAt: { lt: window.endsAt },
    endsAt: { gt: window.startsAt },
  };
  const requests = await db.rescheduleRequest.findMany({
    relationLoadStrategy: "join",
    where: {
      status: { in: RESCHEDULE_OPEN_STATUSES },
      initiatorRole: "EXPERT",
      expiresAt: { gt: now },
      appointment: { occurrences: { some: { expertProfileId } } },
      proposedTimes: { some: inWindow },
    },
    select: {
      proposedTimes: {
        where: inWindow,
        orderBy: { startsAt: "asc" },
        select: { startsAt: true, endsAt: true },
      },
      appointment: {
        select: {
          consultation: {
            select: {
              consultationPlan: { select: { title: true } },
              requestedBy: LEARNER_NAME,
            },
          },
          mentorship: {
            select: {
              mentorshipPlan: { select: { title: true } },
              requestedBy: LEARNER_NAME,
            },
          },
          trial: {
            select: {
              mentorshipPlan: { select: { title: true } },
              learnerProfile: LEARNER_NAME,
            },
          },
        },
      },
    },
  });
  return requests
    .flatMap(({ proposedTimes, appointment }) => {
      const { consultation, mentorship, trial } = appointment;
      const title =
        consultation?.consultationPlan.title ??
        mentorship?.mentorshipPlan.title ??
        trial?.mentorshipPlan?.title ??
        "a booking";
      const learner =
        consultation?.requestedBy ??
        mentorship?.requestedBy ??
        trial?.learnerProfile;
      return proposedTimes.map((time) => ({
        startsAt: time.startsAt.toISOString(),
        endsAt: time.endsAt.toISOString(),
        title,
        with: learner?.user.name ?? null,
      }));
    })
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
}
