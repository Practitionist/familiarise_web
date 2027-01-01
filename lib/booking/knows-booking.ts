import type { Prisma } from "@prisma/client";

import { Refusal } from "@/lib/errors/refusal";
import type { Tx } from "@/lib/prisma";

/** Who is tied to a request, and to a booking in any status. */
function tiesOf(userId: string) {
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
  const consultation = {
    OR: [{ requestedBy: { userId } }, { consultationPlan: plan }],
  } satisfies Prisma.ConsultationWhereInput;
  const mentorship = {
    OR: [{ requestedBy: { userId } }, { mentorshipPlan: plan }],
  } satisfies Prisma.MentorshipWhereInput;
  const classRun = { classPlan: teamPlan };
  const appointment = {
    OR: [
      { participants: { some: { userId } } },
      { payments: { some: { OR: [{ userId }, { organization: member }] } } },
      { organization: member },
      { consultation },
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
  return { consultation, mentorship, appointment };
}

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
  const found = await db.appointment.findFirst({
    where: { id: appointmentId, ...tiesOf(userId).appointment },
    select: { id: true },
  });
  return found !== null;
}

export type RequestKind = "consultation" | "mentorship";

/** {@link knowsBooking} for a door that takes the request's own id; a request can have no booking row yet. */
export async function knowsRequest(
  db: Pick<Tx, "consultation" | "mentorship">,
  userId: string,
  kind: RequestKind,
  id: string,
): Promise<boolean> {
  const ties = tiesOf(userId);
  const booked = { appointment: ties.appointment };
  const select = { id: true } as const;
  const found =
    kind === "consultation"
      ? await db.consultation.findFirst({
          where: { id, OR: [ties.consultation, booked] },
          select,
        })
      : await db.mentorship.findFirst({
          where: { id, OR: [ties.mentorship, booked] },
          select,
        });
  return found !== null;
}

/** The refusal of a door for a request id that does not exist, and for a stranger to one that does. */
export const requestGone = () =>
  new Refusal({
    code: "NOT_FOUND",
    httpStatus: 404,
    userMessage: "This request no longer exists.",
  });
