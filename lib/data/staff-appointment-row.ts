/**
 * One booking as the staff appointments list and the booking page show it: the
 * select that reads it and the JSON-safe row built from it.
 */

import type { AppointmentsType, Prisma } from "@prisma/client";

import { withLapsedMoveRestored } from "@/lib/appointments/lapsed-move";
import { planEndedOf } from "@/lib/appointments/list-status-facts";
import { PARKED_SESSIONS_COUNT } from "@/lib/booking/awaiting-decision";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import {
  APPOINTMENT_HEADLINE_SELECT,
  appointmentHeadline,
  trialPricePaise,
  type HeadlineUser,
} from "@/lib/data/appointment-headline";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";
import type {
  STAFF_ISSUE_TYPES,
  StaffAppointment,
  StaffAppointmentType,
} from "@/lib/data/staff-appointments-schema";

type StaffIssueType = (typeof STAFF_ISSUE_TYPES)[number];

const STAFF_TYPE: Record<AppointmentsType, StaffAppointmentType> = {
  CONSULTATION: "consultation",
  MENTORSHIP: "mentorship",
  WEBINAR: "webinar",
  CLASS: "class",
  TRIAL: "trial",
  EXTRA_SESSION: "extra",
};

/** Which of a booking's sessions a read shows as its When. */
export interface ShownSession {
  /** The sessions the view reads; undefined reads every session. */
  where: Prisma.AppointmentOccurrenceWhereInput | undefined;
  /** The earliest of them, or the latest. */
  pick: "first" | "last";
}

/** The row's columns, with the one session the view shows. */
export function staffRowSelect({ where, pick }: ShownSession) {
  return {
    id: true,
    createdAt: true,
    ...APPOINTMENT_HEADLINE_SELECT,
    // A session parked for ops: the row reads "Waiting on a decision".
    _count: {
      select: {
        ...APPOINTMENT_HEADLINE_SELECT._count.select,
        ...PARKED_SESSIONS_COUNT,
      },
    },
    // Read-only: a reschedule still waiting on a party.
    rescheduleRequests: {
      where: { status: { in: RESCHEDULE_OPEN_STATUSES } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 1,
      select: {
        status: true,
        initiatorRole: true,
        expiresAt: true,
        originStatus: true,
      },
    },
    occurrences: {
      where,
      // The id settles two sessions at one instant, so every read shows the same one.
      orderBy:
        pick === "last"
          ? [{ startsAt: "desc" }, { id: "desc" }]
          : [{ startsAt: "asc" }, { id: "asc" }],
      take: 1,
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        isTentative: true,
        outcome: true,
        // Read by the lapsed-move restore.
        completionStatus: true,
        deletedAt: true,
      },
    },
    payments: {
      select: {
        id: true,
        amountPaise: true,
        paymentStatus: true,
        paymentGateway: true,
        // The pay window, so a pending order past it reads as lapsed.
        expiresAt: true,
        createdAt: true,
      },
      take: 1,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    },
  } satisfies Prisma.AppointmentSelect;
}

/** A page's rows by id, each with the one session the view shows. */
export function readStaffRows(ids: string[], shown: ShownSession) {
  return prisma.appointment.findMany({
    relationLoadStrategy: "join",
    where: { id: { in: ids } },
    select: staffRowSelect(shown),
  });
}

/** A row as the client answers it: money columns arrive as numbers. */
export type StaffAppointmentRow = Awaited<
  ReturnType<typeof readStaffRows>
>[number];

/** Free: a ₹0 payment, or no payment on a booking priced at zero. */
function isFree(apt: StaffAppointmentRow): boolean {
  const payment = apt.payments[0];
  if (payment) return Number(payment.amountPaise) === 0;
  if (apt.trial) return trialPricePaise(apt.trial) === 0;
  return (
    Number(
      apt.consultation?.consultationPlan.pricePaise ??
        apt.mentorship?.mentorshipPlan.pricePaise ??
        -1,
    ) === 0
  );
}

/** The row's issue badge: removed, cancelled, or unpaid while not a pending request. */
function issueOf(facts: {
  removed: boolean;
  cancelled: boolean;
  unpaid: boolean;
}): StaffIssueType | null {
  if (facts.removed) return "Removed";
  if (facts.cancelled) return "Cancelled";
  return facts.unpaid ? "Payment pending" : null;
}

const participantOf = (person: HeadlineUser | null) =>
  person
    ? {
        id: person.id,
        name: person.name,
        email: person.email,
        avatar: person.image,
      }
    : null;

/** The row as the client reads it; every date is an ISO string. */
export function formatStaffAppointment(
  row: StaffAppointmentRow,
  usersById: Map<string, HeadlineUser>,
  now: Date,
): StaffAppointment {
  // A move past its deadline reads as the original until it is ended.
  const apt = withLapsedMoveRestored(row, now);
  const headline = appointmentHeadline(apt, usersById);
  const learner: HeadlineUser | null = headline.attendeeLabel
    ? { id: "", name: headline.attendeeLabel, email: "", image: null }
    : headline.learner;
  const slot = apt.occurrences[0];
  const payment = apt.payments[0];
  // A wrapper whose lifecycle row is gone (a trial re-requested by the pair)
  // has nothing live, so it reads cancelled rather than claiming a state.
  const status = headline.lifecycleStatus
    ? String(headline.lifecycleStatus).toLowerCase()
    : "cancelled";
  const free = isFree(apt);
  // A removed booking is listed as removed, never hidden.
  const removed = apt.deletedAt !== null;
  const issueType = issueOf({
    removed,
    cancelled: status === "cancelled",
    unpaid: !payment && !free && headline.lifecycleStatus !== "PENDING",
  });

  return {
    id: apt.id,
    type: STAFF_TYPE[apt.appointmentType],
    title: headline.title,
    expert: participantOf(headline.expert),
    learner: participantOf(learner),
    scheduledAt: slot ? slot.startsAt.toISOString() : null,
    endsAt: slot ? slot.endsAt.toISOString() : undefined,
    outcome: slot?.outcome ?? null,
    seriesId: apt.class?.id ?? null,
    duration: headline.durationMinutes,
    status,
    bookingSource: headline.bookingSource,
    free,
    removed,
    parkedSessions: row._count.occurrences,
    planEnded: planEndedOf(apt.mentorship, now) ?? false,
    hasIssue: issueType !== null,
    issueType,
    payment: payment
      ? {
          id: payment.id,
          amountPaise: payment.amountPaise,
          currency: SETTLEMENT_CURRENCY,
          status: payment.paymentStatus,
          gateway: payment.paymentGateway,
          expiresAt: payment.expiresAt?.toISOString() ?? null,
        }
      : null,
    reschedule: apt.rescheduleRequests[0]
      ? {
          status: apt.rescheduleRequests[0].status,
          initiatorRole: apt.rescheduleRequests[0].initiatorRole,
          expiresAt: apt.rescheduleRequests[0].expiresAt.toISOString(),
          // Only an earlier build's move, which gave the time up, stored this.
          releasedFirst: apt.rescheduleRequests[0].originStatus !== null,
        }
      : null,
    createdAt: apt.createdAt.toISOString(),
  };
}
