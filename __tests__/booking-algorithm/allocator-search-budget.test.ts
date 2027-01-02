/**
 * The allocator's search is bounded, and a bounded search answers.
 *
 * Two bounds, both of which used to be absent:
 *
 * 1. `isWithinAvailability`'s CUSTOM arm was a linear `.some()` over every
 *    published row with two `new Date()` allocations per row, called once per
 *    candidate start (≤ 48 per row), per matching row, per day of the scheduling
 *    window — while `fetchEventData` loads those rows with no `take` and no
 *    `where`. ~100 custom rows over a 12-month class was measured at ~13 s, and
 *    the ~26 s edge 504 is not far behind. It is now ONE merged interval list
 *    built per allocation and binary-searched, which is what makes the pins
 *    below about a build COUNT rather than about a stopwatch.
 *
 * 2. There was no time budget at all, so the search could run past the request
 *    ceiling — and past the 150 s `auto-allocate` grant, which is never renewed.
 *    Now the walk stops and answers SEARCH_TIMEOUT (503, retry copy, a Sentry
 *    warning): a truncated walk never saw the whole calendar, so it is neither a
 *    shortage nor a partial plan.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
import "../fixtures/host-time-locks-free";
import "./setup";
import "../fixtures/allocator-world";
import "../fixtures/allocator-coverage-free";
import {
  mockRevalidateConflictsFn,
  mockValidateFn,
} from "../fixtures/allocator-world";

const mockReportSentryError = vi.hoisted(() => vi.fn());
// The promise is read from real rows in the database tier.
vi.mock("../../lib/booking/class-promise", () => ({
  storeClassPromise: async () => undefined,
  promiseMovedSeries: async () => undefined,
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReportSentryError(...args),
  reportSentryMessage: undefined,
}));

const addBreadcrumb = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", async () =>
  (
    await vi.importActual<typeof import("../fixtures/allocator-world")>(
      "../fixtures/allocator-world",
    )
  ).allocatorSentryModule(() => addBreadcrumb),
);
/**
 * The one hook that fires INSIDE the day sweep: the custom-availability index
 * is built on the first candidate the sweep asks about. `mockSpendMs` is how much
 * simulated time that first build costs, which is how a search that would take
 * 13 real seconds is reproduced in microseconds. (vi.mock factories may only
 * close over `mock`-prefixed bindings.)
 */
let mockIndexBuilds = vi.hoisted(() => 0);
let mockSpendMs = vi.hoisted(() => 0);
vi.mock("../../utils/scheduling-engine/availability-search", async () => {
  const actual = await vi.importActual<
    typeof import("../../utils/scheduling-engine/availability-search")
  >("../../utils/scheduling-engine/availability-search");
  return {
    ...actual,
    buildAvailabilityIndex: (
      rows: Parameters<typeof actual.buildAvailabilityIndex>[0],
    ) => {
      mockIndexBuilds += 1;
      if (mockIndexBuilds === 1 && mockSpendMs > 0) {
        vi.setSystemTime(Date.now() + mockSpendMs);
      }
      return actual.buildAvailabilityIndex(rows);
    },
  };
});

import prisma from "@/lib/prisma";
import { allocate } from "@/lib/booking/allocation";
import {
  buildAvailabilityIndex,
  createSearchBudget,
  indexCoversAtom,
} from "@/utils/scheduling-engine/availability-search";
import { ScheduleType } from "@prisma/client";

const base = prisma as unknown as Record<string, Record<string, Mock>>;
const at = (iso: string) => new Date(iso);

/** `count` non-overlapping two-hour rows, one per day, from `startIso`. */
function customRows(startIso: string, count: number) {
  const first = at(startIso).getTime();
  return Array.from({ length: count }, (_, i) => {
    const startsAt = new Date(first + i * 86_400_000);
    return {
      id: `custom-${i}`,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 2 * 60 * 60 * 1000),
    };
  });
}

/** A 12-month class: 8 sessions, 1/week, over an expert with published days. */
function classWith(rows: ReturnType<typeof customRows>) {
  return {
    id: "class-1",
    classPlanId: "plan-1",
    classPlan: {
      id: "plan-1",
      expertProfileId: "expert-profile-1",
      organizationId: null,
      durationInMonths: 12,
      sessionsPerWeek: 1,
      sessionDurationInHours: 1,
      totalSessions: 8,
      expertProfile: {
        user: { id: "expert-user-1", timezone: "UTC" },
        scheduleType: ScheduleType.CUSTOM,
        availabilityWindowsWeekly: [],
        availabilityWindowsCustom: rows,
      },
    },
    // `stageAllocationNotices` re-reads the event inside the write transaction
    // and SELECTs the wrapper's `participants` and live `occurrences`, then
    // destructures `{ user }` off every participant — so a fixture that omits
    // the relation does not merely return a thinner row, it throws mid-txn and
    // the allocation answers 500 instead of its real result. Prisma always
    // returns the relation (empty here: nobody is booked yet).
    appointment: {
      id: "appt-existing",
      organizationId: null,
      participants: [],
      occurrences: [],
    },
    schedulingPeriodStartsAt: at("2025-06-01T00:00:00.000Z"),
    schedulingPeriodEndsAt: at("2026-05-31T23:59:59.000Z"),
    schedulingTimezone: "UTC",
  };
}

const mockTx = {
  class: {
    findUnique: vi.fn(),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  expertProfile: {
    findFirst: vi.fn().mockResolvedValue({ id: "expert-profile-1" }),
  },
  collaborator: { findMany: vi.fn().mockResolvedValue([]) },
  appointmentWaitlist: { findFirst: async () => null },
  appointmentParticipant: {
    // Live seats on the event; a sold webinar/class refuses a re-plan.
    count: vi.fn().mockResolvedValue(0),
    createMany: vi.fn().mockResolvedValue({ count: 1 }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
  appointment: {
    findUnique: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    findFirst: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue({ id: "apt-1", occurrences: [] }),
    update: vi.fn().mockResolvedValue({ id: "apt-1", occurrences: [] }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  appointmentOccurrence: {
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    count: vi.fn().mockResolvedValue(0),
  },
  $executeRaw: vi.fn().mockResolvedValue(1),
};

let warn: MockInstance;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-05-01T00:00:00Z"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  addBreadcrumb.mockClear();
  vi.clearAllMocks();
  mockIndexBuilds = 0;
  mockSpendMs = 0;

  (prisma.$transaction as Mock).mockImplementation(
    async (callback: (tx: unknown) => unknown) => callback(mockTx),
  );
  base.appointment = mockTx.appointment;
  base.class.findUnique = mockTx.class.findUnique;
  base.rescheduleRequest.findFirst.mockResolvedValue(null);

  mockValidateFn.mockResolvedValue({ isValid: true, errors: [], warnings: [] });
  mockRevalidateConflictsFn.mockResolvedValue({
    isValid: true,
    errors: [],
    warnings: [],
  });
});

afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

const budgetWarnings = () =>
  warn.mock.calls.filter((call) =>
    String(call[0]).includes("availability search hit its time budget"),
  );

/** Every occurrence row the write transaction was handed. */
function placedOccurrences(): { startsAt: Date }[] {
  return mockTx.appointment.create.mock.calls.flatMap(
    (call) =>
      (
        call[0] as {
          data?: { occurrences?: { create?: { startsAt: Date }[] } };
        }
      ).data?.occurrences?.create ?? [],
  );
}

describe("the merged custom-availability index", () => {
  it("answers containment exactly as the per-row scan did", () => {
    const index = buildAvailabilityIndex([
      {
        startsAt: at("2026-09-20T09:00:00Z"),
        endsAt: at("2026-09-20T11:00:00Z"),
      },
    ]);
    // Fits whole, the last atom that fits, and the row's exact edges.
    expect(indexCoversAtom(index, at("2026-09-20T09:00:00Z").getTime())).toBe(
      true,
    );
    expect(indexCoversAtom(index, at("2026-09-20T10:30:00Z").getTime())).toBe(
      true,
    );
    expect(indexCoversAtom(index, at("2026-09-20T08:30:00Z").getTime())).toBe(
      false,
    );
    // One millisecond past the end is outside — the atom must fit WHOLE.
    expect(
      indexCoversAtom(index, at("2026-09-20T10:30:00Z").getTime() + 1),
    ).toBe(false);
  });

  it("folds overlapping rows and leaves back-to-back ones separate", () => {
    const merged = buildAvailabilityIndex([
      {
        startsAt: at("2026-09-20T12:00:00Z"),
        endsAt: at("2026-09-20T13:00:00Z"),
      },
      {
        startsAt: at("2026-09-20T09:00:00Z"),
        endsAt: at("2026-09-20T10:00:00Z"),
      },
      {
        startsAt: at("2026-09-20T09:30:00Z"),
        endsAt: at("2026-09-20T11:00:00Z"),
      },
    ]);
    expect(merged).toEqual([
      [
        at("2026-09-20T09:00:00Z").getTime(),
        at("2026-09-20T11:00:00Z").getTime(),
      ],
      [
        at("2026-09-20T12:00:00Z").getTime(),
        at("2026-09-20T13:00:00Z").getTime(),
      ],
    ]);
    // An atom spanning the SEAM of two back-to-back rows is still refused: the
    // scan this replaces tested ONE row at a time, and a merge that crossed the
    // seam would silently widen what an expert published.
    expect(indexCoversAtom(merged, at("2026-09-20T11:30:00Z").getTime())).toBe(
      false,
    );
  });

  it("drops a malformed row instead of throwing on it", () => {
    const index = buildAvailabilityIndex([
      { startsAt: "not-a-date", endsAt: at("2026-09-20T11:00:00Z") },
      {
        startsAt: at("2026-09-20T11:00:00Z"),
        endsAt: at("2026-09-20T09:00:00Z"),
      },
      {
        startsAt: at("2026-09-20T09:00:00Z"),
        endsAt: at("2026-09-20T11:00:00Z"),
      },
    ]);
    expect(index).toHaveLength(1);
    expect(indexCoversAtom(index, at("2026-09-20T09:00:00Z").getTime())).toBe(
      true,
    );
  });

  it("is built ONCE per allocation, not once per candidate", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      classWith(customRows("2025-06-01T09:00:00.000Z", 30)),
    );

    await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    // 8 sessions over 30 published days, each day walked row by row and start by
    // start: the old arm re-scanned every row on every one of those candidates.
    // The index is still built exactly once.
    expect(mockIndexBuilds).toBe(1);
  });
});

describe("the search's time budget", () => {
  it("stops the day walk and answers SEARCH_TIMEOUT, not a shortage", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      classWith(customRows("2025-06-01T09:00:00.000Z", 120)),
    );
    // The first index build — the first work the sweep does — costs more than
    // the whole budget.
    mockSpendMs = 30_000;

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("SEARCH_TIMEOUT");
    expect(result.httpStatus).toBe(503);
    expect(result.error).toMatch(/try again/i);
    expect(result.placeableSessions).toBeUndefined();
    expect(mockTx.appointment.create).not.toHaveBeenCalled();
    // A warning that ships (not an expected info event Sentry drops).
    expect(mockReportSentryError).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: "SEARCH_TIMEOUT" }),
      expect.objectContaining({ expected: false, level: "warning" }),
    );
  });

  it("says it spent the budget, once, with the expert and event named", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      classWith(customRows("2025-06-01T09:00:00.000Z", 120)),
    );
    mockSpendMs = 30_000;

    await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    // Without this the truncated walk is indistinguishable from a genuinely full
    // calendar, and the next thing anyone would do is widen the search again.
    expect(budgetWarnings()).toHaveLength(1);
    expect(budgetWarnings()[0][1]).toMatchObject({
      budgetMs: 10_000,
      expertUserId: "expert-user-1",
      expertProfileId: "expert-profile-1",
      eventType: "class",
      eventId: "class-1",
      customRows: 120,
    });
    expect(addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "scheduling",
        level: "warning",
        data: expect.objectContaining({ eventId: "class-1" }),
      }),
    );
  });

  it("places nothing on a truncated search, even with allowPartial", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      classWith(customRows("2025-06-01T09:00:00.000Z", 120)),
    );
    mockSpendMs = 30_000;

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
      allowPartial: true,
    });

    // A partial plan from a walk that never saw the whole window would not be
    // the earliest fit; the expert retries or picks the times by hand.
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe("SEARCH_TIMEOUT");
    expect(placedOccurrences()).toHaveLength(0);
  });

  it("is never consulted when the search is cheap", async () => {
    mockTx.class.findUnique.mockResolvedValue(
      classWith(customRows("2025-06-01T09:00:00.000Z", 120)),
    );
    mockSpendMs = 0;

    const result = await allocate({
      eventType: "class",
      eventId: "class-1",
      mode: "auto",
    });

    expect(result.success).toBe(true);
    expect(result.partial).toBeUndefined();
    expect(placedOccurrences()).toHaveLength(8);
    expect(budgetWarnings()).toHaveLength(0);
  });
});

describe("createSearchBudget", () => {
  it("is an injectable ceiling, so exhaustion is testable without waiting", () => {
    let now = 1_000;
    const budget = createSearchBudget(500, () => now);
    expect(budget.exhausted()).toBe(false);
    expect(budget.spentMs()).toBe(0);
    now = 1_499;
    expect(budget.exhausted()).toBe(false);
    now = 1_501;
    expect(budget.exhausted()).toBe(true);
    expect(budget.spentMs()).toBe(501);
    expect(budget.limitMs).toBe(500);
  });

  it("defaults to Date.now, which is what the allocator passes", () => {
    const budget = createSearchBudget(10_000);
    expect(budget.exhausted()).toBe(false);
    vi.setSystemTime(Date.now() + 10_001);
    expect(budget.exhausted()).toBe(true);
  });
});
