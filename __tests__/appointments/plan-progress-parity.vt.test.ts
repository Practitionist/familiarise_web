/**
 * @vitest-environment node
 */

/**
 * One subscription, one count on every screen: total is sold minus refunded,
 * completed is held sessions only. Sold 8, refunded 1; A held, B learner
 * absent, C voided, D parked for ops, E ended 40 min ago but not yet swept,
 * F upcoming, G cancelled: 2 of 7 everywhere.
 */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { calculateSessionProgress } from "@/app/dashboard/consultant/[consultantId]/utils/appointmentHelpers";
import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { toPresentationInput } from "@/lib/appointments/presentation-input";
import { deriveBookingPresentation } from "@/lib/dashboard/money-state";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import type { TAppointment, TAppointmentWithSeats } from "@/types/appointment";
import type { TConsulteeEventsResponse } from "@/types/consultee-events";

const NOW = new Date("2026-09-14T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const EXPECTED = { total: 7, completed: 2 };

/** An AppointmentOccurrence row as the readers include it, ending `endedAgoMs` before NOW. */
function session(
  id: string,
  endedAgoMs: number,
  completionStatus: string,
  outcome: string | null = null,
) {
  const endsAt = new Date(NOW.getTime() - endedAgoMs);
  return {
    id,
    appointmentId: "appt-1",
    startsAt: new Date(endsAt.getTime() - HOUR),
    endsAt,
    isTentative: false,
    completionStatus,
    outcome,
    deletedAt: null,
    meeting: null,
  };
}

/** The readers mark a session parked for ops (`markParked`). */
const occurrences = [
  session("A", 72 * HOUR, "COMPLETED", "HELD"),
  session("B", 48 * HOUR, "COMPLETED", "LEARNER_ABSENT"),
  session("C", 36 * HOUR, "VOIDED", "HOST_ABSENT"),
  { ...session("D", 24 * HOUR, "UNVERIFIED", "INCONCLUSIVE"), parked: true },
  session("E", 40 * MIN, "SCHEDULED"),
  session("F", -48 * HOUR, "SCHEDULED"),
  session("G", -96 * HOUR, "CANCELLED"),
];

/** Every Mentorship scalar the readers carry, sold 8 with 1 refunded. */
const mentorshipScalars = {
  id: "s-1",
  status: "APPROVED",
  bookingSource: "DIRECT_CHECKOUT",
  pendingPaymentUrl: null,
  requestedAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
  schedulingPeriodStartsAt: new Date(NOW.getTime() - 28 * 24 * HOUR),
  schedulingPeriodEndsAt: null,
  planEndsAt: new Date(NOW.getTime() + 30 * 24 * HOUR),
  schedulingTimezone: "Asia/Kolkata",
  sessionsTotal: 8,
  sessionsPerWeek: 2,
  sessionsRefunded: 1,
};

const plan = {
  id: "mp-1",
  title: "Weekly coaching",
  pricePaise: 800_000,
  priceCurrency: "INR",
  sessionsPerWeek: 2,
  durationInMonths: 2,
  totalSessions: 8,
  expertProfile: {
    id: "cp-1",
    userId: "u-e",
    user: { id: "u-e", name: "Coach", image: null },
  },
};
const requestedBy = {
  id: "ce-1",
  userId: "u-l",
  user: { id: "u-l", name: "Learner", image: null },
};

it("the learner's list row", () => {
  const data = {
    consultations: [],
    subscriptions: [
      {
        ...mentorshipScalars,
        mentorshipPlan: plan,
        appointment: {
          id: "appt-1",
          organizationId: null,
          parkedSessions: 1,
          rescheduleRequests: [],
          statusHistory: [],
          occurrences,
          payments: [],
        },
      },
    ],
    webinars: [],
    classes: [],
    trials: [],
  } as unknown as TConsulteeEventsResponse;
  expect(mapConsulteeEvents(data, NOW)[0].group).toEqual(EXPECTED);
});

it("the host's list row", () => {
  const row = {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    mentorshipId: "s-1",
    classId: null,
    organizationId: null,
    parkedSessions: 1,
    _count: { participants: 0, occurrences: 1 },
    occurrences,
    statusHistory: [],
    rescheduleRequests: [],
    payments: [],
    consultation: null,
    webinar: null,
    class: null,
    mentorship: { ...mentorshipScalars, mentorshipPlan: plan, requestedBy },
  } as unknown as TAppointmentWithSeats;
  const [vm] = mapConsultantAppointments(
    { appointments: [row], consultantId: "cp-1" },
    NOW,
  );
  expect(vm.group).toEqual(EXPECTED);
});

const detail = {
  appointment: {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    mentorshipId: "s-1",
    organizationId: null,
    organization: null,
    deletedAt: null,
    consultation: null,
    webinar: null,
    class: null,
    trial: null,
    mentorship: { ...mentorshipScalars, mentorshipPlan: plan, requestedBy },
    parkedSessions: 1,
    payments: [],
    rescheduleRequests: [],
    occurrences,
    participants: [],
    statusHistory: [],
  },
} as unknown as TAppointmentDetail;

it("the booking page's progress", () => {
  const { vm } = mapAppointmentDetail(detail, "consultee", NOW, "cp-1", "u-l");
  expect(vm.group).toEqual(EXPECTED);
});

it("the booking page's header line", () => {
  const { sessionProgress } = deriveBookingPresentation(
    toPresentationInput(detail, {
      viewerId: "u-l",
      names: { payer: "Learner", consultant: "Coach" },
      sponsorOrgName: null,
    }),
    "LEARNER",
    { now: NOW, viewerZone: "UTC" },
  );
  const [, , total, completed] =
    /^(\d+) of (\d+) sessions scheduled · (\d+) completed$/.exec(
      sessionProgress,
    ) ?? [];
  expect({ total: Number(total), completed: Number(completed) }).toEqual(
    EXPECTED,
  );
});

it("the host's Home card", () => {
  // getConsultantDashboard's transformed row: the occurrence fields Home selects.
  const home = {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    organizationId: null,
    occurrences: occurrences.map(
      ({ outcome: _o, deletedAt: _d, appointmentId: _a, ...slot }) => slot,
    ),
    mentorship: {
      id: "s-1",
      mentorshipPlan: plan,
      status: "APPROVED",
      requestedBy: { id: "ce-1", user: { name: "Learner", image: null } },
      startDate: mentorshipScalars.schedulingPeriodStartsAt.toISOString(),
      endDate: mentorshipScalars.planEndsAt.toISOString(),
      sessionsTotal: 8,
      sessionsPerWeek: 2,
      sessionsRefunded: 1,
      schedulingPeriodStartsAt: mentorshipScalars.schedulingPeriodStartsAt,
      schedulingTimezone: "Asia/Kolkata",
    },
    rescheduleRequests: [],
  } as unknown as TAppointment;
  const { totalSessions, completedSessions } = calculateSessionProgress(
    [home],
    NOW,
  );
  expect({ total: totalSessions, completed: completedSessions }).toEqual(
    EXPECTED,
  );
});
