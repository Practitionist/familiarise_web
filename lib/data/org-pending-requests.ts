/**
 * Org-funded bookings that nobody has scheduled yet — the payer's view.
 *
 * #1166 B2B gap 8. Allocation is a delivery act, so the Requests page is gated
 * on holding an expert profile. That left the org's OWNER and MAINTAINER —
 * the people who answer for the money — with no surface at all for a request
 * their organization funded and no expert has put slots against. This read
 * backs that view. It returns display facts only: there is nothing to act on
 * here, because choosing a session's times is still the delivering expert's
 * call.
 *
 * Two kinds of row, both on bookings the org owns (`orgOwnedAppointmentWhere`):
 * PENDING requests still awaiting the expert's approval, and APPROVED ones with
 * no confirmed live session that the org's own money paid for, which it may
 * allocate. The payer sees every expert's queue in their org.
 */

import prisma from "@/lib/prisma";
import { AppointmentStatus } from "@prisma/client";
import { orgOwnedAppointmentWhere } from "@/lib/api/scope/list-appointments";
import {
  ORG_FUNDING_PAYMENT_STATUSES,
  leftOrgMembershipWhere,
} from "@/lib/booking/org-actor";
import { orgFundedPaymentWhere } from "@/lib/data/org-sponsored-seats";
import {
  bookedSessionMinutes,
  liveOccurrenceWhere,
} from "@/lib/appointments/occurrences";
import { soldSessionMinutes } from "@/lib/booking/entitlement";

export interface OrgPendingRequest {
  id: string;
  appointmentId?: string | null;
  kind: "CONSULTATION" | "MENTORSHIP";
  planTitle: string;
  learnerName: string | null;
  /** The learner's user id, so the picker can read their own busy times. */
  learnerUserId: string;
  expertName: string | null;
  /** The delivering expert, whose calendar the allocate picker reads. */
  expertProfileId: string;
  /** One session's length, the window each allocated start must fit. */
  sessionMinutes: number;
  /** ISO — this crosses into a Client Component. */
  requestedAt: string;
  /** Only an APPROVED booking can be allocated by the org; anything else waits on the expert. */
  awaitingExpertApproval: boolean;
  /** The expert has left the organisation, so only they can set the time. */
  expertLeft: boolean;
}

/** A page of this is a queue, not a ledger; the org home links to the full view. */
const PENDING_TAKE = 50;

/** Approved, org-funded bookings with no confirmed live session: paid, with no time. */
function withoutTimeWhere(orgId: string) {
  return {
    status: AppointmentStatus.APPROVED,
    appointment: {
      ...orgOwnedAppointmentWhere(orgId),
      occurrences: { none: { ...liveOccurrenceWhere, isTentative: false } },
      payments: {
        some: {
          ...orgFundedPaymentWhere(orgId),
          paymentStatus: { in: ORG_FUNDING_PAYMENT_STATUSES },
          deletedAt: null,
        },
      },
    },
  };
}

/** How many paid bookings still have no time, and when the oldest was asked for. */
export async function countOrgBookingsWithoutTime(
  orgId: string,
): Promise<{ count: number; oldestRequestedAt: string | null }> {
  const where = withoutTimeWhere(orgId);
  const aggregate = {
    where,
    _count: { _all: true },
    _min: { requestedAt: true },
  } as const;
  const [consultations, mentorships] = await Promise.all([
    prisma.consultation.aggregate(aggregate),
    prisma.mentorship.aggregate(aggregate),
  ]);
  const oldest = [consultations, mentorships]
    .flatMap((a) => (a._min?.requestedAt ? [a._min.requestedAt] : []))
    .sort((a, b) => a.getTime() - b.getTime())[0];
  return {
    count: consultations._count._all + mentorships._count._all,
    oldestRequestedAt: oldest?.toISOString() ?? null,
  };
}

export async function readOrgPendingRequests(
  orgId: string,
): Promise<OrgPendingRequest[]> {
  const orgPin = orgOwnedAppointmentWhere(orgId);
  const waitingWhere = {
    OR: [
      { status: AppointmentStatus.PENDING, appointment: orgPin },
      // Only an org-funded approved booking is one the org may allocate.
      withoutTimeWhere(orgId),
    ],
  };
  const planSelect = {
    title: true,
    expertProfileId: true,
    expertProfile: {
      select: {
        user: { select: { name: true } },
        orgMemberships: {
          where: leftOrgMembershipWhere(orgId),
          select: { id: true },
        },
      },
    },
  } as const;
  const learnerSelect = {
    select: { user: { select: { id: true, name: true } } },
  } as const;

  const [consultations, mentorships] = await Promise.all([
    prisma.consultation.findMany({
      relationLoadStrategy: "join",
      where: waitingWhere,
      select: {
        id: true,
        status: true,
        requestedAt: true,
        appointment: {
          select: {
            id: true,
            occurrences: {
              select: {
                startsAt: true,
                endsAt: true,
                deletedAt: true,
                completionStatus: true,
              },
            },
          },
        },
        consultationPlan: {
          select: { ...planSelect, durationInHours: true },
        },
        requestedBy: learnerSelect,
      },
      orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
      take: PENDING_TAKE,
    }),
    prisma.mentorship.findMany({
      relationLoadStrategy: "join",
      where: waitingWhere,
      select: {
        id: true,
        status: true,
        requestedAt: true,
        appointment: { select: { id: true } },
        sessionMinutes: true,
        mentorshipPlan: {
          select: { ...planSelect, sessionDurationInHours: true },
        },
        requestedBy: learnerSelect,
      },
      orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
      take: PENDING_TAKE,
    }),
  ]);

  return [
    ...consultations.map((c) => ({
      id: c.id,
      appointmentId: c.appointment?.id ?? null,
      kind: "CONSULTATION" as const,
      planTitle: c.consultationPlan.title,
      learnerName: c.requestedBy.user.name,
      learnerUserId: c.requestedBy.user.id,
      expertName: c.consultationPlan.expertProfile.user.name,
      expertProfileId: c.consultationPlan.expertProfileId,
      // The booked session's length, as the allocator reads it; the plan's only with no session row.
      sessionMinutes:
        bookedSessionMinutes(c.appointment?.occurrences ?? []) ??
        Math.round(c.consultationPlan.durationInHours * 60),
      requestedAt: c.requestedAt.toISOString(),
      awaitingExpertApproval: c.status !== AppointmentStatus.APPROVED,
      expertLeft: c.consultationPlan.expertProfile.orgMemberships.length > 0,
    })),
    ...mentorships.map((s) => ({
      id: s.id,
      appointmentId: s.appointment?.id ?? null,
      kind: "MENTORSHIP" as const,
      planTitle: s.mentorshipPlan.title,
      learnerName: s.requestedBy.user.name,
      learnerUserId: s.requestedBy.user.id,
      expertName: s.mentorshipPlan.expertProfile.user.name,
      expertProfileId: s.mentorshipPlan.expertProfileId,
      sessionMinutes: soldSessionMinutes(s),
      requestedAt: s.requestedAt.toISOString(),
      awaitingExpertApproval: s.status !== AppointmentStatus.APPROVED,
      expertLeft: s.mentorshipPlan.expertProfile.orgMemberships.length > 0,
    })),
  ]
    .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))
    .slice(0, PENDING_TAKE);
}
