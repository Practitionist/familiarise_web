/**
 * Shared read for the learner events surface. #890
 *
 * Single source of truth for the 5-booking-type union the learner
 * dashboard Home + Appointments views render. Both the API route
 * (`/api/dashboard/learner/[learnerId]/events`) and the learner
 * home server page call this directly so SSR hydration and the client
 * `useQuery` resolve byte-identical payloads — the route wraps it in
 * `{ data, success }`, the prefetch returns it raw (matching
 * `fetchWithErrorHandling`'s `json.data` unwrap).
 *
 * Auth + `?orgScope=` resolution stay in the route; this function takes
 * an already-resolved `Scope` so it carries no request/session coupling
 * and is callable from a Server Component.
 */

import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import type { Prisma } from "@prisma/client";
import type { Scope } from "@/lib/api/scope/parse";
import {
  eventCancelEdgeInclude,
  expiredEdgeInclude,
} from "@/lib/appointments/list-status-facts";
import { scopeToWhereOrgId } from "@/lib/api/scope/parse";
import { toPlain } from "@/lib/data/serialize";
import {
  withPlanCurrency,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";
import {
  markParked,
  PARKED_SESSIONS_COUNT,
  parkedSessionIds,
  withParkedSessions,
} from "@/lib/booking/awaiting-decision";
import { isReleasedSeat } from "@/lib/appointments/status";
import { readSeatReleases, type SeatRelease } from "@/lib/booking/seat-history";
import { withLapsedRequestRestored } from "@/lib/appointments/lapsed-move";
import { historyActorSide } from "@/lib/data/appointment-detail";
import { expertPublicScalars } from "@/lib/data/expert-public";
import { planCollaboratorScalars } from "@/lib/api/plans/expert-projection";
import type { TLearnerEventsResponse } from "@/types/learner-events";

/**
 * the live proposal, so the learner SEES an expert-initiated
 * reschedule and can answer it (accept / decline / withdraw), instead of
 * "Awaiting schedule confirmation" forever.
 *
 * Only the two 1:1 kinds carry proposals (`supportsProposals`), and the respond
 * route refuses anything else, so this rides consultation + mentorship and
 * nothing else — loading it on a group event would cost a relation read per row
 * on a TTFB-bound query to render an answer nobody can give.
 */
const liveProposalInclude = {
  where: { status: { in: RESCHEDULE_OPEN_STATUSES } },
  orderBy: { createdAt: "desc" },
  take: 1,
  select: {
    id: true,
    status: true,
    reason: true,
    round: true,
    expiresAt: true,
    originStatus: true,
    releasedOccurrenceIds: true,
    initiatorRole: true,
    initiatedById: true,
    proposedTimes: {
      orderBy: { startsAt: "asc" },
      // the learner card filters these to the current round.
      select: { startsAt: true, endsAt: true, round: true },
    },
  },
} satisfies Prisma.Appointment$rescheduleRequestsArgs;

/**
 * Only the caller's own Payment rows: a group appointment carries every attendee's.
 * `legs` tell Home which bookings an organization's money paid for.
 */
function callerPaymentsInclude(userId: string) {
  return {
    where: { userId },
    select: {
      id: true,
      paymentStatus: true,
      paymentMethod: true,
      legs: { select: { source: true } },
      createdAt: true,
      // The pay window of a held booking or seat, so the list can tell a live hold from a lapsed one.
      expiresAt: true,
      // Landed refunds, so the list says "Refunded" where the detail page does.
      amountPaise: true,
      refunds: {
        where: { status: "SUCCEEDED", deletedAt: null },
        select: { amountPaise: true, updatedAt: true },
      },
      // A refund recorded with the cancel and not sent yet, for the row's end line.
      refundOwedPaise: true,
    },
  } satisfies Prisma.Appointment$paymentsArgs;
}

/** Thrown when the learnerId has no profile — route maps to 404. */
export class LearnerProfileNotFoundError extends Error {
  constructor(learnerId: string) {
    super(`Learner profile not found: ${learnerId}`);
    this.name = "LearnerProfileNotFoundError";
  }
}

/**
 * Read the learner's event union for a resolved scope. Returns the
 * inner payload shape (NOT wrapped in `{ data, success }`).
 */
/** The booking's parked-session count, each parked session marked, and the settlement currency of its plan and payments. */
function stampParked(ids: ReadonlySet<string>) {
  return <
    T extends {
      appointment: {
        _count: { occurrences: number };
        occurrences: { id: string }[];
        payments: object[];
      } | null;
    },
  >(
    row: T,
  ) => {
    if (!row.appointment) {
      return { ...withPlanCurrency(row), appointment: null };
    }
    const appointment = withParkedSessions(row.appointment);
    return {
      ...withPlanCurrency(row),
      appointment: {
        ...appointment,
        occurrences: appointment.occurrences.map((o) => markParked(o, ids)),
        payments: appointment.payments.map(withSettlementCurrency),
      },
    };
  };
}

/** Whose cancel ended a webinar or class, by side, as its notice names it; no actor id leaves the server. */
function withEventCanceller<
  T extends {
    appointment: {
      statusHistory: {
        actorUserId: string | null;
        reason: string | null;
      }[];
    } | null;
  },
>(row: T, hostUserId: string | undefined) {
  if (!row.appointment) return { ...row, appointment: null };
  return {
    ...row,
    appointment: {
      ...row.appointment,
      statusHistory: row.appointment.statusHistory.map(
        ({ actorUserId, reason, ...edge }) => ({
          ...edge,
          by:
            historyActorSide(
              { actorUserId, reason },
              { requester: null, hosts: [hostUserId] },
            ) ?? "OTHER",
        }),
      ),
    },
  };
}

/** When and how the caller's released seat ended; whose removal it was goes out as a side, never as an id. */
function withSeatEnd(releases: ReadonlyMap<string, SeatRelease>) {
  return <
    S extends { id: string; updatedAt: Date; removedByUserId: string | null },
    T extends { appointment: { participants: S[] } | null },
  >(
    row: T,
  ) => {
    if (!row.appointment) return { ...row, appointment: null };
    return {
      ...row,
      appointment: {
        ...row.appointment,
        participants: row.appointment.participants.map(
          ({ id, removedByUserId, ...seat }) => {
            const release = releases.get(id);
            const unnamed = removedByUserId ? ("OTHER" as const) : null;
            return {
              ...seat,
              releasedAt: release?.at ?? seat.updatedAt,
              removedBy: release ? release.removedBy : unnamed,
            };
          },
        ),
      },
    };
  };
}

export async function readLearnerEvents(
  learnerId: string,
  scope: Scope,
): Promise<TLearnerEventsResponse> {
  // Get the userId from the learner profile to match slot membership
  const learnerProfile = await prisma.learnerProfile.findUnique({
    where: { id: learnerId },
    select: { userId: true },
  });

  if (!learnerProfile) {
    // Modelled: the route maps this to a 404 (see class docstring) —
    // captured for visibility only (stale link / deleted profile), not a
    // fault in this read.
    const notFoundErr = new LearnerProfileNotFoundError(learnerId);
    reportSentryError(notFoundErr, { subsystem: "learners", expected: true });
    throw notFoundErr;
  }

  const userId = learnerProfile.userId;
  const callerPayments = callerPaymentsInclude(userId);

  // Build per-resource org filters. The 5 booking models attach to
  // org context differently:
  //   - Consultation / Webinar (1:1 appointment): filter via
  //     `appointment.is.organizationId`
  //   - Mentorship / Class (1:many appointments): filter via
  //     `appointments.some.organizationId` so the parent surfaces if
  //     ANY child appointment matches the scope
  //   - Trial: filter directly via `organizationId`
  //
  // `scopeToWhereOrgId` yields `undefined` only for `all`, so every other kind
  // (including `orgMember`) is pinned.
  const oneApptOrgWhere: Prisma.AppointmentWhereInput | undefined =
    scopeToWhereOrgId(scope);
  const manyApptOrgWhere: Prisma.AppointmentWhereInput | undefined =
    oneApptOrgWhere;
  const trialOrgWhere: Prisma.TrialWhereInput | undefined =
    scopeToWhereOrgId(scope);

  // TTFB bound: cap each booking query to recent-or-future rows. The
  // learner Home calendar lets users page backward month-by-month, so
  // the lower bound is 1 year (not 90 days) to keep that browse window
  // intact while a multi-year veteran no longer pulls full history.
  const since = new Date();
  since.setFullYear(since.getFullYear() - 1);
  const EVENTS_TAKE = 200;

  // Each read is one joined statement: per-relation round trips, not row
  // counts, dominate this request under the single-connection pool.
  const [consultations, mentorships, webinars, classes, trials] =
    await Promise.all([
      prisma.consultation.findMany({
        where: {
          requestedById: learnerId,
          // Org scope only — NO slot requirement. The Appointments → Upcoming
          // view renders slot-less PENDING bookings (pending-payment CTA), so
          // requiring an in-window slot would hide them. take:EVENTS_TAKE bounds
          // the row count instead. #887
          ...(oneApptOrgWhere && { appointment: { is: oneApptOrgWhere } }),
        },
        include: {
          consultationPlan: {
            include: {
              expertProfile: {
                select: {
                  ...expertPublicScalars,
                  user: {
                    select: {
                      id: true,
                      name: true,
                      image: true,
                    },
                  },
                },
              },
            },
          },
          appointment: {
            include: {
              _count: { select: PARKED_SESSIONS_COUNT },
              rescheduleRequests: liveProposalInclude,
              statusHistory: expiredEdgeInclude,
              occurrences: {
                orderBy: { startsAt: "asc" },
                include: {
                  meeting: {
                    select: { id: true, endedAt: true, endedReason: true },
                  },
                },
              },
              payments: callerPayments,
            },
          },
        },
        orderBy: { requestedAt: "desc" },
        take: EVENTS_TAKE,
        relationLoadStrategy: "join",
      }),
      prisma.mentorship.findMany({
        where: {
          requestedById: learnerId,
          // Org scope only — NO slot requirement (see consultation above);
          // take:EVENTS_TAKE bounds the row count without hiding slot-less
          // PENDING mentorships. #887
          ...(manyApptOrgWhere && { appointment: manyApptOrgWhere }),
        },
        include: {
          mentorshipPlan: {
            include: {
              expertProfile: {
                select: {
                  ...expertPublicScalars,
                  user: {
                    select: {
                      id: true,
                      name: true,
                      image: true,
                    },
                  },
                },
              },
            },
          },
          appointment: {
            include: {
              _count: { select: PARKED_SESSIONS_COUNT },
              rescheduleRequests: liveProposalInclude,
              statusHistory: expiredEdgeInclude,
              occurrences: {
                orderBy: { startsAt: "asc" },
                include: {
                  meeting: {
                    select: { id: true, endedAt: true, endedReason: true },
                  },
                },
              },
              payments: callerPayments,
            },
          },
        },
        orderBy: { requestedAt: "desc" },
        take: EVENTS_TAKE,
        relationLoadStrategy: "join",
      }),
      // Webinars the user registered for.
      prisma.webinar.findMany({
        where: {
          appointment: {
            // TTFB bound: the user held a seat (live or released) AND a call is in-window.
            participants: { some: { userId, role: "LEARNER" } },
            occurrences: { some: { startsAt: { gte: since } } },
            ...(oneApptOrgWhere ?? {}),
          },
        },
        include: {
          webinarPlan: {
            include: {
              expertProfile: {
                select: {
                  ...expertPublicScalars,
                  user: {
                    select: {
                      id: true,
                      name: true,
                      image: true,
                    },
                  },
                },
              },
              collaborators: {
                where: { status: "ACCEPTED" },
                select: {
                  ...planCollaboratorScalars,
                  expertProfile: {
                    select: {
                      ...expertPublicScalars,
                      user: {
                        select: {
                          id: true,
                          name: true,
                          image: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          appointment: {
            include: {
              _count: { select: PARKED_SESSIONS_COUNT },
              occurrences: {
                orderBy: { startsAt: "asc" },
                include: {
                  meeting: {
                    select: { id: true, endedAt: true, endedReason: true },
                  },
                },
              },
              payments: callerPayments,
              statusHistory: eventCancelEdgeInclude,
              // The caller's own seat: a lapsed HELD seat is not registered, a released one lists under Cancelled.
              participants: {
                where: { userId },
                select: {
                  id: true,
                  status: true,
                  updatedAt: true,
                  removedByUserId: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: EVENTS_TAKE,
        relationLoadStrategy: "join",
      }),
      // Classes the user enrolled in.
      prisma.class.findMany({
        where: {
          appointment: {
            // TTFB bound: the user held a seat (live or released) AND a call is in-window.
            participants: { some: { userId, role: "LEARNER" } },
            occurrences: { some: { startsAt: { gte: since } } },
            ...(manyApptOrgWhere ?? {}),
          },
        },
        include: {
          classPlan: {
            include: {
              expertProfile: {
                select: {
                  ...expertPublicScalars,
                  user: {
                    select: {
                      id: true,
                      name: true,
                      image: true,
                    },
                  },
                },
              },
              collaborators: {
                where: { status: "ACCEPTED" },
                select: {
                  ...planCollaboratorScalars,
                  expertProfile: {
                    select: {
                      ...expertPublicScalars,
                      user: {
                        select: {
                          id: true,
                          name: true,
                          image: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          appointment: {
            include: {
              _count: { select: PARKED_SESSIONS_COUNT },
              occurrences: {
                orderBy: { startsAt: "asc" },
                include: {
                  meeting: {
                    select: { id: true, endedAt: true, endedReason: true },
                  },
                },
              },
              payments: callerPayments,
              statusHistory: eventCancelEdgeInclude,
              // The caller's own seat: a lapsed HELD seat is not registered, a released one lists under Cancelled.
              participants: {
                where: { userId },
                select: {
                  id: true,
                  status: true,
                  updatedAt: true,
                  sessionsSold: true,
                  removedByUserId: true,
                },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: EVENTS_TAKE,
        relationLoadStrategy: "join",
      }),
      // Trial sessions requested by the learner
      prisma.trial.findMany({
        where: {
          learnerProfileId: learnerId,
          ...(trialOrgWhere ?? {}),
          // TTFB bound: trials may be PENDING with no appointment/slot
          // yet, so bound by requestedAt (the orderBy field) rather than
          // slot start to avoid dropping recent slot-less trials.
          requestedAt: { gte: since },
        },
        include: {
          mentorshipPlan: {
            include: {
              expertProfile: {
                select: {
                  ...expertPublicScalars,
                  user: {
                    select: {
                      id: true,
                      name: true,
                      image: true,
                    },
                  },
                },
              },
            },
          },
          appointment: {
            include: {
              _count: { select: PARKED_SESSIONS_COUNT },
              occurrences: {
                orderBy: { startsAt: "asc" },
                include: {
                  meeting: {
                    select: { id: true, endedAt: true, endedReason: true },
                  },
                },
              },
              payments: callerPayments,
            },
          },
        },
        orderBy: { requestedAt: "desc" },
        take: EVENTS_TAKE,
        relationLoadStrategy: "join",
      }),
    ]);

  // toPlain — the booking rows include money-extended plan/payment
  // relations (#780/#781 result extensions) that carry Prisma's inspect
  // symbol; they must be plainified before crossing the RSC→Client
  // HydrationBoundary. The route path (NextResponse.json) drops symbols
  // anyway, so this only matters for the SSR prefetch. Preserves Dates.
  // A move past its deadline reads as the original on every learner surface.
  const now = new Date();
  // A second read only for bookings with a parked session.
  const withParked = [
    ...consultations,
    ...mentorships,
    ...webinars,
    ...classes,
    ...trials,
  ].flatMap((row) =>
    row.appointment && row.appointment._count.occurrences > 0
      ? [row.appointment.id]
      : [],
  );
  const stamp = stampParked(await parkedSessionIds(prisma, withParked));
  const seatsOf = (
    row: {
      appointment: { participants: { id: string; status: string }[] } | null;
    },
    expertUserId: string | undefined,
  ) =>
    (row.appointment?.participants ?? [])
      .filter((seat) => isReleasedSeat(seat.status))
      .map(({ id }) => ({ id, expertUserId }));
  // Read only when one of the caller's seats was given back or taken.
  const seatEnds = withSeatEnd(
    await readSeatReleases(prisma, [
      ...webinars.flatMap((w) =>
        seatsOf(w, w.webinarPlan.expertProfile?.user.id),
      ),
      ...classes.flatMap((c) => seatsOf(c, c.classPlan.expertProfile?.user.id)),
    ]),
  );
  return toPlain({
    consultations: consultations
      .map(stamp)
      .map((c) => withLapsedRequestRestored(c, now)),
    mentorships: mentorships
      .map(stamp)
      .map((s) => withLapsedRequestRestored(s, now)),
    webinars: webinars
      .map((w) => withEventCanceller(w, w.webinarPlan.expertProfile?.user.id))
      .map(seatEnds)
      .map(stamp),
    classes: classes
      .map((c) => withEventCanceller(c, c.classPlan.expertProfile?.user.id))
      .map(seatEnds)
      .map(stamp),
    trials: trials.map(stamp),
  }) as unknown as TLearnerEventsResponse;
}
