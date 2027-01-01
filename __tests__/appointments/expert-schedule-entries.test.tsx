/**
 * The schedule entries on an expert's booking, as the appointments list and the
 * booking page both get them from the expert adapter: which entry a kind
 * and state is offered, and where it leads.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import {
  BOOKING as APPT,
  EXPERT_SESSION,
  QueryWrapper,
  bookingRow as vm,
  expertWorld,
  sessionRow as row,
} from "../fixtures/expert-adapter-world";
import type {
  AppointmentVM,
  OccurrenceLike,
} from "../../lib/appointments/view-model";
import type { TAppointmentDetail } from "../../lib/data/appointment-detail";
import { mapAppointmentDetail } from "../../lib/appointments/map-detail";
import { useExpertAppointmentsAdapter } from "../../app/dashboard/expert/[expertId]/(features)/appointments/ExpertAppointmentsAdapter";

const mockPush = expertWorld.push;

const overflow = (row: AppointmentVM) =>
  renderHook(() => useExpertAppointmentsAdapter("ca-expert"), {
    wrapper: QueryWrapper,
  }).result.current.overflowItems(row);
const keys = (items: { key: string }[]) => items.map((item) => item.key);

beforeEach(() => {
  vi.clearAllMocks();
  expertWorld.session = EXPERT_SESSION;
});

describe("Timings on a trial", () => {
  it("is not offered while a paid trial's time is held awaiting payment", () => {
    const items = overflow(
      vm("TRIAL", [row(72, "SCHEDULED", true)], {
        status: "AWAITING_PAYMENT",
        bucket: "inRequests",
        needsActionReason: "PAY_NOW",
        trialId: "trial-1",
      }),
    );
    expect(keys(items)).not.toContain("timings");
  });
});

describe("a webinar its host missed", () => {
  const missed = (confirmedHoursAgo: number, over = {}) => ({
    ...row(-60, "VOIDED"),
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt: new Date(Date.now() - confirmedHoursAgo * 3_600_000),
    ...over,
  });
  const labels = (rows: OccurrenceLike[], over: Partial<AppointmentVM> = {}) =>
    overflow(
      vm("WEBINAR", rows, { status: "SCHEDULED", bucket: "past", ...over }),
    ).map((item) => item.label);

  it("offers its host a new date for 3 days, once", () => {
    expect(labels([missed(71)])).toContain("Set a new date");
    expect(labels([missed(73)])).not.toContain("Set a new date");
    expect(
      labels([missed(100, { completionStatus: "CANCELLED" }), missed(1)]),
    ).not.toContain("Set a new date");
    expect(labels([missed(1)], { collaboratorRole: "CO_HOST" })).not.toContain(
      "Set a new date",
    );
  });

  it("moves like any other webinar once the new date is set", () => {
    const after = [missed(1, { completionStatus: "CANCELLED" })];
    const again = vm("WEBINAR", [...after, row(72, "SCHEDULED")], {
      status: "SCHEDULED",
      bucket: "upcoming",
    });
    again.raw.liveSeats = 2;
    const shown = overflow(again).map((item) => item.label);
    expect(shown).toContain("Move");
    expect(shown).not.toContain("Set a new date");
  });
});

/** A published class as the booking page's read returns it to its host. */
function classDetail(seats: Array<{ role: string }>): TAppointmentDetail {
  return {
    rosterVisible: true,
    appointment: {
      id: APPT,
      appointmentType: "CLASS",
      classId: "class-1",
      payments: [],
      participants: seats.map((seat, i) => ({
        userId: `u-${i}`,
        role: seat.role,
        status: "CONFIRMED",
        user: { id: `u-${i}`, name: `Person ${i}`, image: null },
      })),
      occurrences: [row(72, "SCHEDULED"), row(240, "SCHEDULED")],
      class: {
        id: "class-1",
        status: "SCHEDULED",
        classPlan: {
          id: "plan-1",
          title: "System design cohort",
          expertProfileId: "ca-expert",
          expertProfile: {
            id: "ca-expert",
            user: { name: "Aarav", image: null },
          },
        },
      },
    },
  } as unknown as TAppointmentDetail;
}

describe("Timings on a class, from the booking page's own row", () => {
  const detailRow = (seats: Array<{ role: string }>) =>
    mapAppointmentDetail(classDetail(seats), "expert", new Date(), "ca-expert")
      .vm;

  it("carries the live buyer seats, never the host's own row", () => {
    expect(
      detailRow([{ role: "EXPERT" }, { role: "LEARNER" }, { role: "LEARNER" }])
        .raw.liveSeats,
    ).toBe(2);
    expect(detailRow([{ role: "EXPERT" }]).raw.liveSeats).toBe(0);
  });

  it("is not offered once a seat is sold", () => {
    expect(
      keys(overflow(detailRow([{ role: "EXPERT" }, { role: "LEARNER" }]))),
    ).not.toContain("timings");
  });

  it("is offered while nobody has bought", () => {
    expect(keys(overflow(detailRow([{ role: "EXPERT" }])))).toContain(
      "timings",
    );
  });
});

describe("a class's safe scheduling step, ahead of anything that ends it", () => {
  const partly = { total: 36, completed: 0, scheduled: 25 };

  it("names what is left to plan on a partly scheduled class", () => {
    const items = overflow(
      vm("CLASS", [row(72, "SCHEDULED")], {
        status: "SCHEDULED",
        group: partly,
      }),
    );
    expect(items[0]).toMatchObject({
      key: "timings",
      label: "Set times",
    });
  });

  it("offers a sold class's move, which lives on its own page, before Cancel", () => {
    const target = vm("CLASS", [row(72, "SCHEDULED")], {
      status: "SCHEDULED",
    });
    target.raw.liveSeats = 2;
    const items = overflow(target);
    expect(items.find((i) => i.key === "series-move")).toMatchObject({
      label: "Move",
      href: `/dashboard/expert/ca-expert/appointments/${APPT}`,
    });
    expect(items[items.length - 1].destructive).toBe(true);
  });
});

describe("where Timings leads", () => {
  const REQUEST = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
  const timings = (target: AppointmentVM) => {
    const item = overflow(target).find((i) => i.key === "timings");
    item?.onClick();
    return { href: item?.href, pushed: mockPush.mock.calls[0]?.[0] };
  };

  it("a requested consultation goes to the allocate page", () => {
    const href = `/dashboard/expert/ca-expert/requests/${REQUEST}/allocate?type=consultation`;
    expect(
      timings(
        vm(
          "CONSULTATION",
          [row(72, "SCHEDULED", true)],
          { status: "PENDING", bucket: "inRequests" },
          { consultationId: REQUEST },
        ),
      ),
    ).toEqual({ href, pushed: href });
  });

  // A plan just paid for is stored PENDING until its first session is placed.
  it.each(["APPROVED", "PENDING"])(
    "a paid %s mentorship with nothing placed goes to the allocate page",
    (status) => {
      const href = `/dashboard/expert/ca-expert/requests/${REQUEST}/allocate?type=mentorship`;
      expect(
        timings(
          vm(
            "MENTORSHIP",
            [],
            {
              status,
              paid: true,
              bucket: "needsAction",
              needsActionReason: "AWAITING_SCHEDULING",
            },
            { mentorshipId: REQUEST },
          ),
        ),
      ).toEqual({ href, pushed: href });
    },
  );

  it("an unsold class keeps the timings page", () => {
    const href = `/dashboard/expert/ca-expert/appointments/${APPT}/timings`;
    expect(
      timings(vm("CLASS", [row(72, "SCHEDULED")], { status: "SCHEDULED" })),
    ).toEqual({ href, pushed: href });
  });

  it("is not offered on a consultation whose request id the row does not carry", () => {
    expect(
      keys(
        overflow(
          vm("CONSULTATION", [row(72, "SCHEDULED", true)], {
            status: "PENDING",
            bucket: "inRequests",
          }),
        ),
      ),
    ).not.toContain("timings");
  });
});

describe("Set times on a mentorship", () => {
  const PLAN = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
  const allocatePage = `/dashboard/expert/ca-expert/requests/${PLAN}/allocate?type=mentorship`;
  /** An approved plan with one confirmed session ahead and room in its open plan week. */
  const plan = (
    overrides: Partial<AppointmentVM> = {},
    rows: OccurrenceLike[] = [row(72, "SCHEDULED")],
  ) =>
    vm(
      "MENTORSHIP",
      rows,
      { sessionsToPlace: 2, ...overrides },
      {
        mentorshipId: PLAN,
      },
    );
  const entry = (target: AppointmentVM) =>
    overflow(target).find((i) => i.key === "place-remaining");

  it("leads to the plan's allocate page while a session is still upcoming", () => {
    const item = entry(plan());
    expect(item).toMatchObject({
      label: "Set times",
      href: allocatePage,
    });
    item?.onClick();
    expect(mockPush).toHaveBeenCalledWith(allocatePage);
  });

  it("sits beside Reschedule, which still moves the session that has a time", () => {
    expect(keys(overflow(plan()))).toEqual(
      expect.arrayContaining(["reschedule", "place-remaining"]),
    );
    expect(keys(overflow(plan()))).not.toContain("timings");
  });

  it("is offered on a row filed under Past", () => {
    expect(entry(plan({ bucket: "past" }, []))).toBeDefined();
  });

  it.each([
    ["the open plan week has no room", { sessionsToPlace: 0 }],
    ["the row carries no count", { sessionsToPlace: undefined }],
    ["the request is not approved yet", { status: "PENDING" }],
    ["the plan has ended", { status: "COMPLETED", bucket: "past" as const }],
    ["the row is filed under Cancelled", { bucket: "cancelled" as const }],
    ["another expert owns the plan", { expertProfileId: "ca-other" }],
  ])("is not offered when %s", (_, overrides) => {
    expect(entry(plan(overrides))).toBeUndefined();
  });

  it("is not offered beside Timings, which already leads to the allocate page", () => {
    const items = overflow(
      plan({ bucket: "needsAction", needsActionReason: "TENTATIVE" }, [
        row(72, "SCHEDULED", true),
      ]),
    );
    expect(keys(items)).toContain("timings");
    expect(keys(items)).not.toContain("place-remaining");
  });

  it("is not offered beside Set times", () => {
    const items = overflow(
      plan(
        { bucket: "needsAction", needsActionReason: "NEEDS_RESCHEDULING" },
        [],
      ),
    );
    expect(keys(items)).toContain("new-time");
    expect(keys(items)).not.toContain("place-remaining");
  });

  it("is not offered to staff looking at the expert's dashboard", () => {
    expertWorld.session = { id: "u-staff", role: "STAFF" };
    expect(entry(plan())).toBeUndefined();
  });

  it("is not offered on a consultation", () => {
    expect(
      overflow(
        vm(
          "CONSULTATION",
          [row(72, "SCHEDULED")],
          { sessionsToPlace: 2 },
          { consultationId: PLAN },
        ),
      ).find((i) => i.key === "place-remaining"),
    ).toBeUndefined();
  });
});

describe("Set times on a group event with no session", () => {
  const primary = (row: AppointmentVM) =>
    renderHook(() => useExpertAppointmentsAdapter("ca-expert"), {
      wrapper: QueryWrapper,
    }).result.current.primaryAction(row);

  it("leads a published class that has a booking but no times to its timings", () => {
    const action = primary(
      vm("CLASS", [], {
        status: "SCHEDULED",
        needsActionReason: "AWAITING_SCHEDULING",
      }),
    );
    expect(action).toMatchObject({
      kind: "schedule",
      label: "Set times",
      href: `/dashboard/expert/ca-expert/appointments/${APPT}/timings`,
    });
  });

  it("leaves a mentorship waiting for its sessions to its own actions", () => {
    const action = primary(
      vm("MENTORSHIP", [], { needsActionReason: "AWAITING_SCHEDULING" }),
    );
    expect(action.kind).not.toBe("schedule");
  });
});

describe("a move is shown, or greyed with its reason, and never hidden", () => {
  const sold = (kind: "WEBINAR" | "CLASS", hoursOut: number, seats = 2) => {
    const target = vm(kind, [row(hoursOut, "SCHEDULED")], {
      status: "SCHEDULED",
    });
    target.raw.liveSeats = seats;
    return overflow(target);
  };
  const byKey = (items: { key: string }[], key: string) =>
    items.find((item) => item.key === key);

  it.each([
    ["WEBINAR", "retime"],
    ["CLASS", "series-move"],
  ] as const)("a sold %s has Move while there is time", (kind, key) => {
    const item = byKey(sold(kind, 72), key);
    expect(item).toMatchObject({ label: "Move" });
    expect(item).not.toHaveProperty("disabled", true);
  });

  it.each([
    ["WEBINAR", "retime", "Starts in less than 24 hours. Cancel it instead."],
    [
      "CLASS",
      "series-move",
      "Every session left starts in less than 24 hours. Cancel one and schedule a make-up instead.",
    ],
  ] as const)("a sold %s inside 24 hours says why not", (kind, key, reason) => {
    expect(byKey(sold(kind, 5), key)).toMatchObject({
      label: "Move",
      disabled: true,
      blockedBecause: reason,
    });
  });

  it("a trial inside 24 hours says why not", () => {
    const trial = vm("TRIAL", [row(5, "SCHEDULED")], { status: "SCHEDULED" });
    trial.raw.source = { id: "t-1", appointment: trial.raw.appointment };
    expect(byKey(overflow(trial), "reschedule")).toMatchObject({
      label: "Reschedule",
      disabled: true,
      blockedBecause: "Starts in less than 24 hours. Cancel it instead.",
    });
  });

  it("an unsold webinar has one door", () => {
    const items = sold("WEBINAR", 72, 0);
    expect(byKey(items, "timings")).toMatchObject({ label: "Set times" });
    expect(byKey(items, "retime")).toBeUndefined();
  });

  it("offers no move once nothing is ahead", () => {
    expect(byKey(sold("WEBINAR", -5), "retime")).toBeUndefined();
  });
});

describe("a group event that lost every session", () => {
  it("opens its times, not support, while nobody has bought", () => {
    const target = vm("CLASS", [], {
      status: "SCHEDULED",
      bucket: "needsAction",
      needsActionReason: "NEEDS_RESCHEDULING",
    });
    const adapter = renderHook(
      () => useExpertAppointmentsAdapter("ca-expert"),
      { wrapper: QueryWrapper },
    ).result.current;
    expect(adapter.primaryAction(target)).toMatchObject({
      label: "Set times",
      href: `/dashboard/expert/ca-expert/appointments/${APPT}/timings`,
    });
    expect(adapter.overflowItems(target).map((i) => i.label)).not.toContain(
      "Contact support",
    );
  });
});
