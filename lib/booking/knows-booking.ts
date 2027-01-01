import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";

/**
 * Whether this person is tied to a booking, in any status: its buyer, a payer, a seat on it, its expert or co-host, or a
 * member of the organisation that hosts or funds it. A door that refuses anyone else answers as it does for an unknown
 * id, so no status says whether a booking exists.
 */
export async function knowsBooking(
  db: Pick<Tx, "appointment">,
  userId: string,
  appointmentId: string,
): Promise<boolean> {
  const member = { orgMemberships: { some: { userId } } };
  const plan = {
    OR: [{ expertProfile: { userId } }, { organization: member }],
  };
  const teamPlan = {
    OR: [
      { expertProfile: { userId } },
      { organization: member },
      { collaborators: { some: { expertProfile: { userId } } } },
    ],
  };
  const mentorship = {
    OR: [{ requestedBy: { userId } }, { mentorshipPlan: plan }],
  };
  const classRun = { classPlan: teamPlan };
  const tie = {
    OR: [
      { participants: { some: { userId } } },
      { payments: { some: { OR: [{ userId }, { organization: member }] } } },
      { organization: member },
      {
        consultation: {
          OR: [{ requestedBy: { userId } }, { consultationPlan: plan }],
        },
      },
      { mentorship },
      { webinar: { webinarPlan: teamPlan } },
      { class: classRun },
      {
        trial: {
          OR: [
            { learnerProfile: { userId } },
            { expertProfile: { userId } },
            { organization: member },
            { mentorshipPlan: plan },
          ],
        },
      },
      { extraOf: { OR: [{ mentorship }, { class: classRun }] } },
    ],
  } satisfies Prisma.AppointmentWhereInput;
  const found = await db.appointment.findFirst({
    where: { id: appointmentId, ...tie },
    select: { id: true },
  });
  return found !== null;
}
