import type { Prisma } from "@prisma/client";

import { liveParticipant } from "@/lib/booking/participants";

/** A 1:1 booking whose learner or expert matches `user`; erasing either one erases its recordings. */
export function oneToOneAppointmentOf(
  user: Prisma.UserWhereInput,
): Prisma.AppointmentWhereInput {
  const expert = { expertProfile: { user } };
  const booking: Prisma.AppointmentWhereInput = {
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
  // A mentorship's extra sessions are as private as the mentorship.
  return {
    OR: [
      booking,
      { appointmentType: "EXTRA_SESSION", extraOf: { is: booking } },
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
