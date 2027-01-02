/**
 * Shared read for the expert Home dashboard: the API route
 * (`/api/dashboard/expert/[id]`) and the Home server page both call it,
 * so SSR hydration and the client `useQuery` resolve identical payloads. It
 * reads only what Home renders, every read bounded through `runBounded` for
 * the one-connection serverless pool.
 *
 * Auth + access checks stay in the route; this function carries no
 * request/session coupling and is callable from a Server Component.
 *
 * Money fields are `number` (read-path `$extends`); the `_sum` aggregates
 * bypass that extension and go through `sumPaise`. Dates stay raw `Date`.
 */

import prisma from "@/lib/prisma";
import { liveParticipant } from "@/lib/booking/participants";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import {
  PERSONAL_PLAN_HOST,
  READABLE_ORG_PLAN_HOST,
} from "@/lib/api/scope/parse";
import { runBounded } from "@/lib/db/bounded";
import { readByIds } from "@/lib/data/read-by-ids";
import { readPayoutSetupNeeded } from "@/lib/data/needs-you";
import { payoutSettingsHref } from "@/lib/payments/payouts/payout-requirements";
import { reportSentryError } from "@/lib/observability/report";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { realPaymentWhere } from "@/lib/payments/go-live";
import type { Prisma } from "@prisma/client";
import { mentorshipPlanEnd } from "@/lib/booking/entitlement";
import {
  PARKED_SESSIONS_COUNT,
  markParked,
  parkedSessionIds,
} from "@/lib/booking/awaiting-decision";
import { getExpertResponseRate } from "@/lib/booking/response-rate";
import { sumPaise } from "@/lib/payments/utils/money";
import { toPlain } from "@/lib/data/serialize";
import { calendarDayOf, dayStartInstant } from "@/lib/time/grid-zone";
import { resolveViewerZone } from "@/lib/time/viewer-zone";
import {
  readExpertNeedsYou,
  readSessionsDelivered,
} from "@/lib/data/expert-needs-you";
import {
  firstRunProfileSelect,
  FIRST_RUN_USER_SELECT,
  readFirstRunSteps,
} from "@/lib/data/expert-first-run";
import type { TExpertDashboardResponse } from "@/types/expert-events";

// =============================================================================
// Prisma Query Types - Derived from actual query shape for type safety
// =============================================================================

/** Home widgets only need identity + avatar; omit phone/role from the graph. */
const userSelectFields = {
  id: true,
  name: true,
  email: true,
  image: true,
} as const;

/** Home surfaces a handful of cards — history lives on /appointments. */
const HOME_APPOINTMENTS_TAKE = 20;

/** The "Organisation sessions" strip shows the next few, not the book. */
const HOME_ORG_SESSIONS_TAKE = 5;

/**
 * Home splits delivery on the plan's host org: personal is every session on a
 * plan no org hosts (sponsor-funded ones included, money as metadata only);
 * the "Organisation sessions" strip is the org-hosted rest, trials included.
 */

const expertAppointmentScope = (expertProfileId: string) =>
  ({
    OR: [
      ...expertDeliveryArms(expertProfileId, PERSONAL_PLAN_HOST),
      {
        trial: {
          expertProfileId,
          status: "SCHEDULED" as const,
          mentorshipPlan: PERSONAL_PLAN_HOST,
        },
      },
    ],
  }) satisfies Prisma.AppointmentWhereInput;

/** Org-hosted sessions this expert must still show up for; metadata only (ADR 20). */
const expertOrgAppointmentScope = (expertProfileId: string) =>
  ({
    OR: [
      ...expertDeliveryArms(expertProfileId, READABLE_ORG_PLAN_HOST),
      {
        trial: {
          expertProfileId,
          status: "SCHEDULED" as const,
          mentorshipPlan: READABLE_ORG_PLAN_HOST,
        },
      },
    ],
  }) satisfies Prisma.AppointmentWhereInput;

const HOST_ORG = { select: { id: true, name: true } } as const;
/** The org hosting the delivered plan, whichever kind it is. */
const HOST_ORG_SELECT = {
  consultation: {
    select: { consultationPlan: { select: { organization: HOST_ORG } } },
  },
  mentorship: {
    select: { mentorshipPlan: { select: { organization: HOST_ORG } } },
  },
  webinar: { select: { webinarPlan: { select: { organization: HOST_ORG } } } },
  trial: {
    select: { mentorshipPlan: { select: { organization: HOST_ORG } } },
  },
  class: { select: { classPlan: { select: { organization: HOST_ORG } } } },
} satisfies Prisma.AppointmentSelect;

type HostOrg = { id: string; name: string } | null;
function hostOrgOf(a: {
  consultation: { consultationPlan: { organization: HostOrg } } | null;
  mentorship: { mentorshipPlan: { organization: HostOrg } } | null;
  webinar: { webinarPlan: { organization: HostOrg } } | null;
  class: { classPlan: { organization: HostOrg } } | null;
  trial: { mentorshipPlan: { organization: HostOrg } } | null;
}): HostOrg {
  return (
    a.consultation?.consultationPlan.organization ??
    a.mentorship?.mentorshipPlan.organization ??
    a.webinar?.webinarPlan.organization ??
    a.class?.classPlan.organization ??
    a.trial?.mentorshipPlan.organization ??
    null
  );
}

/** Home lists the next few sessions booked as a client, not the history. */
const HOME_CLIENT_BOOKINGS_TAKE = 5;

const EXPERT_NAME = {
  select: {
    expertProfile: { select: { user: { select: { name: true } } } },
  },
} as const;
const CLIENT_EXPERT_SELECT = {
  consultation: { select: { consultationPlan: EXPERT_NAME } },
  mentorship: { select: { mentorshipPlan: EXPERT_NAME } },
  webinar: { select: { webinarPlan: EXPERT_NAME } },
  class: { select: { classPlan: EXPERT_NAME } },
} satisfies Prisma.AppointmentSelect;

type PlanExpert = {
  expertProfile: { user: { name: string | null } } | null;
};
function expertNameOf(a: {
  consultation: { consultationPlan: PlanExpert } | null;
  mentorship: { mentorshipPlan: PlanExpert } | null;
  webinar: { webinarPlan: PlanExpert } | null;
  class: { classPlan: PlanExpert } | null;
}): string | null {
  const plan =
    a.consultation?.consultationPlan ??
    a.mentorship?.mentorshipPlan ??
    a.webinar?.webinarPlan ??
    a.class?.classPlan;
  return plan?.expertProfile?.user.name ?? null;
}

/** A webinar or class still to deliver, as the other live-event readers count it. */
const LIVE_EVENT = { in: ["SCHEDULED" as const] };

const expertDeliveryArms = (
  expertProfileId: string,
  planHost: typeof PERSONAL_PLAN_HOST | typeof READABLE_ORG_PLAN_HOST,
): Prisma.AppointmentWhereInput[] => [
  {
    consultation: {
      consultationPlan: { expertProfileId, ...planHost },
      status: "APPROVED" as const,
    },
  },
  {
    mentorship: {
      mentorshipPlan: { expertProfileId, ...planHost },
      status: "APPROVED" as const,
    },
  },
  {
    webinar: {
      webinarPlan: { expertProfileId, ...planHost },
      status: LIVE_EVENT,
    },
  },
  {
    // Collaborated webinars (co-host, moderator, etc.)
    webinar: {
      webinarPlan: {
        ...planHost,
        collaborators: {
          some: {
            expertProfileId,
            status: "ACCEPTED" as const,
          },
        },
      },
      status: LIVE_EVENT,
    },
  },
  {
    class: {
      classPlan: { expertProfileId, ...planHost },
      status: LIVE_EVENT,
    },
  },
  {
    // Collaborated classes (co-instructor, TA, etc.)
    class: {
      classPlan: {
        ...planHost,
        collaborators: {
          some: {
            expertProfileId,
            status: "ACCEPTED" as const,
          },
        },
      },
      status: LIVE_EVENT,
    },
  },
];

/** A plan owner as Home renders them: avatar and name. */
const planOwnerSelect = {
  expertProfileId: true,
  expertProfile: {
    select: {
      id: true,
      user: { select: { id: true, name: true, image: true } },
    },
  },
} as const;

/** Accepted co-hosts, for the viewer's role badge and the host avatar. */
const acceptedCollaboratorsSelect = {
  where: { status: "ACCEPTED" as const },
  select: {
    id: true,
    role: true,
    expertProfileId: true,
    expertProfile: {
      select: {
        id: true,
        user: { select: { id: true, name: true, image: true } },
      },
    },
  },
};

/** Exactly what Home's appointment transform and card helpers read. */
const appointmentSelect = {
  id: true,
  appointmentType: true,
  organizationId: true,
  consultationId: true,
  mentorshipId: true,
  webinarId: true,
  classId: true,
  // A session parked for ops is not completed in the progress count.
  _count: { select: PARKED_SESSIONS_COUNT },
  occurrences: {
    where: { deletedAt: null },
    orderBy: { startsAt: "asc" as const },
    select: {
      id: true,
      ordinal: true,
      startsAt: true,
      endsAt: true,
      isTentative: true,
      completionStatus: true,
      meeting: {
        select: { id: true, endedAt: true, endedReason: true },
      },
    },
  },
  consultation: {
    select: {
      id: true,
      status: true,
      bookingSource: true,
      consultationPlan: {
        select: { id: true, title: true, ...planOwnerSelect },
      },
      requestedBy: { select: { id: true, user: { select: userSelectFields } } },
    },
  },
  mentorship: {
    select: {
      id: true,
      mentorshipPlan: {
        select: {
          id: true,
          title: true,
          // calculateSessionProgress reads the entitlement inputs.
          totalSessions: true,
          sessionsPerWeek: true,
          durationInMonths: true,
          ...planOwnerSelect,
        },
      },
      requestedBy: { select: { id: true, user: { select: userSelectFields } } },
      schedulingPeriodStartsAt: true,
      planEndsAt: true,
      // #1766 — Home's session progress reads the frozen entitlement.
      sessionsTotal: true,
      sessionsPerWeek: true,
      sessionsRefunded: true,
      schedulingTimezone: true,
      status: true,
      bookingSource: true,
    },
  },
  webinar: {
    select: {
      id: true,
      status: true,
      webinarPlan: {
        select: {
          id: true,
          title: true,
          ...planOwnerSelect,
          collaborators: acceptedCollaboratorsSelect,
        },
      },
    },
  },
  class: {
    select: {
      id: true,
      status: true,
      classPlan: {
        select: {
          id: true,
          title: true,
          ...planOwnerSelect,
          collaborators: acceptedCollaboratorsSelect,
        },
      },
    },
  },
  trial: {
    select: {
      id: true,
      status: true,
      mentorshipPlan: {
        select: {
          id: true,
          title: true,
          trialDurationMinutes: true,
          trialPricePaise: true,
        },
      },
      learnerProfile: {
        select: { id: true, user: { select: userSelectFields } },
      },
    },
  },
  // The open move, so Home's badge reads "Being moved" like the list.
  rescheduleRequests: {
    where: { status: { in: RESCHEDULE_OPEN_STATUSES } },
    orderBy: { createdAt: "desc" as const },
    take: 1,
    select: {
      id: true,
      status: true,
      reason: true,
      expiresAt: true,
      initiatorRole: true,
      initiatedById: true,
      originStatus: true,
      releasedOccurrenceIds: true,
      proposedTimes: {
        orderBy: { startsAt: "asc" as const },
        take: 1,
        select: { startsAt: true, endsAt: true },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

// Derived via the extended client — raw GetPayload would re-introduce
// bigint money fields.
type DashboardAppointment = Prisma.Result<
  typeof prisma.appointment,
  { select: typeof appointmentSelect },
  "findFirstOrThrow"
>;

// =============================================================================
// Shared Read
// =============================================================================

/** The first instant of today and of the 1st of this month, on the expert's own clock. */
export function homeBoundaries(
  now: Date,
  zone: string,
): { startOfToday: Date; startOfMonth: Date } {
  const today = calendarDayOf(now, zone);
  return {
    startOfToday: dayStartInstant(today, zone),
    startOfMonth: dayStartInstant(
      new Date(today.getFullYear(), today.getMonth(), 1, 12),
      zone,
    ),
  };
}

/**
 * Read + transform the expert Home dashboard payload. Returns the
 * inner shape (NOT wrapped in `{ success, data }`). Auth/access checks
 * are the caller's responsibility.
 */
export async function getExpertDashboard(
  expertProfileId: string,
  now: Date = new Date(),
): Promise<TExpertDashboardResponse> {
  // "Today" and "this month" are the expert's own days, whichever server
  // renders them; an unknown saved zone falls back to UTC.
  const profile = await prisma.expertProfile.findUnique({
    relationLoadStrategy: "join",
    where: { id: expertProfileId },
    select: {
      publishedRating: true,
      ratedReviewerCount: true,
      userId: true,
      ...firstRunProfileSelect(now),
      user: {
        select: {
          timezone: true,
          learnerProfile: { select: { id: true } },
          ...FIRST_RUN_USER_SELECT,
        },
      },
    },
  });
  const firstRunSteps = profile
    ? readFirstRunSteps(profile, expertProfileId)
    : null;
  const zone = resolveViewerZone({ userTimezone: profile?.user.timezone });
  const { startOfToday, startOfMonth } = homeBoundaries(now, zone);

  // Which appointments Home shows: Appointment has no start column, so rank
  // on the slot table (indexed on startsAt, endsAt) and keep the soonest ids.
  // Anchored on endsAt >= start of today so a session running now survives.
  const [soonestSlots, orgSessionRows, earningsByStatus, clientRows] =
    await runBounded([
      () =>
        prisma.appointmentOccurrence.findMany({
          where: {
            deletedAt: null,
            // A released (RESCHEDULED) slot keeps its old time and a tentative
            // hold belongs to the Requests tab; neither is on the Home calendar.
            completionStatus: "SCHEDULED",
            isTentative: false,
            endsAt: { gte: startOfToday },
            appointment: expertAppointmentScope(expertProfileId),
          },
          select: { appointmentId: true },
          orderBy: { startsAt: "asc" },
          take: HOME_APPOINTMENTS_TAKE * 5,
        }),
      // The next org-funded sessions this expert delivers: the same
      // occurrence predicate with the org pin inverted; metadata only.
      () =>
        prisma.appointmentOccurrence.findMany({
          where: {
            deletedAt: null,
            completionStatus: "SCHEDULED",
            isTentative: false,
            endsAt: { gte: startOfToday },
            appointment: expertOrgAppointmentScope(expertProfileId),
          },
          select: {
            id: true,
            appointmentId: true,
            startsAt: true,
            endsAt: true,
            isTentative: true,
            completionStatus: true,
            meeting: { select: { id: true, endedAt: true, endedReason: true } },
            appointment: { select: HOST_ORG_SELECT },
          },
          orderBy: { startsAt: "asc" },
          take: HOME_ORG_SESSIONS_TAKE,
          relationLoadStrategy: "join",
        }),
      // Deliberately GLOBAL (no org filter): payouts settle one instrument
      // across every context. Available = READY + BATCHED, net of refunds.
      () =>
        prisma.expertEarnings.groupBy({
          by: ["status"],
          where: {
            expertProfileId,
            status: { in: ["READY", "BATCHED"] },
            payment: realPaymentWhere(),
          },
          _sum: { expertSharePaise: true, refundedSharePaise: true },
        }),
      // Sessions this expert booked as a client with another expert: the
      // same seat arm the public grid paints busy, shown read-only on Home.
      () =>
        profile
          ? prisma.appointmentOccurrence.findMany({
              where: {
                deletedAt: null,
                completionStatus: "SCHEDULED",
                isTentative: false,
                endsAt: { gte: startOfToday },
                appointment: {
                  deletedAt: null,
                  participants: {
                    some: {
                      ...liveParticipant(profile.userId),
                      role: "LEARNER",
                    },
                  },
                },
              },
              select: {
                id: true,
                appointmentId: true,
                startsAt: true,
                endsAt: true,
                appointment: { select: CLIENT_EXPERT_SELECT },
              },
              orderBy: { startsAt: "asc" },
              take: HOME_CLIENT_BOOKINGS_TAKE,
              relationLoadStrategy: "join",
            })
          : Promise.resolve([]),
    ] as const);
  const homeAppointmentIds = [
    ...new Set(soonestSlots.map((s) => s.appointmentId)),
  ].slice(0, HOME_APPOINTMENTS_TAKE);
  const learnerId = profile?.user.learnerProfile?.id ?? null;
  const clientBookings = clientRows.map((row) => ({
    occurrenceId: row.id,
    appointmentId: row.appointmentId,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    expertName: expertNameOf(row.appointment) ?? "another expert",
    href: learnerId
      ? `/dashboard/learner/${learnerId}/appointments/${row.appointmentId}`
      : null,
  }));
  const orgSessions = orgSessionRows.map((row) => ({
    occurrenceId: row.id,
    appointmentId: row.appointmentId,
    organizationId: hostOrgOf(row.appointment)?.id ?? "",
    organizationName: hostOrgOf(row.appointment)?.name ?? "Organisation",
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    isTentative: row.isTentative,
    completionStatus: row.completionStatus,
    meeting: row.meeting,
  }));

  // The appointments Home renders, in one joined statement; an empty id list
  // costs no round trip.
  const appointmentsRaw = await readByIds(homeAppointmentIds, () =>
    prisma.appointment.findMany({
      where: { id: { in: homeAppointmentIds } },
      select: appointmentSelect,
      relationLoadStrategy: "join",
    }),
  );

  const parkedIds = await parkedSessionIds(
    prisma,
    appointmentsRaw
      .filter((row) => row._count.occurrences > 0)
      .map((r) => r.id),
  );

  // Sort appointments by slot start time (matching original API behavior)
  const sortedAppointments = appointmentsRaw.toSorted((a, b) => {
    const aTime = a.occurrences?.[0]?.startsAt;
    const bTime = b.occurrences?.[0]?.startsAt;

    if (!aTime && !bTime) return 0;
    if (!aTime) return 1;
    if (!bTime) return -1;

    return new Date(aTime).getTime() - new Date(bTime).getTime();
  });

  // Transform appointments (same logic as fetchHelpers.ts)
  const transformedAppointments = sortedAppointments.map(
    (appointment: DashboardAppointment) => ({
      id: appointment.id,
      appointmentType: appointment.appointmentType,
      // Org-funding marker — drives the "Sponsored · <Org>" badge on
      // the expert Home + Appointments surfaces. Previously dropped
      // by this manual field-mapping transform.
      organizationId: appointment.organizationId,
      consultationId: appointment.consultationId,
      mentorshipId: appointment.mentorshipId,
      webinarId: appointment.webinarId,
      classId: appointment.classId,
      occurrences: appointment.occurrences.map((slot) =>
        markParked(
          {
            id: slot.id,
            ordinal: slot.ordinal,
            startsAt: slot.startsAt,
            endsAt: slot.endsAt,
            isTentative: slot.isTentative,
            completionStatus: slot.completionStatus,
            meeting: slot.meeting ?? null,
          },
          parkedIds,
        ),
      ),
      consultation: appointment.consultation
        ? {
            id: appointment.consultation.id,
            consultationPlan: {
              ...appointment.consultation.consultationPlan,
              expertProfile:
                appointment.consultation.consultationPlan.expertProfile,
            },
            status: appointment.consultation.status,
            bookingSource: appointment.consultation.bookingSource,
            requestedBy: {
              id: appointment.consultation.requestedBy?.id ?? "",
              user: {
                name: appointment.consultation.requestedBy?.user?.name ?? null,
                image:
                  appointment.consultation.requestedBy?.user?.image ?? null,
              },
            },
          }
        : undefined,
      mentorship: appointment.mentorship
        ? {
            id: appointment.mentorship.id,
            mentorshipPlan: {
              ...appointment.mentorship.mentorshipPlan,
              expertProfile:
                appointment.mentorship.mentorshipPlan.expertProfile,
            },
            status: appointment.mentorship.status,
            bookingSource: appointment.mentorship.bookingSource,
            requestedBy: {
              id: appointment.mentorship.requestedBy?.id ?? "",
              user: {
                name: appointment.mentorship.requestedBy?.user?.name ?? null,
                image: appointment.mentorship.requestedBy?.user?.image ?? null,
              },
            },
            startDate: new Date(
              appointment.mentorship.schedulingPeriodStartsAt,
            ).toISOString(),
            endDate: mentorshipPlanEnd(appointment.mentorship).toISOString(),
            planEndsAt: appointment.mentorship.planEndsAt,
            // #1766 — the entitlement inputs calculateSessionProgress reads.
            sessionsTotal: appointment.mentorship.sessionsTotal,
            sessionsPerWeek: appointment.mentorship.sessionsPerWeek,
            sessionsRefunded: appointment.mentorship.sessionsRefunded,
            schedulingPeriodStartsAt:
              appointment.mentorship.schedulingPeriodStartsAt,
            schedulingTimezone: appointment.mentorship.schedulingTimezone,
          }
        : undefined,
      webinar: appointment.webinar
        ? {
            id: appointment.webinar.id,
            webinarPlan: {
              ...appointment.webinar.webinarPlan,
              expertProfile: appointment.webinar.webinarPlan.expertProfile,
              collaborators:
                appointment.webinar.webinarPlan.collaborators ?? [],
            },
            status: appointment.webinar.status,
          }
        : undefined,
      class: appointment.class
        ? {
            id: appointment.class.id,
            classPlan: {
              ...appointment.class.classPlan,
              expertProfile: appointment.class.classPlan.expertProfile,
              collaborators: appointment.class.classPlan.collaborators ?? [],
            },
            status: appointment.class.status,
          }
        : undefined,
      trial: appointment.trial
        ? {
            id: appointment.trial.id,
            status: appointment.trial.status,
            mentorshipPlan: appointment.trial.mentorshipPlan,
            learnerProfile: {
              id: appointment.trial.learnerProfile?.id ?? "",
              user: {
                name: appointment.trial.learnerProfile?.user?.name ?? null,
                image: appointment.trial.learnerProfile?.user?.image ?? null,
              },
            },
          }
        : undefined,
      rescheduleRequests: appointment.rescheduleRequests,
    }),
  );

  // Supplementary cards: a failed read degrades its card, never Home. Each
  // runs its own reads in sequence, so these stay within the pool bound.
  const [responseRate, sessionsDelivered, payoutNeeded] = await runBounded([
    () => getExpertResponseRate(expertProfileId, now),
    () =>
      readSessionsDelivered(expertProfileId, startOfMonth).catch(
        () => undefined,
      ),
    () =>
      readPayoutSetupNeeded(expertProfileId).catch((error) => {
        reportSentryError(error, { subsystem: "payments", expected: true });
        return false;
      }),
  ] as const);
  // NeedsYou bounds its own count, so it runs alone.
  const needsYou = await readExpertNeedsYou(expertProfileId, now).catch(
    (error) => {
      reportSentryError(error, { subsystem: "dashboard", expected: true });
      return undefined;
    },
  );

  const availableEarnings = earningsByStatus.reduce(
    (sum, group) =>
      sum +
      sumPaise(group._sum.expertSharePaise) -
      sumPaise(group._sum.refundedSharePaise),
    0,
  );

  // toPlain — the plan rows carry the money extension's inspect symbol, so the
  // payload is plainified before it crosses the RSC→Client HydrationBoundary.
  return toPlain({
    appointments: transformedAppointments,
    orgSessions,
    clientBookings,
    responseRate,
    payoutSetup: {
      needed: payoutNeeded,
      href: payoutSettingsHref(expertProfileId),
      // Server-only flag, so it rides the payload to word the row.
      livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    },
    needsYou,
    sessionsDelivered,
    ...(firstRunSteps ? { firstRun: { steps: firstRunSteps } } : {}),
    performanceSnapshot: {
      publishedRating: profile?.publishedRating ?? null,
      ratedReviewerCount: profile?.ratedReviewerCount ?? 0,
    },
    financialSummary: { availableEarnings },
  });
}
