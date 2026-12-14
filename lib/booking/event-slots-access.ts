import { isActiveOrgExpert } from "@/lib/enterprise/membership-guards";
import prisma from "@/lib/prisma";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";

/**
 * Who may read `/api/scheduling/appointments` when the query does not name
 * the session's own profile id (FAMILIARISE_WEB-2V, #1703 B10).
 *
 * The route compared the `?expertProfileId=` filter against the SESSION's
 * profile ids, and those lag the database: a consultant who onboarded after
 * signing in carried no `consultantProfileId` on the cookie-cached session,
 * so their own allocate page answered 403 on the event-slots read. The
 * consultee's reschedule picker names the CONSULTANT's id (the grid it is
 * drawing) and never matched at all. Two grants close both: the caller's
 * fresh profile ids, and — only when an event id bounds the read to one
 * booking — the delivering consultant or requesting consultee of that event.
 */

export interface EventSlotsFilter {
  expertProfileId: string | null;
  learnerProfileId: string | null;
}

export interface EventSlotsEventIds {
  consultationId: string | null;
  mentorshipId: string | null;
  webinarId: string | null;
  classId: string | null;
}

interface EventParties {
  expertProfileId: string | null;
  requestedById: string | null;
  /** The organisation that owns a webinar or class plan; null for any other event. */
  groupPlanOrganizationId: string | null;
}

async function eventParties(
  ids: EventSlotsEventIds,
): Promise<EventParties | null> {
  if (ids.consultationId) {
    const row = await prisma.consultation.findUnique({
      where: { id: ids.consultationId },
      select: {
        requestedById: true,
        consultationPlan: { select: { expertProfileId: true } },
      },
    });
    return row
      ? {
          expertProfileId: row.consultationPlan?.expertProfileId ?? null,
          requestedById: row.requestedById,
          groupPlanOrganizationId: null,
        }
      : null;
  }
  if (ids.mentorshipId) {
    const row = await prisma.mentorship.findUnique({
      where: { id: ids.mentorshipId },
      select: {
        requestedById: true,
        mentorshipPlan: { select: { expertProfileId: true } },
      },
    });
    return row
      ? {
          expertProfileId: row.mentorshipPlan?.expertProfileId ?? null,
          requestedById: row.requestedById,
          groupPlanOrganizationId: null,
        }
      : null;
  }
  if (ids.webinarId) {
    const row = await prisma.webinar.findUnique({
      where: { id: ids.webinarId },
      select: {
        webinarPlan: {
          select: { expertProfileId: true, organizationId: true },
        },
      },
    });
    return row
      ? {
          expertProfileId: row.webinarPlan?.expertProfileId ?? null,
          requestedById: null,
          groupPlanOrganizationId: row.webinarPlan?.organizationId ?? null,
        }
      : null;
  }
  if (ids.classId) {
    const row = await prisma.class.findUnique({
      where: { id: ids.classId },
      select: {
        classPlan: {
          select: { expertProfileId: true, organizationId: true },
        },
      },
    });
    return row
      ? {
          expertProfileId: row.classPlan?.expertProfileId ?? null,
          requestedById: null,
          groupPlanOrganizationId: row.classPlan?.organizationId ?? null,
        }
      : null;
  }
  return null;
}

export async function canReadEventSlots(params: {
  userId: string;
  filter: EventSlotsFilter;
  eventIds: EventSlotsEventIds;
}): Promise<boolean> {
  const user = await prisma.user
    .findUnique({
      where: { id: params.userId },
      select: PERSONA_PROFILE_SELECT,
      relationLoadStrategy: "join",
    })
    .then((row) => row && { ...row, ...personaProfileIds(row) });
  if (!user) return false;

  const { expertProfileId: consultantProfileId, learnerProfileId } =
    params.filter;
  // Grant 1: the filter names the caller's own (fresh) profile.
  if (consultantProfileId && consultantProfileId === user.expertProfileId)
    return true;
  if (learnerProfileId && learnerProfileId === user.learnerProfileId)
    return true;

  // Grant 2: a single named event, and the caller is one of its two parties.
  // The event id AND-narrows the read, so nothing beyond that booking leaks.
  const parties = await eventParties(params.eventIds);
  if (!parties) return false;
  const isRequestingConsultee =
    !!user.learnerProfileId && parties.requestedById === user.learnerProfileId;
  if (isRequestingConsultee) return true;
  if (!user.expertProfileId || parties.expertProfileId !== user.expertProfileId)
    return false;
  // On an organisation's webinar or class plan the named expert delivers only
  // while an active expert of that organisation.
  return (
    !parties.groupPlanOrganizationId ||
    isActiveOrgExpert(
      prisma,
      parties.groupPlanOrganizationId,
      user.expertProfileId,
    )
  );
}
