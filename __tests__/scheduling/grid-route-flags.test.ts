/**
 * @vitest-environment node
 */

/**
 * The availability grid route: a soft-deleted expert publishes nothing
 * (and is never 304'd into a stale grid), cells inside the booking lead time
 * carry `tooSoon`, the mentorship quota overlay is authorized, painted
 * and folded into the ETag, and only the host's own move frees the event's sessions.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import "../fixtures/availability-grid-edges";
import { readFileSync } from "node:fs";
import path from "node:path";

import { NextRequest } from "next/server";
import { ownSeatWhere } from "@/lib/booking/seat-clash";
import { GET } from "../../app/api/scheduling/availability-with-allocation/[expertId]/route";
import prisma from "@/lib/prisma";
import type { Tx } from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { findWindowOutsideCohostHours } from "@/lib/collaborators/availability";
import {
  atomIndex,
  singleSessionOptions,
} from "@/lib/scheduling/single-session-options";

const EXPERT_ID = "0193a8b2-5c4e-7abc-8def-00000000c0de";
const URL_BASE = `https://x.test/api/scheduling/availability-with-allocation/${EXPERT_ID}`;
const NOW = new Date("2026-09-07T09:50:00.000Z");
const HALF_HOUR = 30 * 60 * 1000;

const mockedMarker = prisma.$queryRaw as unknown as Mock;
const mockedProfile = prisma.expertProfile.findUnique as Mock;
const mockedAppointments = prisma.appointment.findMany as Mock;
const mockedMentorship = prisma.mentorship.findFirst as Mock;
const mockedMembership = prisma.orgMembership.findFirst as Mock;
const mockedOccurrenceStats = prisma.appointmentOccurrence.aggregate as Mock;
const mockedOccurrences = prisma.appointmentOccurrence.findMany as Mock;
const mockedSession = getSession as Mock;

type Cell = {
  startsAt: string;
  endsAt: string;
  bookingStatus: string;
  tooSoon?: boolean;
  limitReached?: boolean;
};

function marker(overrides: Record<string, Date | number | null> = {}) {
  return [
    {
      profileUpdatedAt: new Date("2026-09-01T10:00:00.000Z"),
      expertDeletedAt: null,
      availabilityUpdatedAt: new Date("2026-09-01T11:00:00.000Z"),
      availabilityRowCount: 1,
      paymentsUpdatedAt: null,
      slotsUpdatedAt: null,
      slotRowCount: 0,
      collaboratorsUpdatedAt: null,
      requestsUpdatedAt: null,
      nextHoldExpiry: null,
      ...overrides,
    },
  ];
}

function request(query: string, ifNoneMatch?: string) {
  return new NextRequest(`${URL_BASE}?${query}`, {
    headers: ifNoneMatch ? { "If-None-Match": ifNoneMatch } : undefined,
  });
}

const DAY_QUERY =
  "startDateInUtc=2026-09-07T00:00:00.000Z&endDateInUtc=2026-09-08T00:00:00.000Z&timezone=UTC";
const params = Promise.resolve({ expertId: EXPERT_ID });

const cellsOf = async (res: Response): Promise<Cell[]> => {
  const body = (await res.json()) as { data: Record<string, Cell[]> };
  return Object.values(body.data).flat();
};

beforeEach(() => {
  vi.clearAllMocks();
  // Only Date is faked: the request/response plumbing keeps real timers.
  vi.useFakeTimers({
    now: NOW,
    toNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
  mockedMarker.mockResolvedValue(marker());
  mockedProfile.mockResolvedValue({
    id: EXPERT_ID,
    userId: "user-expert",
    deletedAt: null,
    scheduleType: "CUSTOM",
    availabilityWindowsWeekly: [],
    availabilityWindowsCustom: [
      {
        id: "custom-1",
        startsAt: new Date("2026-09-07T08:00:00.000Z"),
        endsAt: new Date("2026-09-07T12:00:00.000Z"),
      },
    ],
  });
  mockedAppointments.mockResolvedValue([]);
  mockedSession.mockResolvedValue(null);
  mockedMembership.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("soft-deleted expert", () => {
  it("answers 404 from the marker, even for a validator that matched before", async () => {
    const live = await GET(request(DAY_QUERY), { params });
    const etag = live.headers.get("ETag") as string;
    expect(live.status).toBe(200);

    mockedMarker.mockResolvedValue(
      marker({ expertDeletedAt: new Date("2026-09-07T09:00:00.000Z") }),
    );
    const gone = await GET(request(DAY_QUERY, etag), { params });
    expect(gone.status).toBe(404);
    await expect(gone.json()).resolves.toEqual({
      error: "This expert is no longer taking bookings.",
      code: "EXPERT_NOT_FOUND",
    });
    expect(mockedProfile).toHaveBeenCalledTimes(1);
  });

  it("answers 404 when the profile row carries the tombstone", async () => {
    mockedProfile.mockResolvedValue({
      id: EXPERT_ID,
      userId: "user-expert",
      deletedAt: new Date("2026-09-07T09:00:00.000Z"),
      scheduleType: "CUSTOM",
      availabilityWindowsWeekly: [],
      availabilityWindowsCustom: [],
    });
    const res = await GET(request(DAY_QUERY), { params });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({
      code: "EXPERT_NOT_FOUND",
    });
  });
});

describe("lead time", () => {
  it("flags cells that are not past but start inside 15 minutes", async () => {
    const cells = await cellsOf(await GET(request(DAY_QUERY), { params }));
    const flagged = cells
      .filter((c) => c.tooSoon)
      .map((c) => c.startsAt.slice(11, 16));
    // now = 09:50: 09:30 is running (end 10:00 > now), 10:00 starts before
    // 10:05; 09:00 is past, 10:30 is far enough out.
    expect(flagged).toEqual(["09:30", "10:00"]);
    expect(
      cells.find((c) => c.startsAt.endsWith("10:00:00.000Z")),
    ).toMatchObject({ bookingStatus: "available" });
  });

  it("does not 304 across a lead-time boundary", async () => {
    const first = await GET(request(DAY_QUERY), { params });
    const etag = first.headers.get("ETag") as string;
    vi.setSystemTime(new Date(NOW.getTime() + 60 * 1000));
    expect((await GET(request(DAY_QUERY, etag), { params })).status).toBe(304);
    // 10:16 + 15 min crosses 10:30, so the 10:30 cell enters the lead time.
    vi.setSystemTime(new Date(NOW.getTime() + 26 * 60 * 1000));
    const crossed = await GET(request(DAY_QUERY, etag), { params });
    expect(crossed.status).toBe(200);
    const flagged = (await cellsOf(crossed))
      .filter((c) => c.tooSoon)
      .map((c) => c.startsAt.slice(11, 16));
    expect(flagged).toEqual(["10:00", "10:30"]);
  });
});

describe("orphan cells", () => {
  it("paints an off-grid occurrence outside the windows atom by atom", async () => {
    mockedAppointments.mockResolvedValue([
      {
        id: "appt-1",
        consultation: { status: "SCHEDULED", bookingSource: "DIRECT_CHECKOUT" },
        mentorship: null,
        payments: [],
        occurrences: [
          {
            id: "occ-1",
            startsAt: new Date("2026-09-07T13:17:00.000Z"),
            endsAt: new Date("2026-09-07T14:05:00.000Z"),
          },
        ],
      },
    ]);
    const cells = await cellsOf(await GET(request(DAY_QUERY), { params }));
    const busy = cells
      .filter((c) => c.bookingStatus === "fully-booked")
      .map((c) => [c.startsAt.slice(11, 16), c.endsAt.slice(11, 16)]);
    expect(busy).toEqual([
      ["13:00", "13:30"],
      ["13:30", "14:00"],
      ["14:00", "14:30"],
    ]);
  });
});

describe("quota overlay", () => {
  const SUB_QUERY = `startDateInUtc=2026-09-07T00:00:00.000Z&endDateInUtc=2026-09-14T00:00:00.000Z&timezone=UTC&mentorshipId=sub-1`;

  const occurrence = (
    startsAt: string,
    extra: Record<string, unknown> = {},
  ) => ({
    id: `occ-${startsAt}`,
    startsAt: new Date(startsAt),
    endsAt: new Date(Date.parse(startsAt) + 2 * HALF_HOUR),
    completionStatus: "SCHEDULED",
    isTentative: false,
    deletedAt: null,
    updatedAt: new Date("2026-09-01T00:00:00.000Z"),
    ...extra,
  });

  /** The mentorship row; its occurrences answer the aggregate and the 200-path read. */
  function mentorship(occurrences: ReturnType<typeof occurrence>[]) {
    mockedOccurrenceStats.mockResolvedValue({
      _count: { _all: occurrences.length },
      _max: {
        updatedAt: occurrences.reduce<Date | null>(
          (max, o) => (!max || o.updatedAt > max ? o.updatedAt : max),
          null,
        ),
      },
    });
    mockedOccurrences.mockResolvedValue(occurrences);
    return {
      id: "sub-1",
      updatedAt: new Date("2026-09-01T00:00:00.000Z"),
      sessionsTotal: 4,
      sessionsRefunded: 0,
      schedulingPeriodStartsAt: new Date("2026-09-07T00:00:00.000Z"),
      schedulingTimezone: "UTC",
      requestedBy: { userId: "user-learner-10" },
      mentorshipPlan: {
        sessionsPerWeek: 1,
        durationInMonths: 1,
        totalSessions: 4,
      },
    };
  }

  beforeEach(() => {
    mockedProfile.mockResolvedValue({
      id: EXPERT_ID,
      userId: "user-expert",
      deletedAt: null,
      scheduleType: "CUSTOM",
      availabilityWindowsWeekly: [],
      availabilityWindowsCustom: [
        {
          id: "custom-9",
          startsAt: new Date("2026-09-09T08:00:00.000Z"),
          endsAt: new Date("2026-09-09T12:00:00.000Z"),
        },
        {
          id: "custom-10",
          startsAt: new Date("2026-09-10T08:00:00.000Z"),
          endsAt: new Date("2026-09-10T12:00:00.000Z"),
        },
      ],
    });
  });

  it("refuses a caller who is not party to the plan", async () => {
    mockedSession.mockResolvedValue({ user: { id: "stranger", role: "USER" } });
    mockedMentorship.mockResolvedValue(mentorship([]));
    const res = await GET(request(SUB_QUERY), { params });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: "QUOTA_FORBIDDEN",
    });
    expect(mockedMarker).not.toHaveBeenCalled();
  });

  it("refuses an anonymous caller and a plan under another expert", async () => {
    mockedMentorship.mockResolvedValue(mentorship([]));
    expect((await GET(request(SUB_QUERY), { params })).status).toBe(403);
    mockedSession.mockResolvedValue({ user: { id: "user-learner-10" } });
    mockedMentorship.mockResolvedValue(null);
    expect((await GET(request(SUB_QUERY), { params })).status).toBe(403);
    expect(mockedMentorship).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "sub-1",
          deletedAt: null,
          mentorshipPlan: { expertProfileId: EXPERT_ID },
        }),
      }),
    );
  });

  it("returns the quota and paints Limit reached except on the booking's own session", async () => {
    mockedSession.mockResolvedValue({ user: { id: "user-learner-10" } });
    // One session a week, held on 9 Sep and in the next plan week too: this
    // week and the next (the one opened early) are both full.
    mockedMentorship.mockResolvedValue(
      mentorship([
        occurrence("2026-09-09T10:00:00.000Z"),
        occurrence("2026-09-16T10:00:00.000Z"),
      ]),
    );
    const res = await GET(request(SUB_QUERY), { params });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<string, Cell[]>;
      quota: Record<string, unknown>;
    };
    expect(body.quota).toMatchObject({
      unit: "week",
      capacity: 1,
      filled: 1,
      remainingThisCycle: 0,
      perDayCap: 1,
      fullDays: ["2026-09-09", "2026-09-16"],
      schedulingTimezone: "UTC",
    });
    const cells = Object.values(body.data).flat();
    const own = cells.filter(
      (c) =>
        c.startsAt === "2026-09-09T10:00:00.000Z" ||
        c.startsAt === "2026-09-09T10:30:00.000Z",
    );
    expect(own).toHaveLength(2);
    expect(own.every((c) => !c.limitReached)).toBe(true);
    const sameDay = cells.find(
      (c) => c.startsAt === "2026-09-09T08:00:00.000Z",
    );
    expect(sameDay?.limitReached).toBe(true);
    // 10 Sep is in this full week, before the open (next) week.
    const nextDay = cells.filter((c) => c.startsAt.startsWith("2026-09-10"));
    expect(nextDay.length).toBeGreaterThan(0);
    expect(nextDay.every((c) => c.limitReached)).toBe(true);
  });

  it("folds the mentorship's occurrences into the ETag", async () => {
    mockedSession.mockResolvedValue({ user: { id: "user-learner-10" } });
    mockedMentorship.mockResolvedValue(
      mentorship([occurrence("2026-09-20T10:00:00.000Z")]),
    );
    const first = await GET(request(SUB_QUERY), { params });
    const etag = first.headers.get("ETag") as string;
    mockedOccurrences.mockClear();
    expect((await GET(request(SUB_QUERY, etag), { params })).status).toBe(304);
    // The 304 path reads an aggregate, never the occurrence list.
    expect(mockedOccurrences).not.toHaveBeenCalled();
    // An occurrence outside the window moved: the in-window marker is unchanged.
    mockedMentorship.mockResolvedValue(
      mentorship([
        occurrence("2026-09-21T10:00:00.000Z", {
          updatedAt: new Date("2026-09-07T09:00:00.000Z"),
        }),
      ]),
    );
    expect((await GET(request(SUB_QUERY, etag), { params })).status).toBe(200);
  });

  it("counts the sessions a reschedule is releasing as free to re-pick", async () => {
    mockedSession.mockResolvedValue({ user: { id: "user-learner-10" } });
    const held = occurrence("2026-09-09T10:00:00.000Z");
    mockedMentorship.mockResolvedValue(mentorship([held]));
    const res = await GET(
      request(`${SUB_QUERY}&releasing=${encodeURIComponent(held.id)}`),
      { params },
    );
    const body = (await res.json()) as {
      data: Record<string, Cell[]>;
      quota: Record<string, unknown>;
    };
    expect(body.quota).toMatchObject({ remainingThisCycle: 1, fullDays: [] });
    const cells = Object.values(body.data).flat();
    expect(cells.some((c) => c.limitReached)).toBe(false);
  });

  it("omits the quota when none was asked for", async () => {
    const res = await GET(request(DAY_QUERY), { params });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("quota");
    expect(mockedMentorship).not.toHaveBeenCalled();
  });
});

describe("an event's own sessions on a move", () => {
  it("leaves the class's appointment out of host and co-host busy time for its host only", async () => {
    (prisma.class.findFirst as Mock).mockResolvedValue({
      appointment: { id: "appt-class" },
      classPlan: {
        collaborators: [
          {
            expertProfileId: "cohost-1",
            expertProfile: { id: "cohost-1", userId: "user-cohost" },
          },
        ],
      },
    });
    const query = `${DAY_QUERY}&classId=class-1&purpose=reschedule`;
    const notMoving = { id: { not: "appt-class" } };
    const busyWheres = () =>
      mockedAppointments.mock.calls.map(
        ([args]) => (args as { where: { AND: unknown[] } }).where.AND,
      );

    mockedSession.mockResolvedValue({
      user: { id: "user-expert", expertProfileId: EXPERT_ID },
    });
    const own = await GET(request(query), { params });
    expect(own.status).toBe(200);
    expect(busyWheres()).toHaveLength(2);
    for (const and of busyWheres()) expect(and).toContainEqual(notMoving);

    mockedAppointments.mockClear();
    mockedSession.mockResolvedValue({
      user: { id: "user-other", expertProfileId: "expert-2" },
    });
    const other = await GET(request(query), { params });
    expect(other.status).toBe(200);
    for (const and of busyWheres()) expect(and).not.toContainEqual(notMoving);
    expect(other.headers.get("ETag")).not.toBe(own.headers.get("ETag"));
  });

  it("frees them for a host planning the class again, at the booking lead time", async () => {
    (prisma.class.findFirst as Mock).mockResolvedValue({
      appointment: { id: "appt-class" },
      classPlan: { collaborators: [] },
    });
    const query = `${DAY_QUERY}&classId=class-1&replan=1`;
    const ownSessions = { id: { not: "appt-class" } };
    const busyWheres = () =>
      mockedAppointments.mock.calls.map(
        ([args]) => (args as { where: { AND: unknown[] } }).where.AND,
      );

    mockedSession.mockResolvedValue({
      user: { id: "user-expert", expertProfileId: EXPERT_ID },
    });
    const own = await GET(request(query), { params });
    expect(own.status).toBe(200);
    expect(busyWheres().length).toBeGreaterThan(0);
    for (const and of busyWheres()) expect(and).toContainEqual(ownSessions);
    // Planning again is not a move: the cells keep the booking lead, not 24 hours.
    const plain = await GET(request(`${DAY_QUERY}&classId=class-1`), {
      params,
    });
    expect((await own.json()).leadMs).toBe((await plain.json()).leadMs);

    mockedAppointments.mockClear();
    mockedSession.mockResolvedValue({
      user: { id: "user-other", expertProfileId: "expert-2" },
    });
    const other = await GET(request(query), { params });
    expect(other.status).toBe(200);
    for (const and of busyWheres()) {
      expect(and).not.toContainEqual(ownSessions);
    }
  });
});

describe("a co-host's published hours", () => {
  // The host publishes 08:00–12:00; the accepted co-host only 10:00–12:00.
  const query = `${DAY_QUERY}&classId=class-1`;
  type CoHostCell = Cell & {
    outsideCoHostHours?: boolean;
    outsideCoHostHoursOf?: string[];
  };

  beforeEach(() => {
    mockedSession.mockResolvedValue({
      user: { id: "user-expert", expertProfileId: EXPERT_ID },
    });
    (prisma.class.findFirst as Mock).mockResolvedValue({
      appointment: { id: "appt-class" },
      classPlan: {
        collaborators: [
          {
            expertProfileId: "cohost-1",
            expertProfile: {
              id: "cohost-1",
              userId: "user-cohost",
              scheduleType: "CUSTOM",
              availabilityWindowsWeekly: [],
              availabilityWindowsCustom: [
                {
                  id: "cohost-custom-1",
                  startsAt: new Date("2026-09-07T10:00:00.000Z"),
                  endsAt: new Date("2026-09-07T12:00:00.000Z"),
                },
              ],
              user: { id: "user-cohost", name: "Arjun Mehta" },
            },
          },
        ],
      },
    });
  });

  const startsOf = (cells: CoHostCell[]) =>
    cells.map((c) => c.startsAt.slice(11, 16));

  it("keeps the host's free cells and flags the ones the co-host has not published", async () => {
    const cells = (await cellsOf(
      await GET(request(query), { params }),
    )) as CoHostCell[];
    expect(startsOf(cells)).toEqual([
      "08:00",
      "08:30",
      "09:00",
      "09:30",
      "10:00",
      "10:30",
      "11:00",
      "11:30",
    ]);
    expect(cells.every((c) => c.bookingStatus === "available")).toBe(true);
    expect(startsOf(cells.filter((c) => c.outsideCoHostHours))).toEqual([
      "08:00",
      "08:30",
      "09:00",
      "09:30",
    ]);
  });

  it("agrees with the move's own check on every start of the day, inside the host's hours or not", async () => {
    const res = await GET(request(`${query}&coHostClosed=1`), { params });
    const { data } = (await res.json()) as {
      data: Parameters<typeof atomIndex>[0];
    };
    const dayStartMs = Date.parse("2026-09-07T00:00:00.000Z");
    const options = singleSessionOptions({
      atoms: atomIndex(data),
      dayStartMs,
      dayEndMs: dayStartMs + 23 * 60 * 60 * 1000,
      sessionMinutes: 60,
      notBeforeMs: dayStartMs,
    });
    const { classPlan } = await (prisma.class.findFirst as Mock)();
    const [{ expertProfile: coHost }] = classPlan.collaborators;
    const db = {
      collaborator: { findMany: async () => classPlan.collaborators },
      expertProfile: { findUnique: async () => coHost },
      availabilityWindowCustom: {
        findMany: async () => coHost.availabilityWindowsCustom,
      },
    } as unknown as Tx;
    const refused = await Promise.all(
      options.map(async (o) =>
        Boolean(
          await findWindowOutsideCohostHours(db, {
            planType: "CLASS",
            planId: "plan-1",
            windows: [
              { startsAt: new Date(o.startMs), endsAt: new Date(o.endMs) },
            ],
          }),
        ),
      ),
    );
    expect(options.map((o) => !o.selectable)).toEqual(refused);
    // 10:00, 10:30 and 11:00 are the only hours the co-host publishes whole.
    expect(options.filter((o) => o.selectable)).toHaveLength(3);
  });

  it.each([
    ["a signed-out caller", null],
    ["a learner", { user: { id: "user-learner", role: "USER" } }],
    [
      "another expert",
      { user: { id: "user-other", expertProfileId: "expert-2" } },
    ],
  ])("tells %s nothing about the co-hosts", async (_who, session) => {
    mockedSession.mockResolvedValue(session);
    const res = await GET(request(`${query}&coHostClosed=1`), { params });

    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toMatch(
      /outsideCoHostHours|hostClosed/,
    );
    expect(JSON.stringify(mockedAppointments.mock.calls)).not.toContain(
      "cohost-1",
    );
    expect(prisma.class.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ["staff", { user: { id: "user-staff", role: "STAFF" } }, null],
    [
      "the organisation's operator",
      { user: { id: "user-org-admin", role: "USER" } },
      { id: "membership-1" },
    ],
  ])("shows %s the co-hosts' time", async (_who, session, membership) => {
    mockedSession.mockResolvedValue(session);
    mockedMembership.mockResolvedValue(membership);
    const cells = (await cellsOf(
      await GET(request(query), { params }),
    )) as CoHostCell[];

    expect(cells.some((c) => c.outsideCoHostHours)).toBe(true);
    expect(JSON.stringify(mockedAppointments.mock.calls)).toContain("cohost-1");
  });

  it("sends a co-host's closed time beyond the host's hours only when asked", async () => {
    const plain = await cellsOf(await GET(request(query), { params }));
    expect(plain.some((c) => "hostClosed" in c)).toBe(false);
  });

  it("names the co-host only for a viewer who already sees names", async () => {
    const unnamed = (await cellsOf(
      await GET(request(query), { params }),
    )) as CoHostCell[];
    expect(unnamed.some((c) => "outsideCoHostHoursOf" in c)).toBe(false);

    const own = (await cellsOf(
      await GET(request(`${query}&includeAppointmentDetails=true`), {
        params,
      }),
    )) as CoHostCell[];
    expect(own.find((c) => c.startsAt.endsWith("08:00:00.000Z"))).toMatchObject(
      { outsideCoHostHours: true, outsideCoHostHoursOf: ["Arjun"] },
    );
    expect(
      own.find((c) => c.startsAt.endsWith("10:30:00.000Z")),
    ).not.toHaveProperty("outsideCoHostHours");
  });

  it("still blocks the co-host's actual commitments", async () => {
    mockedAppointments.mockImplementation(
      async ({ where }: { where: { AND: unknown[] } }) =>
        JSON.stringify(where).includes("cohost-1")
          ? [
              {
                id: "appt-cohost",
                consultation: {
                  status: "SCHEDULED",
                  bookingSource: "DIRECT_CHECKOUT",
                },
                mentorship: null,
                payments: [],
                occurrences: [
                  {
                    id: "occ-cohost",
                    startsAt: new Date("2026-09-07T11:00:00.000Z"),
                    endsAt: new Date("2026-09-07T12:00:00.000Z"),
                  },
                ],
              },
            ]
          : [],
    );
    const cells = (await cellsOf(
      await GET(request(query), { params }),
    )) as CoHostCell[];
    expect(
      startsOf(cells.filter((c) => c.bookingStatus === "fully-booked")),
    ).toEqual(["11:00", "11:30"]);
  });
});

describe("a viewer zone that ends its day mid half-hour", () => {
  // Asia/Kathmandu (UTC+05:45): the week ends at local midnight, 18:15Z.
  const KATHMANDU_WEEK =
    "startDateInUtc=2026-11-21T18:15:00.000Z&endDateInUtc=2026-11-28T18:15:00.000Z&timezone=Asia/Kathmandu";

  beforeEach(() => {
    mockedProfile.mockResolvedValue({
      id: EXPERT_ID,
      userId: "user-expert",
      deletedAt: null,
      scheduleType: "CUSTOM",
      availabilityWindowsWeekly: [],
      availabilityWindowsCustom: [
        {
          id: "custom-sat",
          startsAt: new Date("2026-11-28T14:00:00.000Z"),
          endsAt: new Date("2026-11-28T22:00:00.000Z"),
        },
      ],
    });
  });

  it("keeps the half-hour that starts before the window's end", async () => {
    const cells = await cellsOf(await GET(request(KATHMANDU_WEEK), { params }));
    expect(cells.at(-1)).toMatchObject({
      startsAt: "2026-11-28T18:00:00.000Z",
      endsAt: "2026-11-28T18:30:00.000Z",
      bookingStatus: "available",
    });
  });

  it("reads a session across that boundary as booked, not partly booked", async () => {
    mockedAppointments.mockResolvedValue([
      {
        id: "appt-1",
        consultation: { status: "SCHEDULED", bookingSource: "DIRECT_CHECKOUT" },
        mentorship: null,
        payments: [],
        occurrences: [
          {
            id: "occ-1",
            startsAt: new Date("2026-11-28T18:00:00.000Z"),
            endsAt: new Date("2026-11-28T19:00:00.000Z"),
          },
        ],
      },
    ]);
    const cells = await cellsOf(await GET(request(KATHMANDU_WEEK), { params }));
    expect(cells.at(-1)).toMatchObject({
      startsAt: "2026-11-28T18:00:00.000Z",
      bookingStatus: "fully-booked",
    });
  });
});

describe("an expert buyer's own calendar", () => {
  const BUYER_QUERY = `${DAY_QUERY}&learnerUserId=user-buyer&includeAppointmentDetails=true`;
  const hostRow = {
    id: EXPERT_ID,
    userId: "user-expert",
    deletedAt: null,
    scheduleType: "CUSTOM",
    availabilityWindowsWeekly: [],
    availabilityWindowsCustom: [
      {
        id: "custom-1",
        startsAt: new Date("2026-09-07T08:00:00.000Z"),
        endsAt: new Date("2026-09-07T12:00:00.000Z"),
      },
    ],
  };

  beforeEach(() => {
    mockedSession.mockResolvedValue({
      user: { id: "user-expert", expertProfileId: EXPERT_ID },
    });
    mockedProfile.mockImplementation(
      async ({ where }: { where: { id?: string; userId?: string } }) =>
        where.userId === "user-buyer" ? { id: "buyer-profile" } : hostRow,
    );
    // The buyer is an accepted co-host on someone else's webinar, 10:30–11:30.
    mockedAppointments.mockImplementation(
      async ({ where }: { where: unknown }) =>
        JSON.stringify(where).includes(
          '"collaborators":{"some":{"expertProfileId":"buyer-profile","status":"ACCEPTED"}}',
        )
          ? [
              {
                id: "appt-cohosted",
                consultation: null,
                mentorship: null,
                payments: [],
                occurrences: [
                  {
                    id: "occ-cohosted",
                    startsAt: new Date("2026-09-07T10:30:00.000Z"),
                    endsAt: new Date("2026-09-07T11:30:00.000Z"),
                  },
                ],
              },
            ]
          : [],
    );
  });

  it("paints the buyer's co-host commitment busy, with no detail", async () => {
    const res = await GET(request(BUYER_QUERY), { params });
    expect(res.status).toBe(200);
    const cells = (await cellsOf(res)) as (Cell & {
      overlappingAppointments?: unknown[];
    })[];
    const busy = cells.filter((c) => c.bookingStatus === "fully-booked");
    expect(busy.map((c) => c.startsAt.slice(11, 16))).toEqual([
      "10:30",
      "11:00",
    ]);
    for (const cell of busy) expect(cell.overlappingAppointments).toEqual([]);
  });

  it("marks a cell as the viewer's own busy time for that viewer alone", async () => {
    type Own = Cell & { viewerBusy?: boolean };
    const own = async (query: string) =>
      ((await cellsOf(await GET(request(query), { params }))) as Own[])
        .filter((cell) => cell.viewerBusy)
        .map((cell) => cell.startsAt.slice(11, 16));
    // The host sees the time taken, never by whom.
    expect(await own(BUYER_QUERY)).toEqual([]);
    mockedSession.mockResolvedValue({ user: { id: "user-buyer" } });
    expect(await own(`${DAY_QUERY}&learnerUserId=user-buyer`)).toEqual([
      "10:30",
      "11:00",
    ]);
  });

  it("reads a buyer with no expert profile by their seats alone", async () => {
    mockedProfile.mockImplementation(
      async ({ where }: { where: { id?: string; userId?: string } }) =>
        where.userId === "user-buyer" ? null : hostRow,
    );
    const res = await GET(request(BUYER_QUERY), { params });
    expect(res.status).toBe(200);
    const cells = await cellsOf(res);
    expect(cells.every((c) => c.bookingStatus === "available")).toBe(true);
    const learnerWhere = JSON.stringify(
      mockedAppointments.mock.calls.map(([args]) => args.where),
    );
    expect(learnerWhere).toContain('"userId":"user-buyer"');
    expect(learnerWhere).not.toContain("buyer-profile");
  });
});

describe("a trial on the host's detail grid", () => {
  it('reads "Trial session" with the learner\'s name, for the host only', async () => {
    mockedAppointments.mockResolvedValue([
      {
        id: "appt-trial",
        appointmentType: "TRIAL",
        consultation: null,
        mentorship: null,
        payments: [],
        trial: { learnerProfile: { user: { name: "Charlotte Reid" } } },
        occurrences: [
          {
            id: "occ-trial",
            startsAt: new Date("2026-09-07T10:30:00.000Z"),
            endsAt: new Date("2026-09-07T11:00:00.000Z"),
          },
        ],
      },
    ]);
    mockedSession.mockResolvedValue({
      user: { id: "user-expert", expertProfileId: EXPERT_ID },
    });
    const own = (await cellsOf(
      await GET(request(`${DAY_QUERY}&includeAppointmentDetails=true`), {
        params,
      }),
    )) as (Cell & { overlappingAppointments?: unknown[] })[];
    expect(
      own.find((c) => c.startsAt.endsWith("10:30:00.000Z"))
        ?.overlappingAppointments,
    ).toEqual([
      {
        id: "appt-trial",
        type: "TRIAL",
        title: "Trial session",
        with: "Charlotte Reid",
      },
    ]);
    const detailQuery = mockedAppointments.mock.calls[0][0];
    expect(detailQuery.include.trial).toEqual({
      select: {
        status: true,
        paymentDueAt: true,
        learnerProfile: { select: { user: { select: { name: true } } } },
      },
    });

    mockedAppointments.mockClear();
    mockedSession.mockResolvedValue(null);
    const anonymous = await cellsOf(await GET(request(DAY_QUERY), { params }));
    expect(anonymous.some((c) => "overlappingAppointments" in c)).toBe(false);
    for (const [args] of mockedAppointments.mock.calls) {
      // The hold's own facts only: never whose trial it is.
      expect(args.include.trial).toEqual({
        select: { status: true, paymentDueAt: true },
      });
    }
  });
});

describe("the 90-day booking horizon", () => {
  // now is 7 Sep 09:50Z, so the horizon falls on 6 Dec at 09:50Z.
  const HORIZON_DAY =
    "startDateInUtc=2026-12-06T00:00:00.000Z&endDateInUtc=2026-12-07T00:00:00.000Z&timezone=UTC";
  type HorizonCell = Cell & { beyondHorizon?: boolean };

  beforeEach(() => {
    mockedProfile.mockResolvedValue({
      id: EXPERT_ID,
      userId: "user-expert",
      deletedAt: null,
      scheduleType: "CUSTOM",
      availabilityWindowsWeekly: [],
      availabilityWindowsCustom: [
        {
          id: "custom-dec",
          startsAt: new Date("2026-12-06T08:00:00.000Z"),
          endsAt: new Date("2026-12-06T12:00:00.000Z"),
        },
      ],
    });
    (prisma.class.findFirst as Mock).mockResolvedValue({
      appointment: { id: "appt-class" },
      classPlan: { collaborators: [] },
    });
  });

  const flagged = async (query: string) =>
    ((await cellsOf(await GET(request(query), { params }))) as HorizonCell[])
      .filter((c) => c.beyondHorizon)
      .map((c) => c.startsAt.slice(11, 16));

  it("flags a 1:1 cell that starts more than 90 days from now", async () => {
    const beyond = ["10:00", "10:30", "11:00", "11:30"];
    expect(await flagged(HORIZON_DAY)).toEqual(beyond);
    expect(await flagged(`${HORIZON_DAY}&purpose=request`)).toEqual(beyond);
    expect(await flagged(`${HORIZON_DAY}&purpose=allocate`)).toEqual(beyond);
  });

  it("leaves the flagged cells free underneath", async () => {
    const cells = (await cellsOf(
      await GET(request(HORIZON_DAY), { params }),
    )) as HorizonCell[];
    expect(cells.every((c) => c.bookingStatus === "available")).toBe(true);
  });

  it("binds a 1:1 that is being moved too", async () => {
    expect(
      (await flagged(`${HORIZON_DAY}&purpose=reschedule`)).length,
    ).toBeGreaterThan(0);
    expect(await flagged(`${HORIZON_DAY}&purpose=reschedule`)).toEqual(
      await flagged(HORIZON_DAY),
    );
  });

  it("does not apply to a class, a webinar or a mentorship's plan weeks", async () => {
    expect(await flagged(`${HORIZON_DAY}&classId=class-1`)).toEqual([]);
    expect(
      await flagged(`${HORIZON_DAY}&classId=class-1&purpose=allocate`),
    ).toEqual([]);
  });

  it("does not 304 across the horizon, and leaves a nearer window's tag alone", async () => {
    const first = await GET(request(HORIZON_DAY), { params });
    const etag = first.headers.get("ETag") as string;
    // 10:00 + 90 days is reached at 10:00: the 10:00 cell opens.
    vi.setSystemTime(new Date("2026-09-07T10:01:00.000Z"));
    const crossed = await GET(request(HORIZON_DAY, etag), { params });
    expect(crossed.status).toBe(200);
    expect(
      ((await cellsOf(crossed)) as HorizonCell[])
        .filter((c) => c.beyondHorizon)
        .map((c) => c.startsAt.slice(11, 16)),
    ).toEqual(["10:30", "11:00", "11:30"]);

    // A window that ends inside the horizon: the same two instants share a
    // lead-time bucket, so nothing has changed for it.
    vi.setSystemTime(NOW);
    const near = await GET(request(DAY_QUERY), { params });
    vi.setSystemTime(new Date("2026-09-07T10:01:00.000Z"));
    expect(
      (
        await GET(request(DAY_QUERY, near.headers.get("ETag") as string), {
          params,
        })
      ).status,
    ).toBe(304);
  });
});

/**
 * Two cell facts only a viewer who already receives booking detail gets: a
 * booked session the hours do not cover, and time held for an unconfirmed booking.
 */
describe("host-only cell flags", () => {
  const DETAIL_QUERY = `${DAY_QUERY}&includeAppointmentDetails=true`;

  type HostCell = Record<string, unknown> & {
    startsAt: string;
    bookingStatus: string;
  };
  type HostBody = { data: Record<string, HostCell[]>; leadMs: number };

  const OWNER = {
    user: { id: "user-expert", expertProfileId: EXPERT_ID },
  };
  const STAFF = { user: { id: "user-staff", role: "STAFF" } };
  const LEARNER = { user: { id: "user-learner", role: "USER" } };
  const ORG_ADMIN = { user: { id: "user-org-admin", role: "USER" } };

  /** A confirmed 1:1 session of the host's own. */
  function hostSession(id: string, startsAt: string, endsAt: string) {
    return {
      id,
      appointmentType: "CONSULTATION",
      consultation: {
        status: "APPROVED",
        bookingSource: "DIRECT_CHECKOUT",
        consultationPlan: { title: "Spanish B1" },
        requestedBy: { user: { name: "Charlotte Reid" } },
      },
      mentorship: null,
      payments: [],
      occurrences: [
        {
          id: `occ-${id}`,
          startsAt: new Date(startsAt),
          endsAt: new Date(endsAt),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
    };
  }

  async function read(
    query: string,
  ): Promise<{ body: HostBody; cells: HostCell[] }> {
    const res = await GET(request(query), { params });
    expect(res.status).toBe(200);
    const body = (await res.json()) as HostBody;
    return { body, cells: Object.values(body.data).flat() };
  }

  const at = (cells: HostCell[], time: string) =>
    cells.find((cell) => cell.startsAt.endsWith(`T${time}:00.000Z`));

  // One session inside the published hours, one outside, one across their end.
  beforeEach(() => {
    mockedAppointments.mockResolvedValue([
      hostSession(
        "inside",
        "2026-09-07T10:30:00.000Z",
        "2026-09-07T11:00:00.000Z",
      ),
      hostSession(
        "outside",
        "2026-09-07T13:00:00.000Z",
        "2026-09-07T14:00:00.000Z",
      ),
      hostSession(
        "across",
        "2026-09-07T11:30:00.000Z",
        "2026-09-07T12:30:00.000Z",
      ),
    ]);
  });

  describe("a booked session outside the published hours", () => {
    it.each([
      ["the owning expert", OWNER],
      ["staff", STAFF],
    ])("is flagged for %s", async (_who, session) => {
      mockedSession.mockResolvedValue(session);
      const { cells } = await read(DETAIL_QUERY);

      for (const time of ["13:00", "13:30"]) {
        expect(at(cells, time)).toMatchObject({
          bookingStatus: "fully-booked",
          outsidePublishedHours: true,
          overlappingAppointments: [
            {
              id: "outside",
              type: "CONSULTATION",
              title: "Spanish B1",
              with: "Charlotte Reid",
            },
          ],
        });
      }
    });

    it("is not flagged where a published window covers it", async () => {
      mockedSession.mockResolvedValue(OWNER);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "10:30")).toMatchObject({
        bookingStatus: "fully-booked",
      });
      expect(at(cells, "10:30")).not.toHaveProperty("outsidePublishedHours");
    });

    it("is flagged only on the half-hours the windows leave uncovered", async () => {
      mockedSession.mockResolvedValue(OWNER);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "11:30")).not.toHaveProperty("outsidePublishedHours");
      expect(at(cells, "12:00")).toMatchObject({ outsidePublishedHours: true });
    });

    it("never flags an open cell", async () => {
      mockedSession.mockResolvedValue(OWNER);
      const { cells } = await read(DETAIL_QUERY);

      for (const cell of cells.filter((c) => c.bookingStatus === "available")) {
        expect(cell).not.toHaveProperty("outsidePublishedHours");
      }
    });

    it("does not flag busy time that is not the host's own session", async () => {
      // The host has nothing at 13:00; the learner being booked for is busy then.
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockImplementation(
        async ({ include }: { include: Record<string, unknown> }) =>
          "webinar" in include
            ? []
            : [
                hostSession(
                  "learners-own",
                  "2026-09-07T13:00:00.000Z",
                  "2026-09-07T13:30:00.000Z",
                ),
              ],
      );
      const { cells } = await read(
        `${DETAIL_QUERY}&learnerUserId=user-learner`,
      );

      expect(at(cells, "13:00")).toMatchObject({
        bookingStatus: "fully-booked",
        overlappingAppointments: [],
      });
      expect(at(cells, "13:00")).not.toHaveProperty("outsidePublishedHours");
    });
  });

  describe("time held for a booking that is not confirmed yet", () => {
    type Hold = Parameters<typeof heldSession>[1];

    /** A host booking 10:30–11:30, inside the published hours. */
    function heldSession(
      id: string,
      shape: {
        appointmentType?: string;
        status?: string;
        bookingSource?: string;
        isTentative: boolean;
        completionStatus?: string;
        payments?: { expiresAt: Date; paymentStatus: string }[];
      },
    ) {
      const request = {
        status: shape.status ?? "PENDING",
        bookingSource: shape.bookingSource ?? "DIRECT_CHECKOUT",
        consultationPlan: { title: "Spanish B1" },
        requestedBy: { user: { name: "Charlotte Reid" } },
      };
      const isTrial = shape.appointmentType === "TRIAL";
      return {
        id,
        appointmentType: shape.appointmentType ?? "CONSULTATION",
        consultation: isTrial ? null : request,
        mentorship: null,
        trial: isTrial
          ? { learnerProfile: { user: { name: "Charlotte Reid" } } }
          : null,
        payments: shape.payments ?? [],
        occurrences: [
          {
            id: `occ-${id}`,
            startsAt: new Date("2026-09-07T10:30:00.000Z"),
            endsAt: new Date("2026-09-07T11:30:00.000Z"),
            isTentative: shape.isTentative,
            completionStatus: shape.completionStatus ?? "SCHEDULED",
          },
        ],
      };
    }

    const LIVE_PAYMENT = [
      {
        expiresAt: new Date("2026-09-07T10:20:00.000Z"),
        paymentStatus: "PENDING",
      },
    ];

    const HOLDS: [string, Hold][] = [
      [
        "an unpaid checkout hold",
        { isTentative: true, payments: LIVE_PAYMENT },
      ],
      [
        "a request awaiting the expert's answer",
        { isTentative: true, bookingSource: "REQUEST_SUBMITTED" },
      ],
      [
        "an approved request awaiting payment, whose rows the allocator wrote",
        {
          isTentative: false,
          status: "APPROVED_PENDING_PAYMENT",
          bookingSource: "REQUEST_SUBMITTED",
          payments: LIVE_PAYMENT,
        },
      ],
      ["an unpaid trial", { isTentative: true, appointmentType: "TRIAL" }],
    ];

    it.each(HOLDS)("flags %s for the owning expert", async (_what, shape) => {
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockResolvedValue([heldSession("held", shape)]);
      const { cells } = await read(DETAIL_QUERY);

      for (const time of ["10:30", "11:00"]) {
        expect(at(cells, time)).toMatchObject({
          bookingStatus: "fully-booked",
          onHold: true,
        });
        expect(at(cells, time)).not.toHaveProperty("outsidePublishedHours");
      }
      expect(at(cells, "10:00")).not.toHaveProperty("onHold");
    });

    it("flags it for staff too", async () => {
      mockedSession.mockResolvedValue(STAFF);
      mockedAppointments.mockResolvedValue([heldSession("held", HOLDS[0][1])]);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "10:30")).toMatchObject({ onHold: true });
    });

    it.each<[string, Hold]>([
      ["a confirmed session", { isTentative: false, status: "APPROVED" }],
      [
        // A reschedule puts the parent back to PENDING; its other sessions stay confirmed.
        "a confirmed session of a booking being moved",
        { isTentative: false, status: "PENDING" },
      ],
      [
        "a session released for a reschedule",
        {
          isTentative: true,
          status: "PENDING",
          completionStatus: "RESCHEDULED",
        },
      ],
    ])("does not flag %s", async (_what, shape) => {
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockResolvedValue([heldSession("held", shape)]);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "10:30")).toMatchObject({
        bookingStatus: "fully-booked",
      });
      expect(at(cells, "10:30")).not.toHaveProperty("onHold");
    });

    it("is booked, not on hold, where a confirmed session shares the half-hour", async () => {
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockResolvedValue([
        heldSession("held", HOLDS[0][1]),
        hostSession(
          "confirmed",
          "2026-09-07T11:00:00.000Z",
          "2026-09-07T11:30:00.000Z",
        ),
      ]);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "10:30")).toMatchObject({ onHold: true });
      expect(at(cells, "11:00")).not.toHaveProperty("onHold");
    });

    describe("where someone else in the booking is busy too", () => {
      /** Another party's own row over the first half-hour of the host's hold. */
      const elsewhere = (shape: Hold) => {
        const row = heldSession("elsewhere", shape);
        row.occurrences[0].endsAt = new Date("2026-09-07T11:00:00.000Z");
        return row;
      };
      const hold = () => heldSession("held", HOLDS[0][1]);

      /** The host's list holds the hold; the other party's list is `theirs`. */
      function otherParty(
        who: "learner" | "co-host",
        theirs: ReturnType<typeof heldSession>[],
      ): string {
        mockedSession.mockResolvedValue(OWNER);
        mockedAppointments.mockImplementation(
          async ({
            include,
            where,
          }: {
            include: Record<string, unknown>;
            where: unknown;
          }) => {
            if ("webinar" in include) return [hold()];
            const coHostRead = JSON.stringify(where).includes("cohost-1");
            return coHostRead === (who === "co-host") ? theirs : [];
          },
        );
        if (who === "learner") {
          return `${DETAIL_QUERY}&learnerUserId=user-learner`;
        }
        (prisma.class.findFirst as Mock).mockResolvedValue({
          appointment: { id: "appt-class" },
          classPlan: {
            collaborators: [
              {
                expertProfileId: "cohost-1",
                expertProfile: { id: "cohost-1", userId: "user-cohost" },
              },
            ],
          },
        });
        return `${DETAIL_QUERY}&classId=class-1`;
      }

      it.each<[string, "learner" | "co-host", Hold]>([
        [
          "the learner's confirmed session",
          "learner",
          { isTentative: false, status: "APPROVED" },
        ],
        [
          "a co-host's confirmed session",
          "co-host",
          { isTentative: false, status: "APPROVED" },
        ],
        // Another party's row is busy time and nothing more, hold or not.
        ["the learner's own hold elsewhere", "learner", { isTentative: true }],
      ])(
        "%s over the hold reads booked, and the rest of the hold stays on hold",
        async (_what, who, shape) => {
          const { cells } = await read(otherParty(who, [elsewhere(shape)]));

          expect(at(cells, "10:30")).toMatchObject({
            bookingStatus: "fully-booked",
          });
          expect(at(cells, "10:30")).not.toHaveProperty("onHold");
          expect(at(cells, "11:00")).toMatchObject({ onHold: true });
        },
      );

      it("stays on hold when the other party's list only repeats the hold itself", async () => {
        const { cells } = await read(otherParty("learner", [hold()]));

        expect(at(cells, "10:30")).toMatchObject({ onHold: true });
        expect(at(cells, "11:00")).toMatchObject({ onHold: true });
      });

      it("tells the detail viewer nothing more about the other party's row", async () => {
        const { cells } = await read(
          otherParty("learner", [
            elsewhere({ isTentative: false, status: "APPROVED" }),
          ]),
        );

        expect(at(cells, "10:30")?.overlappingAppointments).toEqual([
          expect.objectContaining({ id: "held" }),
        ]);
      });
    });

    it("carries both facts for a hold outside the published hours", async () => {
      mockedSession.mockResolvedValue(OWNER);
      const held = heldSession("held", HOLDS[0][1]);
      held.occurrences[0].startsAt = new Date("2026-09-07T13:00:00.000Z");
      held.occurrences[0].endsAt = new Date("2026-09-07T13:30:00.000Z");
      mockedAppointments.mockResolvedValue([held]);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "13:00")).toMatchObject({
        onHold: true,
        outsidePublishedHours: true,
      });
    });

    it("adds no read: the detail viewer's grid still asks for one appointment list", async () => {
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockResolvedValue([heldSession("held", HOLDS[0][1])]);
      await read(DETAIL_QUERY);

      expect(mockedAppointments).toHaveBeenCalledTimes(1);
      expect(mockedProfile).toHaveBeenCalledTimes(1);
      const [{ include }] = mockedAppointments.mock.calls[0];
      expect(Object.keys(include).sort()).toEqual([
        "class",
        "consultation",
        "mentorship",
        "occurrences",
        "payments",
        "trial",
        "webinar",
      ]);
      expect(include.trial).toEqual({
        select: {
          status: true,
          paymentDueAt: true,
          learnerProfile: { select: { user: { select: { name: true } } } },
        },
      });
    });

    it("leaves the public body untouched by a hold", async () => {
      mockedAppointments.mockResolvedValue([heldSession("held", HOLDS[0][1])]);
      const { body, cells } = await read(DAY_QUERY);

      expect(at(cells, "10:30")).toEqual({
        slotId: "custom-1-1788777000000",
        dateInISO: "2026-09-07T10:30:00.000Z",
        dayOfWeek: "MONDAY",
        startsAt: "2026-09-07T10:30:00.000Z",
        endsAt: "2026-09-07T11:00:00.000Z",
        availabilityWindowId: "custom-1",
        appointmentOccurrenceId: "",
        localStartTime: "10:30 AM",
        localEndTime: "11:00 AM",
        type: "CUSTOM",
        isAllocated: true,
        bookingStatus: "fully-booked",
      });
      expect(JSON.stringify(body)).not.toContain("onHold");
    });
  });

  describe("a draft class's placed session", () => {
    /** The host's class 10:30–11:30, with one confirmed session. */
    function classSession(
      status: "DRAFT" | "SCHEDULED",
      ownerProfileId = EXPERT_ID,
    ) {
      return {
        ...hostSession(
          "class-appt",
          "2026-09-07T10:30:00.000Z",
          "2026-09-07T11:30:00.000Z",
        ),
        appointmentType: "CLASS",
        consultation: null,
        class: {
          status,
          classPlan: { title: "Spanish B1", expertProfileId: ownerProfileId },
        },
      };
    }
    const PLAIN = { id: "class-appt", type: "CLASS", title: "Spanish B1" };

    it.each([
      ["the owning expert", OWNER],
      ["staff", STAFF],
    ])("is booked and marked as a draft for %s", async (_who, session) => {
      mockedSession.mockResolvedValue(session);
      mockedAppointments.mockResolvedValue([classSession("DRAFT")]);
      const { cells } = await read(DETAIL_QUERY);

      for (const time of ["10:30", "11:00"]) {
        expect(at(cells, time)).toMatchObject({
          bookingStatus: "fully-booked",
          overlappingAppointments: [{ ...PLAIN, draft: true }],
        });
      }
    });

    it.each([
      ["a published class", classSession("SCHEDULED")],
      ["a draft the expert co-hosts", classSession("DRAFT", "another-host")],
    ])("reads %s as booked and nothing more", async (_what, appointment) => {
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockResolvedValue([appointment]);
      const { cells } = await read(DETAIL_QUERY);

      expect(at(cells, "10:30")?.overlappingAppointments).toEqual([PLAIN]);
    });

    it("is plain busy time to everyone else, with no sign of a draft", async () => {
      mockedAppointments.mockResolvedValue([classSession("DRAFT")]);
      const { body, cells } = await read(DAY_QUERY);

      expect(at(cells, "10:30")).toMatchObject({
        isAllocated: true,
        bookingStatus: "fully-booked",
      });
      expect(at(cells, "10:30")).not.toHaveProperty("overlappingAppointments");
      expect(JSON.stringify(body).toLowerCase()).not.toContain("draft");
    });
  });

  describe("every other viewer", () => {
    /** The cell a session outside the hours has always produced, key for key. */
    const PUBLIC_UNCOVERED_CELL = {
      slotId: "orphan-1788786000000",
      dateInISO: "2026-09-07T13:00:00.000Z",
      dayOfWeek: "MONDAY",
      startsAt: "2026-09-07T13:00:00.000Z",
      endsAt: "2026-09-07T13:30:00.000Z",
      availabilityWindowId: "",
      appointmentOccurrenceId: "",
      localStartTime: "1:00 PM",
      localEndTime: "1:30 PM",
      type: "CUSTOM",
      isAllocated: true,
      bookingStatus: "fully-booked",
    };
    const HOST_ONLY_KEYS = [
      "outsidePublishedHours",
      "onHold",
      "overlappingAppointments",
    ];

    async function publicBody(): Promise<HostBody> {
      mockedSession.mockResolvedValue(null);
      return (await read(DAY_QUERY)).body;
    }

    it("the public gets the uncovered cell exactly as before, and no host-only key anywhere", async () => {
      const body = await publicBody();
      const cells = Object.values(body.data).flat();

      expect(Object.keys(body)).toEqual(["data", "leadMs"]);
      expect(at(cells, "13:00")).toEqual(PUBLIC_UNCOVERED_CELL);
      for (const key of HOST_ONLY_KEYS) {
        expect(JSON.stringify(body)).not.toContain(key);
      }
    });

    it("a signed-in learner reading their own calendar gets the public body, plus only which time is theirs", async () => {
      const expected = await publicBody();
      mockedSession.mockResolvedValue(LEARNER);

      const { body } = await read(`${DAY_QUERY}&learnerUserId=user-learner`);
      const withoutOwn = JSON.parse(
        JSON.stringify(body, (key, value) =>
          key === "viewerBusy" ? undefined : value,
        ),
      );
      expect(withoutOwn).toEqual(expected);
      for (const key of HOST_ONLY_KEYS) {
        expect(JSON.stringify(body)).not.toContain(key);
      }
    });

    it("leaves out the learner's own seats only when they ask about themselves", async () => {
      const learnerRead = async (session: typeof LEARNER | typeof STAFF) => {
        mockedSession.mockResolvedValue(session);
        mockedAppointments.mockClear();
        await read(`${DAY_QUERY}&learnerUserId=user-learner&overOwnSeats=1`);
        return JSON.stringify(mockedAppointments.mock.calls);
      };
      const seats = JSON.stringify({ NOT: ownSeatWhere("user-learner") });

      expect(await learnerRead(LEARNER)).toContain(seats);
      expect(await learnerRead(STAFF)).not.toContain(seats);
    });

    it("an organisation operator allocating for the expert gets the public body, without details", async () => {
      const expected = await publicBody();
      mockedSession.mockResolvedValue(ORG_ADMIN);
      mockedMembership.mockResolvedValue({ id: "membership-1" });

      expect((await read(DETAIL_QUERY)).body).toEqual(expected);
    });

    it("anyone else asking for details, another organisation's operator included, is refused", async () => {
      mockedSession.mockResolvedValue(ORG_ADMIN);
      const res = await GET(request(DETAIL_QUERY), { params });
      expect(res.status).toBe(403);
    });
  });

  describe("the conditional request", () => {
    it("keeps a detail viewer's tag apart from the public's", async () => {
      const anonymous = await GET(request(DAY_QUERY), { params });
      mockedSession.mockResolvedValue(OWNER);
      const own = await GET(request(DETAIL_QUERY), { params });

      expect(own.headers.get("ETag")).toBeTruthy();
      expect(own.headers.get("ETag")).not.toBe(anonymous.headers.get("ETag"));
    });

    // The marker reads more than it did (a lapsed request, the buyer's own
    // calendar), so every tag issued under the older rule has to miss once.
    it("moved the marker version with the cells' rule", () => {
      const marker = readFileSync(
        path.join(
          process.cwd(),
          "lib",
          "scheduling",
          "availabilityGridMarker.ts",
        ),
        "utf8",
      );
      expect(marker).toContain('const MARKER_VERSION = "av10";');
    });
  });
});
