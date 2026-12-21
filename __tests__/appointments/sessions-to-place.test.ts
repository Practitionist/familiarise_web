/**
 * `sessionsToPlace` on a mentorship row: what the allocate page would place
 * now, so the list and the booking page offer "Schedule remaining sessions"
 * only where that page takes it.
 */
import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import type { TAppointmentWithSeats } from "@/types/appointment";

// Wednesday 7 October 2026, 11:30 in the plan's zone; plan week 1 began on Monday 5 October.
const NOW = new Date("2026-10-07T06:00:00Z");
const PLAN_START = new Date("2026-10-05T04:30:00Z");
const PLAN_END = new Date("2026-11-01T18:30:00Z");
const HOUR = 3_600_000;

type Session = {
  at: string;
  status?: string;
  tentative?: boolean;
};

/** Two sessions a week for four weeks, sold as eight sessions. */
function mentorshipRow(
  sessions: Session[],
  over: {
    sessionsTotal?: number;
    planEndsAt?: Date;
    rescheduleRequests?: unknown[];
  } = {},
) {
  return {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    mentorshipId: "sub-1",
    organizationId: null,
    payments: [],
    participants: [],
    rescheduleRequests: over.rescheduleRequests ?? [],
    occurrences: sessions.map((s, i) => ({
      id: `occ-${i}`,
      appointmentId: "appt-1",
      startsAt: new Date(s.at),
      endsAt: new Date(new Date(s.at).getTime() + HOUR),
      isTentative: s.tentative ?? false,
      completionStatus: s.status ?? "SCHEDULED",
      deletedAt: null,
      meeting: null,
    })),
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: PLAN_START,
      schedulingTimezone: "Asia/Kolkata",
      planEndsAt: over.planEndsAt ?? PLAN_END,
      sessionsTotal: over.sessionsTotal ?? 8,
      sessionsPerWeek: 2,
      sessionsRefunded: 0,
      mentorshipPlan: {
        id: "plan-1",
        title: "Mentorship",
        sessionsPerWeek: 2,
        durationInMonths: 1,
        totalSessions: 8,
        expertProfile: {
          id: "cp-1",
          userId: "u-expert",
          user: { id: "u-expert", name: "Ethan", image: null },
        },
      },
      requestedBy: {
        id: "ce-1",
        userId: "u-learner",
        user: { id: "u-learner", name: "Rachel", image: null },
      },
    },
  };
}

const listRow = (...args: Parameters<typeof mentorshipRow>) =>
  mapConsultantAppointments(
    {
      appointments: [
        mentorshipRow(...args) as unknown as TAppointmentWithSeats,
      ],
      consultantId: "cp-1",
    },
    NOW,
  )[0];

const detailRow = (...args: Parameters<typeof mentorshipRow>) =>
  mapAppointmentDetail(
    { appointment: mentorshipRow(...args) } as unknown as TAppointmentDetail,
    "consultant",
    NOW,
    "cp-1",
  ).vm;

const THIS_WEEK_1 = { at: "2026-10-08T05:30:00Z" };
const THIS_WEEK_2 = { at: "2026-10-09T05:30:00Z" };
const NEXT_WEEK_1 = { at: "2026-10-13T05:30:00Z" };
const NEXT_WEEK_2 = { at: "2026-10-14T05:30:00Z" };
const HELD_YESTERDAY = { at: "2026-10-06T05:30:00Z", status: "COMPLETED" };

describe.each([
  ["the appointments list", listRow],
  ["the booking page", detailRow],
])("sessionsToPlace on %s", (_, rowOf) => {
  it("is what this week still takes while it is placed short", () => {
    const vm = rowOf([THIS_WEEK_1]);
    expect(vm.sessionsToPlace).toBe(1);
    expect(vm.bucket).toBe("upcoming");
  });

  it("is next week's batch once this week is full", () => {
    expect(rowOf([THIS_WEEK_1, THIS_WEEK_2]).sessionsToPlace).toBe(2);
  });

  it("is zero once this week and the next are both full", () => {
    expect(
      rowOf([THIS_WEEK_1, THIS_WEEK_2, NEXT_WEEK_1, NEXT_WEEK_2])
        .sessionsToPlace,
    ).toBe(0);
  });

  it("stays set on a row filed under Past because every placed session is over", () => {
    const vm = rowOf([HELD_YESTERDAY]);
    expect(vm.bucket).toBe("past");
    expect(vm.sessionsToPlace).toBe(1);
  });

  it("is zero once every sold session has a time", () => {
    expect(
      rowOf([THIS_WEEK_1, THIS_WEEK_2], { sessionsTotal: 2 }).sessionsToPlace,
    ).toBe(0);
  });

  it("is zero once the plan has ended", () => {
    expect(
      rowOf([HELD_YESTERDAY], { planEndsAt: new Date("2026-10-07T00:00:00Z") })
        .sessionsToPlace,
    ).toBe(0);
  });

  it("is zero while a released session waits for its new time", () => {
    expect(
      rowOf([
        THIS_WEEK_1,
        { ...THIS_WEEK_2, status: "RESCHEDULED", tentative: true },
      ]).sessionsToPlace,
    ).toBe(0);
  });
});

it("is zero on a list row whose lapsed move the sweep has not restored yet", () => {
  // The list reads the move as restored; the allocate page still reads the stored release.
  const vm = listRow(
    [THIS_WEEK_1, { ...THIS_WEEK_2, status: "RESCHEDULED", tentative: true }],
    {
      rescheduleRequests: [
        {
          id: "move-1",
          status: "PENDING_REVIEW",
          expiresAt: new Date(NOW.getTime() - HOUR),
          originStatus: "APPROVED",
          initiatorRole: "EXPERT",
          initiatedById: "u-expert",
          proposedTimes: [],
        },
      ],
    },
  );
  expect(vm.reschedule).toBeNull();
  expect(vm.sessionsToPlace).toBe(0);
});

it("is absent on a row that is not a mentorship", () => {
  const [vm] = mapConsultantAppointments(
    {
      appointments: [
        {
          id: "appt-2",
          appointmentType: "CONSULTATION",
          consultationId: "c-1",
          payments: [],
          occurrences: [],
          consultation: {
            status: "APPROVED",
            consultationPlan: { title: "Career chat" },
            requestedBy: { user: { name: "Rachel", image: null } },
          },
        } as unknown as TAppointmentWithSeats,
      ],
      consultantId: "cp-1",
    },
    NOW,
  );
  expect(vm.sessionsToPlace).toBeUndefined();
});
