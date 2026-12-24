/**
 * @vitest-environment node
 */

/**
 * A host's class counts its sessions against the plan's total, on the list
 * row and on the details header: 25 saved of 36 reads "25 of 36 scheduled",
 * never "0/25 sessions".
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import {
  classProgress,
  groupProgressLabel,
  hostClassCountLine,
} from "@/lib/appointments/class-progress";
import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import type { TAppointmentWithSeats } from "@/types/appointment";

const NOW = new Date("2027-04-01T00:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function session(index: number, over: Record<string, unknown> = {}) {
  const startsAt = new Date(NOW.getTime() + (index + 1) * DAY);
  return {
    id: `occ-${index}`,
    appointmentId: "appt-class",
    ordinal: index + 1,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative: false,
    completionStatus: "SCHEDULED",
    deletedAt: null,
    meeting: null,
    ...over,
  };
}

function classBooking(
  occurrences: ReturnType<typeof session>[],
  over: {
    status?: string;
    schedulingPeriodEndsAt?: Date | null;
    /** Live buyer seats: the list's count and the detail's roster. */
    liveSeats?: number;
  } = {},
) {
  const liveSeats = over.liveSeats ?? 0;
  return {
    _count: { participants: liveSeats },
    id: "appt-class",
    appointmentType: "CLASS",
    organizationId: null,
    classId: "class-1",
    consultation: null,
    mentorship: null,
    webinar: null,
    trial: null,
    payments: [],
    participants: Array.from({ length: liveSeats }, (_, i) => ({
      userId: `learner-${i}`,
      role: "LEARNER",
      status: "CONFIRMED",
    })),
    occurrences,
    class: {
      id: "class-1",
      status: over.status ?? "DRAFT",
      schedulingPeriodEndsAt: over.schedulingPeriodEndsAt ?? null,
      classPlan: {
        id: "plan-1",
        title: "Thirty-six sessions",
        totalSessions: 36,
        expertProfileId: "cp-host",
        expertProfile: { id: "cp-host", user: { name: "Host", image: null } },
        collaborators: [],
      },
    },
  };
}

const saved = (count: number) =>
  Array.from({ length: count }, (_, i) => session(i));

describe("classProgress", () => {
  it("counts live confirmed sessions against the plan's total", () => {
    expect(classProgress(saved(25), 36)).toEqual({
      total: 36,
      scheduled: 25,
      toPlace: 11,
    });
  });

  it("leaves out a tentative placeholder, a cancelled and a tombstoned session", () => {
    const rows = [
      ...saved(3),
      session(3, { isTentative: true }),
      session(4, { completionStatus: "CANCELLED" }),
      session(5, { deletedAt: NOW }),
    ];
    expect(classProgress(rows, 6)).toEqual({
      total: 6,
      scheduled: 3,
      toPlace: 3,
    });
  });

  it("never owes a negative count when sessions were added beyond the plan", () => {
    expect(classProgress(saved(5), 4)).toEqual({
      total: 5,
      scheduled: 5,
      toPlace: 0,
    });
  });
});

describe("the labels", () => {
  it("a partly scheduled class says how many of the plan have a time", () => {
    expect(groupProgressLabel({ total: 36, completed: 0, scheduled: 25 })).toBe(
      "25 of 36 scheduled · 11 left",
    );
    expect(hostClassCountLine({ total: 36, completed: 0, scheduled: 25 })).toBe(
      "25 of 36 sessions scheduled",
    );
  });

  it("a whole class, and a plan with no scheduled count, read done over total", () => {
    expect(groupProgressLabel({ total: 36, completed: 4, scheduled: 36 })).toBe(
      "4/36 sessions",
    );
    expect(groupProgressLabel({ total: 4, completed: 2 })).toBe("2/4 sessions");
    expect(hostClassCountLine({ total: 36, completed: 4, scheduled: 36 })).toBe(
      "36 of 36 sessions scheduled · 4 completed",
    );
  });
});

describe("a host's partly scheduled class", () => {
  it("the list row counts against the plan's 36", () => {
    const [vm] = mapConsultantAppointments(
      {
        appointments: [
          classBooking(saved(25)) as unknown as TAppointmentWithSeats,
        ],
        consultantId: "cp-host",
      },
      NOW,
    );
    expect(vm.group).toEqual({ total: 36, completed: 0, scheduled: 25 });
  });

  it("the details page counts against the plan's 36 for the host, and leaves the learner's count alone", () => {
    const detail = {
      appointment: classBooking(saved(25)),
    } as unknown as TAppointmentDetail;
    expect(
      mapAppointmentDetail(detail, "consultant", NOW, "cp-host").vm.group,
    ).toEqual({ total: 36, completed: 0, scheduled: 25 });
    expect(mapAppointmentDetail(detail, "consultee", NOW).vm.group).toEqual({
      total: 25,
      completed: 0,
    });
  });
});

describe("a class that can take no more sessions counts the sessions it has", () => {
  // Four planned, one cancelled by the host: three live sessions.
  const threeLive = [
    ...saved(3),
    session(3, { completionStatus: "CANCELLED" }),
  ];
  const groupsOf = (over: Parameters<typeof classBooking>[1]) => {
    const booking = classBooking(threeLive, over);
    booking.class.classPlan.totalSessions = 4;
    const [row] = mapConsultantAppointments(
      {
        appointments: [booking as unknown as TAppointmentWithSeats],
        consultantId: "cp-host",
      },
      NOW,
    );
    const detail = { appointment: booking } as unknown as TAppointmentDetail;
    return {
      row: row.group,
      detail: mapAppointmentDetail(detail, "consultant", NOW, "cp-host").vm
        .group,
    };
  };
  const LIVE_COUNT = { total: 3, completed: 0 };

  it.each([
    ["sold", { status: "SCHEDULED", liveSeats: 1 }],
    ["completed", { status: "COMPLETED" }],
    ["cancelled", { status: "CANCELLED" }],
    [
      "past its dates",
      {
        status: "SCHEDULED",
        schedulingPeriodEndsAt: new Date(NOW.getTime() - DAY),
      },
    ],
  ])("%s: the row and the details read 3, not 3 of the plan's 4", (_, over) => {
    expect(groupsOf(over)).toEqual({ row: LIVE_COUNT, detail: LIVE_COUNT });
  });

  it("unsold, live and inside its dates: both still count against the plan", () => {
    const AGAINST_PLAN = { total: 4, completed: 0, scheduled: 3 };
    expect(
      groupsOf({
        status: "SCHEDULED",
        schedulingPeriodEndsAt: new Date(NOW.getTime() + 60 * DAY),
      }),
    ).toEqual({ row: AGAINST_PLAN, detail: AGAINST_PLAN });
  });

  it("a viewer who is not shown the whole roster gets the live count", () => {
    const detail = {
      rosterVisible: false,
      appointment: classBooking(threeLive, { status: "SCHEDULED" }),
    } as unknown as TAppointmentDetail;
    expect(
      mapAppointmentDetail(detail, "consultant", NOW, "cp-host").vm.group,
    ).toEqual(LIVE_COUNT);
  });
});
