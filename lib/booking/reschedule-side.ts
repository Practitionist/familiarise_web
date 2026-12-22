import type { RescheduleInitiatorRole } from "@prisma/client";
import type { Session } from "@/lib/auth";
import { resolveEventHostActor } from "@/lib/auth-helpers";
import { isOrgAdminOfAppointment } from "@/lib/booking/org-actor";
import {
  isNamedExpertOfPlan,
  trialPlanOf,
} from "@/lib/enterprise/membership-guards";
import prisma from "@/lib/prisma";
import { isSuspendedInFundingOrg } from "@/lib/enterprise/suspended-member-sessions";

/** The booking fields an open reschedule's side check reads. */
export const RESCHEDULE_SIDE_APPOINTMENT_SELECT = {
  consultationId: true,
  mentorshipId: true,
  organizationId: true,
  consultation: { select: { requestedBy: { select: { userId: true } } } },
  mentorship: { select: { requestedBy: { select: { userId: true } } } },
  trial: {
    select: {
      expertProfileId: true,
      learnerProfile: { select: { userId: true } },
      mentorshipPlan: { select: { organizationId: true } },
    },
  },
} as const;

type SideAppointment = {
  consultationId: string | null;
  mentorshipId: string | null;
  organizationId: string | null;
  consultation: { requestedBy: { userId: string } } | null;
  mentorship: { requestedBy: { userId: string } } | null;
  trial: {
    expertProfileId: string;
    learnerProfile: { userId: string };
    mentorshipPlan: { organizationId: string | null };
  } | null;
};

function eventOf(appointment: SideAppointment) {
  if (appointment.consultationId) {
    return { type: "consultation" as const, id: appointment.consultationId };
  }
  if (appointment.mentorshipId) {
    return { type: "subscription" as const, id: appointment.mentorshipId };
  }
  return null;
}

export function consulteeUserIdOf(
  appointment: SideAppointment | null | undefined,
): string | undefined {
  return (
    appointment?.consultation?.requestedBy.userId ??
    appointment?.mentorship?.requestedBy.userId ??
    appointment?.trial?.learnerProfile.userId
  );
}

/**
 * Whether this caller acts for one side of a booking today: the consultee side
 * is the buyer or the paying org's admin; the consultant side is the expert or
 * a host-org operator, and for a trial only its own expert, under the same
 * organisation rule as every other booking.
 */
export async function actsForRescheduleSide(
  side: RescheduleInitiatorRole,
  appointment: SideAppointment | null,
  session: Session,
): Promise<boolean> {
  if (!appointment) return false;
  if (side === "LEARNER") {
    if (session.user.id === consulteeUserIdOf(appointment)) return true;
    return isOrgAdminOfAppointment(session.user.id, appointment, "reschedule");
  }
  if (appointment.trial) {
    return isNamedExpertOfPlan(
      prisma,
      trialPlanOf(appointment.trial),
      session.user.expertProfileId,
    );
  }
  const event = eventOf(appointment);
  if (!event) return false;
  // Judged as a party only: a STAFF or ADMIN expert is still the expert, and a
  // non-party operator answers null rather than "staff".
  const host = await resolveEventHostActor(session, event.type, event.id, {
    asParty: true,
  });
  return host === "consultant" || host === "host-org";
}

/** The booking's learner is suspended in the organisation funding it, so moves nothing. */
export async function isSuspendedLearnerOf(
  appointment: SideAppointment | null | undefined,
  userId: string,
): Promise<boolean> {
  return (
    userId === consulteeUserIdOf(appointment) &&
    isSuspendedInFundingOrg(userId, appointment?.organizationId)
  );
}
