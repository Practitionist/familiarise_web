/**
 * @vitest-environment node
 */

/**
 * The operator Appointments day range and tabs: `from` and `to` are India
 * days on the session's start, a day that is not a date is a 400, and each tab
 * filters, shows and orders by one session predicate.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockCount = vi.hoisted(() => vi.fn(async (_args: unknown) => 0));
const mockFindMany = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<unknown[]> => []),
);
const mockGroupBy = vi.hoisted(() =>
  vi.fn(async (_args: unknown): Promise<unknown[]> => []),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findMany: (args: unknown) => mockFindMany(args),
      count: (args: unknown) => mockCount(args),
    },
    appointmentOccurrence: {
      groupBy: (args: unknown) => mockGroupBy(args),
    },
    user: { findMany: async () => [] },
  },
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: "STAFF" } },
  }),
}));

import { NextRequest } from "next/server";
import { GET } from "../../app/api/staff/appointments/route";
import { getStaffAppointments } from "../../lib/data/staff-appointments";

beforeEach(() => {
  vi.clearAllMocks();
  mockFindMany.mockResolvedValue([]);
  mockGroupBy.mockResolvedValue([]);
});

type SessionRead = {
  where: { AND: [Record<string, unknown>, { appointment: unknown }] };
  orderBy: unknown[];
};
/** The sessions the list's page was read from, and the bookings they belong to. */
const sessionRead = () => mockGroupBy.mock.calls[0][0] as SessionRead;
const shownSessions = () => sessionRead().where.AND[0];
/** The bookings each tab count covers, in tab order: Upcoming, Today, Past, Cancelled, All. */
const countWhere = (call: number) =>
  (mockCount.mock.calls[call][0] as { where: { AND: unknown[] } }).where;

// India is UTC+05:30, so an India day starts at 18:30 UTC the day before.
const NOV_1 = new Date("2026-10-31T18:30:00.000Z");
const DEC_1 = new Date("2026-11-30T18:30:00.000Z");

it("reads from and to as India days, both inclusive, in one startsAt filter", async () => {
  await getStaffAppointments({
    scope: { kind: "all" },
    from: "2026-11-01",
    to: "2026-11-30",
  });
  expect(shownSessions()).toEqual({ startsAt: { gte: NOV_1, lt: DEC_1 } });
  // The All tab lists only bookings with a session inside the range.
  expect(countWhere(4).AND).toContainEqual({
    occurrences: { some: { startsAt: { gte: NOV_1, lt: DEC_1 } } },
  });
});

it("carries only the lower bound when only from is given", async () => {
  await getStaffAppointments({ scope: { kind: "all" }, from: "2026-11-01" });
  expect(shownSessions()).toEqual({ startsAt: { gte: NOV_1 } });
});

it.each(["garbage", "2026-02-30", "2026-11-01T00:00:00Z"])(
  "answers 400 INVALID_QUERY for the day %s without querying",
  async (day) => {
    const res = await GET(
      new NextRequest(`http://localhost/api/staff/appointments?from=${day}`),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_QUERY" });
    expect(mockGroupBy).not.toHaveBeenCalled();
    expect(mockCount).not.toHaveBeenCalled();
  },
);

it("treats an empty day as absent, not as an invalid one", async () => {
  const res = await GET(
    new NextRequest("http://localhost/api/staff/appointments?from=&to="),
  );
  expect(res.status).toBe(200);
  expect(shownSessions()).toEqual({});
});

it("shows each row the session it was listed and ordered by", async () => {
  mockGroupBy.mockResolvedValue([{ appointmentId: "a1" }]);
  await getStaffAppointments({
    scope: { kind: "all" },
    tab: "today",
    from: "2026-11-18",
    to: "2026-11-18",
  });
  const rows = mockFindMany.mock.calls.at(-1)?.[0] as {
    where: unknown;
    select: { occurrences: { where: unknown; take: number; orderBy: unknown } };
  };
  expect(rows.where).toEqual({ id: { in: ["a1"] } });
  expect(rows.select.occurrences.take).toBe(1);
  expect(rows.select.occurrences.where).toEqual(shownSessions());
  // The id settles two sessions at one instant.
  expect(rows.select.occurrences.orderBy).toEqual([
    { startsAt: "asc" },
    { id: "asc" },
  ]);
  expect(sessionRead().orderBy).toEqual([
    { _min: { startsAt: "asc" } },
    { appointmentId: "asc" },
  ]);
});

it("orders by the tab's own direction unless the request names one", async () => {
  await getStaffAppointments({ scope: { kind: "all" }, tab: "past" });
  expect(sessionRead().orderBy).toEqual([
    { _max: { startsAt: "desc" } },
    { appointmentId: "asc" },
  ]);
  mockGroupBy.mockClear();
  const res = await GET(
    new NextRequest(
      "http://localhost/api/staff/appointments?tab=upcoming&sort=desc",
    ),
  );
  expect(res.status).toBe(200);
  expect(sessionRead().orderBy).toEqual([
    { _min: { startsAt: "desc" } },
    { appointmentId: "asc" },
  ]);
});

describe("the Upcoming tab reads only standing sessions still to end", () => {
  // A class whose Nov 18 session was cancelled, with its make-up on Nov 25.
  const nov18 = {
    gte: new Date("2026-11-17T18:30:00.000Z"),
    lt: new Date("2026-11-18T18:30:00.000Z"),
  };
  const now = new Date("2026-11-17T12:00:00Z");
  beforeEach(() => vi.useFakeTimers({ now, toNotFake: ["nextTick"] }));
  afterEach(() => vi.useRealTimers());

  const lapsedMove = (extra: object = {}) => ({
    rescheduleRequests: {
      some: {
        status: { in: ["PENDING_REVIEW"] },
        expiresAt: { lte: now },
        ...extra,
      },
    },
  });
  // Live, or released by a move whose deadline has passed (reads restore it).
  const standing = {
    OR: [
      {
        deletedAt: null,
        completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
      },
      {
        isTentative: true,
        completionStatus: "RESCHEDULED",
        deletedAt: null,
        appointment: lapsedMove(),
      },
    ],
  };
  const stillToEnd = { endsAt: { gte: now } };

  it("matches, shows and counts a range only by its standing sessions", async () => {
    await getStaffAppointments({
      scope: { kind: "all" },
      tab: "upcoming",
      from: "2026-11-18",
      to: "2026-11-18",
    });
    const upcoming = { AND: [{ startsAt: nov18 }, standing, stillToEnd] };
    expect(shownSessions()).toEqual(upcoming);
    expect(countWhere(0).AND).toContainEqual({
      occurrences: { some: upcoming },
    });
    // Cancelled and All read the range alone, so a cancelled booking still lists.
    expect(countWhere(3).AND).toContainEqual({
      occurrences: { some: { startsAt: nov18 } },
    });
    expect(countWhere(4).AND).toContainEqual({
      occurrences: { some: { startsAt: nov18 } },
    });
  });

  it("without a day range, lists and counts only bookings with a standing session ahead", async () => {
    await getStaffAppointments({ scope: { kind: "all" }, tab: "upcoming" });
    const upcoming = { AND: [standing, stillToEnd] };
    expect(shownSessions()).toEqual(upcoming);
    expect(countWhere(0).AND).toContainEqual({
      occurrences: { some: upcoming },
    });
    expect(JSON.stringify(countWhere(4))).not.toContain("occurrences");
  });

  it("lists and counts a consultation or plan a lapsed move left PENDING", async () => {
    await getStaffAppointments({ scope: { kind: "all" }, tab: "upcoming" });
    const restoredToApproved = {
      AND: [
        {
          OR: [
            { consultationId: { not: null } },
            { mentorshipId: { not: null } },
          ],
        },
        lapsedMove({ originStatus: "APPROVED" }),
      ],
    };
    const scheduled = countWhere(0).AND.at(-1) as { OR: unknown[] };
    expect(scheduled.OR).toContainEqual(restoredToApproved);
    expect(sessionRead().where.AND[1].appointment).toEqual(countWhere(0));
  });

  it("Today reads the India day's held sessions, and Past only bookings with nothing ahead", async () => {
    await getStaffAppointments({ scope: { kind: "all" }, tab: "past" });
    const held = {
      deletedAt: null,
      completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
      isTentative: false,
    };
    expect(countWhere(1).AND).toContainEqual({
      occurrences: {
        some: {
          AND: [
            held,
            {
              startsAt: {
                gte: new Date("2026-11-16T18:30:00.000Z"),
                lt: new Date("2026-11-17T18:30:00.000Z"),
              },
            },
          ],
        },
      },
    });
    const ended = { AND: [held, { endsAt: { lt: now } }] };
    expect(shownSessions()).toEqual(ended);
    expect(countWhere(2).AND).toEqual(
      expect.arrayContaining([
        { deletedAt: null },
        { occurrences: { some: ended } },
        { occurrences: { none: { AND: [standing, stillToEnd] } } },
      ]),
    );
  });
});
