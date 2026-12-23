/**
 * @vitest-environment node
 */

/** The host's subscription row counts against the sessions sold, not the sessions placed; a class keeps its live count. */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import type { TAppointmentWithSeats } from "@/types/appointment";

const NOW = new Date("2026-09-14T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

// readConsultantAppointmentsPage's row after stamping: every Appointment
// scalar, the Mentorship select, the open move and the parked count.
function subscriptionRow(
  sold: { sessionsTotal: number | null; sessionsRefunded: number },
  status = "APPROVED",
  occurrences: unknown[] = [],
) {
  return {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    mentorshipId: "s-1",
    classId: null,
    organizationId: null,
    createdAt: new Date(NOW.getTime() - 72 * HOUR),
    parkedSessions: 0,
    _count: { participants: 0, occurrences: 0 },
    occurrences,
    statusHistory: [],
    rescheduleRequests: [] as unknown[],
    payments: [],
    consultation: null,
    webinar: null,
    class: null,
    mentorship: {
      id: "s-1",
      mentorshipPlan: {
        id: "mp-1",
        title: "Weekly coaching",
        sessionsPerWeek: 1,
        durationInMonths: 1,
        totalSessions: 6,
        expertProfile: {
          id: "cp-1",
          userId: "u-e",
          user: { id: "u-e", name: "Coach", image: null },
        },
      },
      requestedBy: {
        id: "ce-1",
        user: { id: "u-l", name: "Learner", image: null },
      },
      schedulingPeriodStartsAt: new Date(NOW.getTime() - 48 * HOUR),
      schedulingPeriodEndsAt: null,
      planEndsAt: new Date(NOW.getTime() + 27 * 24 * HOUR),
      schedulingTimezone: "Asia/Kolkata",
      sessionsPerWeek: 1,
      ...sold,
      status,
    },
  };
}

function groupOf(row: { appointmentType: string }) {
  const [vm] = mapConsultantAppointments(
    {
      appointments: [row as unknown as TAppointmentWithSeats],
      consultantId: "cp-1",
    },
    NOW,
  );
  return vm.group;
}

it("a sold plan with nothing placed yet shows its sold sessions", () => {
  expect(
    groupOf(subscriptionRow({ sessionsTotal: 4, sessionsRefunded: 0 })),
  ).toEqual({ total: 4, completed: 0 });
});

it("a refunded session leaves the total", () => {
  expect(
    groupOf(subscriptionRow({ sessionsTotal: 4, sessionsRefunded: 1 }))?.total,
  ).toBe(3);
});

it("a row sold before the total was frozen counts the plan's sessions", () => {
  expect(
    groupOf(subscriptionRow({ sessionsTotal: null, sessionsRefunded: 0 }))
      ?.total,
  ).toBe(6);
});

it.each(["REJECTED", "EXPIRED", "PENDING"])(
  "a %s request was never sold, so it counts its live sessions",
  (status) => {
    expect(
      groupOf(
        subscriptionRow({ sessionsTotal: 8, sessionsRefunded: 0 }, status),
      ),
    ).toEqual({ total: 0, completed: 0 });
  },
);

it("a sold plan parked at PENDING by an open whole-booking move keeps its sold sessions", () => {
  const row = subscriptionRow(
    { sessionsTotal: 4, sessionsRefunded: 0 },
    "PENDING",
  );
  row.rescheduleRequests = [
    {
      id: "rr-1",
      status: "PENDING",
      reason: null,
      expiresAt: new Date("2099-01-01T00:00:00Z"),
      originStatus: "APPROVED",
      initiatorRole: "CONSULTEE",
      initiatedById: "u-l",
      proposedTimes: [],
    },
  ];
  expect(groupOf(row)).toEqual({ total: 4, completed: 0 });
});

it("a class keeps its live session count", () => {
  const session = (id: string, hours: number) => ({
    id,
    appointmentId: "appt-c",
    startsAt: new Date(NOW.getTime() + hours * HOUR),
    endsAt: new Date(NOW.getTime() + (hours + 1) * HOUR),
    isTentative: false,
    completionStatus: "SCHEDULED",
    deletedAt: null,
    meeting: null,
  });
  const row = {
    id: "appt-c",
    appointmentType: "CLASS",
    mentorshipId: null,
    classId: "cls-1",
    organizationId: null,
    parkedSessions: 0,
    _count: { participants: 3, occurrences: 0 },
    occurrences: [session("o-1", -48), session("o-2", 48)],
    statusHistory: [],
    rescheduleRequests: [],
    payments: [],
    consultation: null,
    mentorship: null,
    webinar: null,
    class: {
      id: "cls-1",
      status: "SCHEDULED",
      classPlan: {
        id: "clp-1",
        title: "Cohort",
        totalSessions: 8,
        expertProfileId: "cp-1",
        expertProfile: { id: "cp-1", userId: "u-e", user: { name: "Coach" } },
        collaborators: [],
      },
    },
  };
  expect(groupOf(row)).toEqual({ total: 2, completed: 1 });
});
