import type { Prisma } from "@prisma/client";

import { liveParticipant } from "@/lib/booking/participants";

/** A 1:1 booking whose learner or expert matches `user`; erasing either one erases its recordings. */
export function oneToOneAppointmentOf(
  user: Prisma.UserWhereInput,
): Prisma.AppointmentWhereInput {
  const expert = { expertProfile: { user } };
  return {
    appointmentType: { in: ["CONSULTATION", "MENTORSHIP", "TRIAL"] },
    OR: [
      { participants: { some: { ...liveParticipant(), user } } },
      {
        consultation: {
          OR: [{ requestedBy: { user } }, { consultationPlan: expert }],
        },
      },
      {
        mentorship: {
          OR: [{ requestedBy: { user } }, { mentorshipPlan: expert }],
        },
      },
      {
        trial: {
          OR: [
            { learnerProfile: { user } },
            expert,
            { mentorshipPlan: expert },
          ],
        },
      },
    ],
  };
}

/** A recording of such a booking's session. */
export function oneToOneRecordingOf(
  user: Prisma.UserWhereInput,
): Prisma.RecordingWhereInput {
  return {
    meeting: { occurrence: { appointment: oneToOneAppointmentOf(user) } },
  };
}
