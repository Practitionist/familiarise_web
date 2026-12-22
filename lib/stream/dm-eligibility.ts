import prisma from "@/lib/prisma";
import { paidParticipant } from "@/lib/booking/participants";
import { bookingOrgId, getDmChannelId } from "@/lib/stream-utils";
import {
  DM_ELIGIBLE_STATUSES,
  dmEligibleStatusFilter,
  excludeNonDmDirectBooking,
  OPENABLE_EVENT_STATUSES,
} from "@/lib/stream/dm-eligibility-statuses";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";

interface ProfilePair {
  expertProfileId: string | null;
  learnerProfileId: string | null;
}

interface Direction {
  expertProfileId: string;
  requestedById: string;
}

interface EventDirection {
  expertProfileId: string;
  participantUserId: string;
}

export class DmNotPermittedError extends Error {
  readonly userIdA: string;
  readonly userIdB: string;

  constructor(userIdA: string, userIdB: string) {
    super(
      `Direct message not permitted: users ${userIdA} and ${userIdB} share no eligible booking`,
    );
    this.name = "DmNotPermittedError";
    this.userIdA = userIdA;
    this.userIdB = userIdB;
  }
}

function eventHostOrPresenterPlanFilter(consultantProfileId: string) {
  return {
    OR: [
      { expertProfileId: consultantProfileId },
      {
        collaborators: {
          some: {
            expertProfileId: consultantProfileId,
            status: "ACCEPTED" as const,
            tier: "PRESENTER" as const,
            expertProfile: { deletedAt: null },
          },
        },
      },
    ],
  };
}

export async function canDirectMessage(
  userIdA: string,
  userIdB: string,
): Promise<boolean> {
  if (!userIdA || !userIdB || userIdA === userIdB) return false;

  const [a, b] = await Promise.all([
    prisma.user
      .findUnique({
        where: { id: userIdA },
        select: PERSONA_PROFILE_SELECT,
        relationLoadStrategy: "join",
      })
      .then((row) => row && { ...row, ...personaProfileIds(row) }),
    prisma.user
      .findUnique({
        where: { id: userIdB },
        select: PERSONA_PROFILE_SELECT,
        relationLoadStrategy: "join",
      })
      .then((row) => row && { ...row, ...personaProfileIds(row) }),
  ]);

  if (!a || !b) return false;

  const [hasConsultation, hasSubscription, hasWebinar, hasClass] =
    await Promise.all([
      hasConsultationLink(a, b),
      hasSubscriptionLink(a, b),
      hasWebinarLink(a, b, userIdA, userIdB),
      hasClassLink(a, b, userIdA, userIdB),
    ]);

  return hasConsultation || hasSubscription || hasWebinar || hasClass;
}

export async function assertCanDirectMessage(
  userIdA: string,
  userIdB: string,
): Promise<void> {
  if (!(await canDirectMessage(userIdA, userIdB))) {
    throw new DmNotPermittedError(userIdA, userIdB);
  }
}

export interface PairBookingContexts {
  personalAllowed: boolean;
  organizations: string[];
}

function fetchDirectBookings(directions: Direction[]) {
  if (directions.length === 0) {
    return Promise.all([Promise.resolve([]), Promise.resolve([])]);
  }
  return Promise.all([
    prisma.consultation.findMany({
      where: {
        status: dmEligibleStatusFilter(),
        ...excludeNonDmDirectBooking(),
        OR: directions.map((d) => ({
          consultationPlan: { expertProfileId: d.expertProfileId },
          requestedById: d.requestedById,
        })),
      },
      select: {
        consultationPlan: { select: { organizationId: true } },
        appointment: { select: { organizationId: true } },
      },
    }),
    prisma.mentorship.findMany({
      where: {
        status: dmEligibleStatusFilter(),
        ...excludeNonDmDirectBooking(),
        OR: directions.map((d) => ({
          mentorshipPlan: { expertProfileId: d.expertProfileId },
          requestedById: d.requestedById,
        })),
      },
      select: {
        mentorshipPlan: { select: { organizationId: true } },
        appointment: { select: { organizationId: true } },
      },
    }),
  ]);
}

function fetchGroupBookings(eventDirections: EventDirection[]) {
  if (eventDirections.length === 0) {
    return Promise.all([Promise.resolve([]), Promise.resolve([])]);
  }
  // A webinar or class links a pair only through a paid seat, the event chat's own rule.
  const appointmentWhere = (participantUserId: string) => ({
    deletedAt: null,
    participants: {
      some: {
        ...paidParticipant(participantUserId),
        role: "LEARNER" as const,
      },
    },
  });
  // Each paid seat of the pair, with the organisation that paid for it.
  const appointmentSelect = {
    select: {
      organizationId: true,
      participants: {
        where: {
          role: "LEARNER" as const,
          userId: {
            in: [...new Set(eventDirections.map((d) => d.participantUserId))],
          },
          ...paidParticipant(),
        },
        select: { organizationId: true },
      },
    },
  };
  return Promise.all([
    prisma.webinar.findMany({
      where: {
        status: { in: [...OPENABLE_EVENT_STATUSES] },
        OR: eventDirections.map((d) => ({
          webinarPlan: eventHostOrPresenterPlanFilter(d.expertProfileId),
          appointment: appointmentWhere(d.participantUserId),
        })),
      },
      select: {
        webinarPlan: { select: { organizationId: true } },
        appointment: appointmentSelect,
      },
    }),
    prisma.class.findMany({
      where: {
        status: { in: [...OPENABLE_EVENT_STATUSES] },
        OR: eventDirections.map((d) => ({
          classPlan: eventHostOrPresenterPlanFilter(d.expertProfileId),
          appointment: appointmentWhere(d.participantUserId),
        })),
      },
      select: {
        classPlan: { select: { organizationId: true } },
        appointment: appointmentSelect,
      },
    }),
  ]);
}

export async function pairBookingContexts(
  userIdA: string,
  userIdB: string,
): Promise<PairBookingContexts> {
  const empty: PairBookingContexts = {
    personalAllowed: false,
    organizations: [],
  };
  if (!userIdA || !userIdB || userIdA === userIdB) return empty;

  const [a, b] = await Promise.all([
    prisma.user
      .findUnique({
        where: { id: userIdA },
        select: PERSONA_PROFILE_SELECT,
        relationLoadStrategy: "join",
      })
      .then((row) => row && { ...row, ...personaProfileIds(row) }),
    prisma.user
      .findUnique({
        where: { id: userIdB },
        select: PERSONA_PROFILE_SELECT,
        relationLoadStrategy: "join",
      })
      .then((row) => row && { ...row, ...personaProfileIds(row) }),
  ]);
  if (!a || !b) return empty;

  const directions = buildDirections(a, b);
  const eventDirections = buildEventDirections(a, b, userIdA, userIdB);
  if (directions.length === 0 && eventDirections.length === 0) return empty;

  const [[consultations, subscriptions], [webinars, classes]] =
    await Promise.all([
      fetchDirectBookings(directions),
      fetchGroupBookings(eventDirections),
    ]);

  let personalAllowed = false;
  const organizations = new Set<string>();
  const recordOrg = (orgId: string | null) => {
    if (orgId) organizations.add(orgId);
    else personalAllowed = true;
  };

  for (const row of [...(consultations ?? []), ...(subscriptions ?? [])]) {
    recordOrg(bookingOrgId(row));
  }
  for (const w of webinars ?? []) {
    for (const seat of w.appointment?.participants ?? []) {
      recordOrg(
        bookingOrgId({
          webinarPlan: w.webinarPlan,
          seat,
          appointment: w.appointment,
        }),
      );
    }
  }
  for (const c of classes ?? []) {
    for (const seat of c.appointment?.participants ?? []) {
      recordOrg(
        bookingOrgId({
          classPlan: c.classPlan,
          seat,
          appointment: c.appointment,
        }),
      );
    }
  }

  return { personalAllowed, organizations: Array.from(organizations) };
}

/**
 * Whether the pair still shares a booking in the DM's own scope: a personal
 * `dm-`/`dmh-` thread needs a personal booking, an org `dmo-` thread a booking in that org.
 */
export async function isDmContextEligible(
  userIdA: string,
  userIdB: string,
  organizationId: string | null,
): Promise<boolean> {
  const contexts = await pairBookingContexts(userIdA, userIdB);
  return organizationId
    ? contexts.organizations.includes(organizationId)
    : contexts.personalAllowed;
}

/** The same check for a DM known only by its id: some scope the pair still shares must mint it. */
export async function isDmChannelIdEligible(
  userIdA: string,
  userIdB: string,
  channelId: string,
): Promise<boolean> {
  if (!userIdA || !userIdB || userIdA === userIdB) return false;
  const contexts = await pairBookingContexts(userIdA, userIdB);
  if (
    contexts.personalAllowed &&
    getDmChannelId(userIdA, userIdB) === channelId
  ) {
    return true;
  }
  return contexts.organizations.some(
    (orgId) => getDmChannelId(userIdA, userIdB, orgId) === channelId,
  );
}

export type ContextAppointmentCollaboratorRow = {
  status?: string;
  tier?: string;
  expertProfile?: { userId?: string | null } | null;
};

export type ContextAppointmentRow = {
  id: string;
  appointmentType: string;
  occurrences?: { startsAt: Date; endsAt: Date }[];
  participants?: { userId: string; role?: string }[];
  consultation?: {
    status: string;
    requestedBy?: { userId: string } | null;
    consultationPlan?: {
      title: string;
      expertProfile?: { userId: string } | null;
    } | null;
  } | null;
  mentorship?: {
    status: string;
    requestedBy?: { userId: string } | null;
    mentorshipPlan?: {
      title: string;
      expertProfile?: { userId: string } | null;
    } | null;
  } | null;
  webinar?: {
    status: string;
    webinarPlan?: {
      title: string;
      expertProfile?: { userId: string } | null;
      collaborators?: ContextAppointmentCollaboratorRow[] | null;
    } | null;
  } | null;
  class?: {
    status: string;
    classPlan?: {
      title: string;
      expertProfile?: { userId: string } | null;
      collaborators?: ContextAppointmentCollaboratorRow[] | null;
    } | null;
  } | null;
};

const ELIGIBLE_STATUS_SET = new Set<string>(DM_ELIGIBLE_STATUSES);
const EVENT_ELIGIBLE_STATUS_SET = new Set<string>(OPENABLE_EVENT_STATUSES);

function isMatchingUserPair(
  userId: string,
  counterpartyUserId: string,
  a?: string | null,
  b?: string | null,
): boolean {
  if (!a || !b) return false;
  return (
    (a === userId && b === counterpartyUserId) ||
    (a === counterpartyUserId && b === userId)
  );
}

function resolveEventPresenterIds(
  hostId: string | undefined,
  collaborators?: ContextAppointmentCollaboratorRow[] | null,
): Set<string> {
  const ids = new Set<string>();
  if (hostId) ids.add(hostId);
  for (const collab of collaborators ?? []) {
    const uid = collab.expertProfile?.userId;
    if (!uid) continue;
    if (collab.status && collab.status !== "ACCEPTED") continue;
    if (collab.tier && collab.tier !== "PRESENTER") continue;
    ids.add(uid);
  }
  return ids;
}

function isMatchingPresenterAndLearner(
  userId: string,
  counterpartyUserId: string,
  presenterIds: Set<string>,
  learnerIds: Set<string>,
): boolean {
  return (
    (presenterIds.has(userId) && learnerIds.has(counterpartyUserId)) ||
    (presenterIds.has(counterpartyUserId) && learnerIds.has(userId))
  );
}

function resolveDirectBookingTitle(
  status: string,
  planTitle: string | undefined,
  fallbackTitle: string,
  consultantUserId: string | undefined,
  consulteeUserId: string | undefined,
  userId: string,
  counterpartyUserId: string,
): string | null {
  if (!ELIGIBLE_STATUS_SET.has(status)) return null;
  if (
    !isMatchingUserPair(
      userId,
      counterpartyUserId,
      consultantUserId,
      consulteeUserId,
    )
  ) {
    return null;
  }
  return planTitle ?? fallbackTitle;
}

function resolveGroupBookingTitle(opts: {
  status: string;
  planTitle: string | undefined;
  fallbackTitle: string;
  hostUserId: string | undefined;
  collaborators: ContextAppointmentCollaboratorRow[] | null | undefined;
  learnerIds: Set<string>;
  userId: string;
  counterpartyUserId: string;
}): string | null {
  if (!EVENT_ELIGIBLE_STATUS_SET.has(opts.status)) return null;
  const presenterIds = resolveEventPresenterIds(
    opts.hostUserId,
    opts.collaborators,
  );
  if (
    !isMatchingPresenterAndLearner(
      opts.userId,
      opts.counterpartyUserId,
      presenterIds,
      opts.learnerIds,
    )
  ) {
    return null;
  }
  return opts.planTitle ?? opts.fallbackTitle;
}

export function resolveVerifiedBookingContextTitle(
  appt: ContextAppointmentRow,
  userId: string,
  counterpartyUserId: string,
): string | null {
  if (appt.consultation) {
    return resolveDirectBookingTitle(
      appt.consultation.status,
      appt.consultation.consultationPlan?.title,
      "Consultation",
      appt.consultation.consultationPlan?.expertProfile?.userId,
      appt.consultation.requestedBy?.userId,
      userId,
      counterpartyUserId,
    );
  }
  if (appt.mentorship) {
    return resolveDirectBookingTitle(
      appt.mentorship.status,
      appt.mentorship.mentorshipPlan?.title,
      "Subscription",
      appt.mentorship.mentorshipPlan?.expertProfile?.userId,
      appt.mentorship.requestedBy?.userId,
      userId,
      counterpartyUserId,
    );
  }

  const learnerIds = new Set(
    (appt.participants ?? [])
      .filter((p) => !p.role || p.role === "LEARNER")
      .map((p) => p.userId),
  );

  if (appt.webinar) {
    return resolveGroupBookingTitle({
      status: appt.webinar.status,
      planTitle: appt.webinar.webinarPlan?.title,
      fallbackTitle: "Webinar",
      hostUserId: appt.webinar.webinarPlan?.expertProfile?.userId,
      collaborators: appt.webinar.webinarPlan?.collaborators,
      learnerIds,
      userId,
      counterpartyUserId,
    });
  }

  if (appt.class) {
    return resolveGroupBookingTitle({
      status: appt.class.status,
      planTitle: appt.class.classPlan?.title,
      fallbackTitle: "Class",
      hostUserId: appt.class.classPlan?.expertProfile?.userId,
      collaborators: appt.class.classPlan?.collaborators,
      learnerIds,
      userId,
      counterpartyUserId,
    });
  }

  return null;
}

function buildDirections(a: ProfilePair, b: ProfilePair): Direction[] {
  const directions: Direction[] = [];
  if (a.expertProfileId && b.learnerProfileId) {
    directions.push({
      expertProfileId: a.expertProfileId,
      requestedById: b.learnerProfileId,
    });
  }
  if (b.expertProfileId && a.learnerProfileId) {
    directions.push({
      expertProfileId: b.expertProfileId,
      requestedById: a.learnerProfileId,
    });
  }
  return directions;
}

function buildEventDirections(
  a: ProfilePair,
  b: ProfilePair,
  userIdA: string,
  userIdB: string,
): EventDirection[] {
  const directions: EventDirection[] = [];
  if (a.expertProfileId) {
    directions.push({
      expertProfileId: a.expertProfileId,
      participantUserId: userIdB,
    });
  }
  if (b.expertProfileId) {
    directions.push({
      expertProfileId: b.expertProfileId,
      participantUserId: userIdA,
    });
  }
  return directions;
}

async function hasConsultationLink(
  a: ProfilePair,
  b: ProfilePair,
): Promise<boolean> {
  const directions = buildDirections(a, b);
  if (directions.length === 0) return false;

  const found = await prisma.consultation.findFirst({
    where: {
      status: dmEligibleStatusFilter(),
      ...excludeNonDmDirectBooking(),
      OR: directions.map((d) => ({
        consultationPlan: { expertProfileId: d.expertProfileId },
        requestedById: d.requestedById,
      })),
    },
    select: { id: true },
  });

  return found !== null;
}

async function hasSubscriptionLink(
  a: ProfilePair,
  b: ProfilePair,
): Promise<boolean> {
  const directions = buildDirections(a, b);
  if (directions.length === 0) return false;

  const found = await prisma.mentorship.findFirst({
    where: {
      status: dmEligibleStatusFilter(),
      ...excludeNonDmDirectBooking(),
      OR: directions.map((d) => ({
        mentorshipPlan: { expertProfileId: d.expertProfileId },
        requestedById: d.requestedById,
      })),
    },
    select: { id: true },
  });

  return found !== null;
}

async function hasWebinarLink(
  a: ProfilePair,
  b: ProfilePair,
  userIdA: string,
  userIdB: string,
): Promise<boolean> {
  const directions = buildEventDirections(a, b, userIdA, userIdB);
  if (directions.length === 0) return false;

  const found = await prisma.webinar.findFirst({
    where: {
      status: { in: [...OPENABLE_EVENT_STATUSES] },
      OR: directions.map((d) => ({
        webinarPlan: eventHostOrPresenterPlanFilter(d.expertProfileId),
        appointment: {
          deletedAt: null,
          participants: {
            some: {
              ...paidParticipant(d.participantUserId),
              role: "LEARNER",
            },
          },
        },
      })),
    },
    select: { id: true },
  });

  return found !== null;
}

async function hasClassLink(
  a: ProfilePair,
  b: ProfilePair,
  userIdA: string,
  userIdB: string,
): Promise<boolean> {
  const directions = buildEventDirections(a, b, userIdA, userIdB);
  if (directions.length === 0) return false;

  const found = await prisma.class.findFirst({
    where: {
      status: { in: [...OPENABLE_EVENT_STATUSES] },
      OR: directions.map((d) => ({
        classPlan: eventHostOrPresenterPlanFilter(d.expertProfileId),
        appointment: {
          deletedAt: null,
          participants: {
            some: {
              ...paidParticipant(d.participantUserId),
              role: "LEARNER",
            },
          },
        },
      })),
    },
    select: { id: true },
  });

  return found !== null;
}
