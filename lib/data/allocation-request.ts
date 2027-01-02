import prisma from "@/lib/prisma";
import { SETTLED_CONSULTATION } from "@/lib/booking/approve-request";
import { toPlain } from "@/lib/data/serialize";
import { reportSentryError } from "@/lib/observability/report";
import type { OccurrenceLike } from "@/lib/appointments/view-model";
import type { AppointmentStatus } from "@prisma/client";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import { withMovingSessionsGivenUp } from "@/lib/appointments/open-move";
import { OPEN_MOVE_READ } from "@/lib/booking/open-move";
import {
  planWeekStartsAt,
  soldSessionMinutes,
  soldSessionsPerWeek,
  soldTermsOf,
  mentorshipEntitlement,
  type MentorshipEntitlement,
} from "@/lib/booking/entitlement";
import { planWeeks, type PlanWeek } from "@/lib/booking/plan-weeks";
import { bookedSessionMinutes } from "@/lib/appointments/occurrences";

/**
 * The one pending request the allocate page is placing.
 *
 * Keyed by the CONSULTATION/MENTORSHIP id, not an appointment id: the
 * `Appointment` row is downstream of the request and does not exist at all for
 * one that has never been scheduled, which is the ordinary case here.
 */

export type AllocationEventType = "consultation" | "mentorship";

export interface AllocationRequest {
  id: string;
  eventType: AllocationEventType;
  title: string;
  status: AppointmentStatus;
  /** Owner of the plan — the page's ownership check. */
  expertProfileId: string;
  /** The buyer, so the grid greys out times they are already booked at. */
  learnerUserId?: string;
  learnerName?: string;
  durationInHours?: number;
  sessionDurationInHours?: number;
  sessionsPerWeek?: number;
  durationInMonths?: number;
  totalSessions?: number;
  schedulingTimezone?: string;
  /** #1766 — the current cycle's window, not the stored (first-cycle) period. */
  allowedStart?: Date;
  allowedEnd?: Date;
  /** #1766 — the one counter the page's heading and batch size read. */
  entitlement?: MentorshipEntitlement;
  /** Every week of a mentorship, for the rail above the grid. */
  planWeeks?: PlanWeek[];
  /** Zone-midnight start of the plan week being filled. */
  cycleStartsAt?: Date;
  /**
   * Some slot is released and awaiting a new time, i.e. this is a partial
   * reschedule rather than a fresh allocation — which is exactly when the
   * `initialAllocation` guard must NOT fire (#837).
   */
  hasReleasedSlots: boolean;
  /** Paid (or free): a placed session needs 15 min notice, else 2 h to pay first. */
  settled: boolean;
  /**
   * The times already asked for on the placeholder appointment — the buyer's
   * requested times, or the ones left behind by a partial reschedule. Same
   * rows `hasReleasedSlots` is derived from; the picker opens on the earliest
   * of them (#1073).
   */
  slots: OccurrenceLike[];
}

const requestedBySelect = {
  select: { userId: true, user: { select: { name: true } } },
} as const;

/** Enough of a slot to place it on the grid, and to say whether it is live. */
const slotSelect = {
  select: {
    id: true,
    appointmentId: true,
    startsAt: true,
    endsAt: true,
    isTentative: true,
    completionStatus: true,
    // A10 tombstone (#676): a deleted slot is not a time anyone requested.
    deletedAt: true,
  },
} as const;

/**
 * #1780 R-2 (FAMILIARISE_WEB-4X) — the allocate page's read answers null for
 * a missing or foreign id instead of throwing, so the page reaches its own
 * notFound(). A request owned by another expert reads as missing.
 */
export async function readAllocationRequest(
  requestId: string,
  eventType: AllocationEventType,
  expertProfileId?: string,
): Promise<AllocationRequest | null> {
  try {
    const request = await readAllocationRequestOrThrow(requestId, eventType);
    if (
      request &&
      expertProfileId &&
      request.expertProfileId !== expertProfileId
    ) {
      return null;
    }
    return request;
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: "read-allocation-request",
      expected: true,
      extra: { requestId, eventType },
    });
    return null;
  }
}

async function readAllocationRequestOrThrow(
  requestId: string,
  eventType: AllocationEventType,
): Promise<AllocationRequest | null> {
  if (eventType === "mentorship") {
    const mentorship = await prisma.mentorship.findUnique({
      relationLoadStrategy: "join",
      where: { id: requestId },
      select: {
        id: true,
        status: true,
        schedulingPeriodStartsAt: true,
        schedulingPeriodEndsAt: true,
        schedulingTimezone: true,
        planEndsAt: true,
        sessionsTotal: true,
        sessionsPerWeek: true,
        sessionMinutes: true,
        sessionsRefunded: true,
        requestedBy: requestedBySelect,
        mentorshipPlan: {
          select: {
            title: true,
            expertProfileId: true,
            sessionsPerWeek: true,
            sessionDurationInHours: true,
            durationInMonths: true,
            totalSessions: true,
          },
        },
        appointment: {
          select: {
            occurrences: slotSelect,
            rescheduleRequests: OPEN_MOVE_READ,
          },
        },
      },
    });
    if (!mentorship?.mentorshipPlan) return null;

    const plan = mentorship.mentorshipPlan;
    // A session on the move waits for the time this page places.
    const occurrences = mentorship.appointment
      ? withMovingSessionsGivenUp(mentorship.appointment).occurrences
      : [];
    const sold = {
      ...soldTermsOf(mentorship),
      occurrences,
      schedulingPeriodStartsAt: mentorship.schedulingPeriodStartsAt,
      schedulingTimezone: mentorship.schedulingTimezone,
      planEndsAt: mentorship.planEndsAt,
      now: new Date(),
    };
    const entitlement = mentorshipEntitlement(sold);
    return toPlain<AllocationRequest>({
      id: mentorship.id,
      eventType: "mentorship",
      // A plan is allocated only once paid (an unpaid one is refused).
      settled: true,
      title: plan.title,
      status: mentorship.status,
      expertProfileId: plan.expertProfileId,
      learnerUserId: mentorship.requestedBy?.userId,
      learnerName: mentorship.requestedBy?.user?.name,
      sessionDurationInHours: soldSessionMinutes(mentorship) / 60,
      sessionsPerWeek: soldSessionsPerWeek(mentorship),
      durationInMonths: plan.durationInMonths,
      totalSessions: entitlement.total,
      schedulingTimezone: mentorship.schedulingTimezone,
      allowedStart: entitlement.cycle.windowStart,
      allowedEnd: entitlement.cycle.windowEnd,
      entitlement,
      planWeeks: planWeeks(sold),
      cycleStartsAt: planWeekStartsAt(sold, entitlement.cycle.ordinal),
      hasReleasedSlots: occurrences.some(isReleasedForReschedule),
      slots: occurrences,
    });
  }

  const consultation = await prisma.consultation.findUnique({
    relationLoadStrategy: "join",
    where: { id: requestId },
    select: {
      id: true,
      status: true,
      requestedBy: requestedBySelect,
      consultationPlan: {
        select: {
          title: true,
          expertProfileId: true,
          durationInHours: true,
        },
      },
      appointment: {
        select: {
          occurrences: slotSelect,
          rescheduleRequests: OPEN_MOVE_READ,
        },
      },
    },
  });
  if (!consultation?.consultationPlan) return null;

  const plan = consultation.consultationPlan;
  const occurrences = consultation.appointment
    ? withMovingSessionsGivenUp(consultation.appointment).occurrences
    : [];
  // The same money predicate the allocator and the approval CAS ride.
  const settled =
    (await prisma.consultation.count({
      where: { id: consultation.id, ...SETTLED_CONSULTATION },
    })) > 0;
  return toPlain<AllocationRequest>({
    id: consultation.id,
    eventType: "consultation",
    settled,
    title: plan.title,
    status: consultation.status,
    expertProfileId: plan.expertProfileId,
    learnerUserId: consultation.requestedBy?.userId,
    learnerName: consultation.requestedBy?.user?.name,
    durationInHours:
      (bookedSessionMinutes(occurrences) ?? plan.durationInHours * 60) / 60,
    hasReleasedSlots: occurrences.some(isReleasedForReschedule),
    slots: occurrences,
  });
}
