import "server-only";

import type { Prisma } from "@prisma/client";

/** What a Library search matches on a booking besides file names: its plan's title and the other person. */

const contains = (q: string) => ({ contains: q, mode: "insensitive" as const });

export function planTitleArms(q: string): Prisma.AppointmentWhereInput[] {
  const titled = { title: contains(q) };
  return [
    { consultation: { consultationPlan: titled } },
    { mentorship: { mentorshipPlan: titled } },
    { trial: { mentorshipPlan: titled } },
    { webinar: { webinarPlan: titled } },
    { class: { classPlan: titled } },
  ];
}

/** `side` is who is searched for: the expert when a learner asks, and so on. */
export function personNameArms(
  q: string,
  side: "expert" | "learner",
): Prisma.AppointmentWhereInput[] {
  const user = { user: { name: contains(q) } };
  if (side === "learner") {
    return [
      { consultation: { requestedBy: user } },
      { mentorship: { requestedBy: user } },
      { trial: { learnerProfile: user } },
    ];
  }
  return [
    { consultation: { consultationPlan: { expertProfile: user } } },
    { mentorship: { mentorshipPlan: { expertProfile: user } } },
    { trial: { expertProfile: user } },
    { webinar: { webinarPlan: { expertProfile: user } } },
    { class: { classPlan: { expertProfile: user } } },
  ];
}
