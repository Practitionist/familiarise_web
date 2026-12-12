/**
 * @jest-environment node
 */

/** The learner's subscription row counts against the sessions sold, not the sessions placed. */

jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import type { TConsulteeEventsResponse } from "@/types/consultee-events";

const NOW = new Date("2026-09-14T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

// The consultee reader's include shape: every Mentorship and plan scalar.
function subscriptionRow(
  sold: {
    sessionsTotal: number | null;
    sessionsRefunded: number;
    status?: string;
  },
  occurrences: unknown[],
) {
  return {
    id: "s-1",
    status: "APPROVED",
    bookingSource: "DIRECT_CHECKOUT",
    pendingPaymentUrl: null,
    requestedAt: new Date(NOW.getTime() - 72 * HOUR),
    schedulingPeriodStartsAt: new Date(NOW.getTime() - 48 * HOUR),
    schedulingTimezone: "Asia/Kolkata",
    planEndsAt: new Date(NOW.getTime() + 27 * 24 * HOUR),
    ...sold,
    mentorshipPlan: {
      id: "mp-1",
      title: "Weekly coaching",
      sessionsPerWeek: 1,
      durationInMonths: 1,
      totalSessions: 6,
      expertProfile: {
        id: "cp-1",
        user: { id: "u-e", name: "Coach", image: null, email: "c@x.test" },
      },
    },
    appointment: {
      id: "appt-1",
      organizationId: null,
      _count: { occurrences: 0 },
      rescheduleRequests: [],
      statusHistory: [],
      occurrences,
      payments: [],
    },
  };
}

function groupOf(row: ReturnType<typeof subscriptionRow>) {
  const data = {
    consultations: [],
    subscriptions: [row],
    webinars: [],
    classes: [],
    trials: [],
  } as unknown as TConsulteeEventsResponse;
  const [vm] = mapConsulteeEvents(data, NOW);
  return vm.group;
}

it("a sold plan with nothing placed yet shows its sold sessions", () => {
  expect(
    groupOf(subscriptionRow({ sessionsTotal: 4, sessionsRefunded: 0 }, [])),
  ).toEqual({ total: 4, completed: 0 });
});

it.each(["REJECTED", "EXPIRED"])(
  "a %s request was never sold, so it counts no sessions",
  (status) => {
    expect(
      groupOf(
        subscriptionRow({ sessionsTotal: 8, sessionsRefunded: 0, status }, []),
      ),
    ).toEqual({ total: 0, completed: 0 });
  },
);

it("a row sold before the total was frozen counts the plan's sessions", () => {
  expect(
    groupOf(subscriptionRow({ sessionsTotal: null, sessionsRefunded: 0 }, []))
      ?.total,
  ).toBe(6);
});

it("a refunded session leaves the total, a delivered one counts as done", () => {
  const delivered = {
    id: "occ-1",
    appointmentId: "appt-1",
    startsAt: new Date(NOW.getTime() - 24 * HOUR),
    endsAt: new Date(NOW.getTime() - 23 * HOUR),
    isTentative: false,
    completionStatus: "COMPLETED",
    deletedAt: null,
    meeting: null,
  };
  expect(
    groupOf(
      subscriptionRow({ sessionsTotal: 4, sessionsRefunded: 1 }, [delivered]),
    ),
  ).toEqual({ total: 3, completed: 1 });
});
