import prisma from "@/lib/prisma";
import { isPrivileged } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { resolveOrgActor, type OrgActor } from "@/lib/booking/org-actor";
import { isNamedExpertOfPlan } from "@/lib/enterprise/membership-guards";

type CancelActorPlan = {
  expertProfileId: string | null;
  organizationId: string | null;
  expertProfile: { user: { id: string } } | null;
} | null;

type CancelActorRequest = {
  requestedById: string;
  requestedBy: { user: { id: string } };
};

/** The booking facts the cancel actor reads; both the preview and the POST load at least this. */
export type CancelActorAppointment = {
  id: string;
  organizationId: string | null;
  consultationId?: string | null;
  mentorshipId?: string | null;
  consultation:
    (CancelActorRequest & { consultationPlan: CancelActorPlan }) | null;
  mentorship: (CancelActorRequest & { mentorshipPlan: CancelActorPlan }) | null;
  webinar: { webinarPlan: CancelActorPlan } | null;
  class: { classPlan: CancelActorPlan } | null;
};

export type CancelActorUser = {
  id: string;
  role?: string | null;
  expertProfileId?: string | null;
  learnerProfileId?: string | null;
};

/** Who is cancelling and on which side of the refund tiers they sit. */
export type CancelActor = {
  /** A party to the booking, or an operator of the plan's host org. */
  isParticipant: boolean;
  isPrivilegedUser: boolean;
  isHostOrgOperator: boolean;
  /** The funding org's act-for-org membership, for a non-party who holds the grant. */
  orgActor: OrgActor | null;
  /** May cancel at all (a privileged non-party still needs the back-office door). */
  authorized: boolean;
  /** Named on the booking, holding a seat on it, or a member of its host or funding organisation in any status: refused as 403, not as an unknown id. */
  knowsBooking: boolean;
  /** The buyer of a 1:1 booking, held to the suspended-member refusal. */
  isLearner: boolean;
  expertUserId: string | null;
  learnerUserId: string | null;
  hostProfileId: string | null;
  /** Not the buyer's choice: the expert, a platform admin or a host-org operator. */
  isExpertInitiated: boolean;
  /** The plan's expert today acted themself (not an operator, an admin or one who has left); a paid booking earns a strike. */
  isExpertSideCancel: boolean;
  /** Acts for the plan's or the paying organisation, not as a side of the booking. */
  forOrganisation: boolean;
};

function planOf(appointment: CancelActorAppointment): CancelActorPlan {
  return (
    appointment.consultation?.consultationPlan ??
    appointment.mentorship?.mentorshipPlan ??
    appointment.webinar?.webinarPlan ??
    appointment.class?.classPlan ??
    null
  );
}

/** A seat in any status on the booking. */
async function holdsSeat(userId: string, appointmentId: string) {
  const seat = await prisma.appointmentParticipant.findFirst({
    where: { appointmentId, userId },
    select: { id: true },
  });
  return seat !== null;
}

/** A membership in any status in one of these organisations. */
async function isMemberOfAny(
  userId: string,
  organizationIds: (string | null)[],
): Promise<boolean> {
  const ids = organizationIds.filter((id): id is string => id !== null);
  if (ids.length === 0) return false;
  const membership = await prisma.orgMembership.findFirst({
    where: { userId, organizationId: { in: ids } },
    select: { id: true },
  });
  return membership !== null;
}

/** An active member of the organisation that owns the plan, holding `catalog.manage` there. */
export async function isHostOrgOperatorOf(
  userId: string,
  hostOrganizationId: string | null,
): Promise<boolean> {
  if (!hostOrganizationId) return false;
  const membership = await prisma.orgMembership.findUnique({
    where: {
      userId_organizationId: { userId, organizationId: hostOrganizationId },
    },
    select: {
      status: true,
      role: true,
      organization: { select: { status: true } },
    },
  });
  return (
    membership?.status === "ACTIVE" &&
    membership.organization.status !== "DEACTIVATED" &&
    hasOrgPermission(membership, "catalog.manage")
  );
}

/**
 * The one actor derivation the cancel preview and the cancel POST share, so the
 * preview never quotes a tier (or refuses a viewer) the POST would not.
 */
export async function resolveCancelActor(
  appointment: CancelActorAppointment,
  user: CancelActorUser,
): Promise<CancelActor> {
  const plan = planOf(appointment);
  const request = appointment.consultation ?? appointment.mentorship ?? null;
  const expertUserId = plan?.expertProfile?.user.id ?? null;
  const learnerUserId = request?.requestedBy.user.id ?? null;
  const hostProfileId = plan?.expertProfileId ?? null;

  const isHostOrgOperator = await isHostOrgOperatorOf(
    user.id,
    plan?.organizationId ?? null,
  );
  // On an organisation's plan the named expert is a party only while its active expert.
  const isPlanExpert = await isNamedExpertOfPlan(
    prisma,
    plan,
    user.expertProfileId,
  );
  // Attendees of a class or webinar leave through the roster route; this door
  // is the organiser's whole-event cancel.
  const isLearner =
    !!request &&
    !!user.learnerProfileId &&
    user.learnerProfileId === request.requestedById;
  const isParticipant = isPlanExpert || isLearner || isHostOrgOperator;

  const isPrivilegedUser = isPrivileged(user.role);
  const orgActor =
    !isParticipant && !isPrivilegedUser
      ? await resolveOrgActor(user.id, appointment, "cancel")
      : null;

  const isBuyer = user.id === learnerUserId;
  // True also after they left the plan's organisation; alone it sets only the refund tier.
  const isNamedOnPlan = !!user.expertProfileId && expertUserId === user.id;
  const authorized = isParticipant || isPrivilegedUser || orgActor !== null;
  return {
    isParticipant,
    isPrivilegedUser,
    isHostOrgOperator,
    orgActor,
    authorized,
    knowsBooking:
      authorized ||
      isBuyer ||
      (!!user.expertProfileId && hostProfileId === user.expertProfileId) ||
      (await holdsSeat(user.id, appointment.id)) ||
      (await isMemberOfAny(user.id, [
        plan?.organizationId ?? null,
        appointment.organizationId,
      ])),
    isLearner,
    expertUserId,
    learnerUserId,
    hostProfileId,
    // Party rules beat operator rules: an operator who bought the booking
    // cancels at the buyer's tier.
    isExpertInitiated:
      isNamedOnPlan ||
      (isPrivilegedUser && !isBuyer) ||
      (isHostOrgOperator && !isBuyer),
    // An operator's cancel is recorded under the operator and strikes nobody.
    isExpertSideCancel: isNamedOnPlan && isPlanExpert,
    forOrganisation:
      !isBuyer && !isPlanExpert && (isHostOrgOperator || orgActor !== null),
  };
}
