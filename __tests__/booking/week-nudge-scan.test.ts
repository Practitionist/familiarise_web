/**
 * The reminder scan: the expert's own zone (their user's) decides when,
 * one bell and one email per expert list every plan due, and experts
 * are read from an hourly rotating offset, each with every plan, so nobody
 * past the budget is missed and no expert's group is split.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockPrisma = vi.hoisted(() => ({
  expertProfile: {
    count: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  mentorship: { findMany: vi.fn() },
  notificationPreference: { findMany: vi.fn() },
  notificationOutbox: { findMany: vi.fn() },
  emailOutbox: { findMany: vi.fn() },
  orgMembership: { findMany: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));
const mockNotify = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu/service", () => ({
  notifyUnplacedWeekNudge: (...args: unknown[]) => mockNotify(...args),
}));
const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1000 },
  MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE: "MENTORSHIP_WEEK_NUDGE",
  sendUnplacedWeekNudgeEmail: (...args: unknown[]) => mockSendEmail(...args),
  unplacedWeekNudgeEntityRef: (id: string, day: string) => `${id}:${day}`,
}));
const mockTellLearner = vi.hoisted(() =>
  vi.fn(async (_args: { key: string; learnerUserId: string }) => true),
);
vi.mock("../../lib/booking/plan-learner-notice", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/booking/plan-learner-notice")
  >("../../lib/booking/plan-learner-notice")),
  tellPlanLearner: (args: { key: string; learnerUserId: string }) =>
    mockTellLearner(args),
}));
const mockFinding = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: (...a: unknown[]) => mockFinding(...(a as [])),
}));
vi.mock("../../lib/novu/outbox", () => ({
  deriveTransactionId: (...args: unknown[]) => JSON.stringify(args),
}));

import {
  nudgeUnplacedPlanWeeks,
  rotationOffset,
} from "../../lib/booking/week-nudge";

const HOUR = 3_600_000;
// Mon 2 Mar 2026 00:00 IST; week 2 opens 8 Mar 18:30Z, which is 18:30 in
// London, so a London expert's ladder starts 9 Mar 09:00Z.
const START = new Date("2026-03-01T18:30:00.000Z");

const delivered = [0, 2, 4].map((day) => {
  const startsAt = new Date(START.getTime() + (day * 24 + 10) * HOUR);
  return {
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    completionStatus: "COMPLETED",
    isTentative: false,
    deletedAt: null,
  };
});

const sub = (id: string, learnerName: string, startDayOffset = 0) => ({
  id,
  sessionsTotal: 72,
  sessionsRefunded: 0,
  schedulingPeriodStartsAt: new Date(
    START.getTime() + startDayOffset * 24 * HOUR,
  ),
  schedulingTimezone: "Asia/Kolkata",
  planEndsAt: null,
  requestedBy: { userId: `learner-${id}`, user: { name: learnerName } },
  mentorshipPlan: {
    title: "Weekly coaching",
    totalSessions: 72,
    sessionsPerWeek: 3,
    durationInMonths: 6,
    expertProfile: {
      id: "cp-1",
      user: { id: "user-1", timezone: "Europe/London" },
    },
  },
  appointment: {
    id: `appt-${id}`,
    organizationId: null as string | null,
    payments: [{ legs: [{ source: "CARD" }] }],
    occurrences: delivered,
  },
});

/** The same plan, tagged to an organisation and paid from `source`. */
const orgPlan = (source: string) => {
  const plan = sub("sub-a", "Priya");
  return {
    ...plan,
    appointment: {
      ...plan.appointment,
      organizationId: "org-1",
      payments: [{ legs: [{ source }] }],
    },
  };
};

function runAt(iso: string) {
  vi.useFakeTimers({
    now: new Date(iso),
    toNotFake: ["nextTick", "setImmediate", "queueMicrotask", "setTimeout"],
  });
  return nudgeUnplacedPlanWeeks({ maxRequests: 1000 });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.expertProfile.count.mockResolvedValue(1);
  mockPrisma.expertProfile.findMany.mockResolvedValue([{ id: "cp-1" }]);
  mockPrisma.mentorship.findMany.mockResolvedValue([
    sub("sub-a", "Priya"),
    sub("sub-b", "Ravi"),
  ]);
  mockPrisma.notificationPreference.findMany.mockResolvedValue([]);
  mockPrisma.notificationOutbox.findMany.mockResolvedValue([]);
  mockPrisma.emailOutbox.findMany.mockResolvedValue([]);
  mockSendEmail.mockResolvedValue({ sent: 1, failed: 0 });
  mockPrisma.orgMembership.findMany.mockResolvedValue([
    { userId: "manager" },
    { userId: "owner" },
  ]);
});
afterEach(() => vi.useRealTimers());

it("waits for the expert's own morning, not the plan's zone", async () => {
  // 04:00 in London (09:30 in Kolkata, where the plan was bought).
  expect((await runAt("2026-03-09T04:00:00.000Z")).nudged).toBe(0);
  expect(mockNotify).not.toHaveBeenCalled();
  expect(mockSendEmail).not.toHaveBeenCalled();
});

it("sends one bell and one email per expert listing every plan due", async () => {
  expect((await runAt("2026-03-09T10:00:00.000Z")).nudged).toBe(1);
  expect(mockNotify).toHaveBeenCalledTimes(1);
  expect(mockNotify.mock.calls[0][1].weekSummary).toBe(
    "Priya's week 2 (3 sessions) and 1 more plan need session times this week.",
  );
  expect(mockSendEmail).toHaveBeenCalledTimes(1);
  expect(mockSendEmail.mock.calls[0][0]).toMatchObject({
    expertProfileId: "cp-1",
    localDay: "2026-03-09",
    weeks: [
      { learnerName: "Priya", number: 2, sessions: 3 },
      { learnerName: "Ravi", number: 2, sessions: 3 },
    ],
  });
});

it("holds the email and the bell while the expert is inside their quiet hours", async () => {
  mockPrisma.notificationPreference.findMany.mockResolvedValue([
    {
      userId: "user-1",
      quietHoursStart: "09:30",
      quietHoursEnd: "11:00",
      quietHoursTimezone: "Europe/London",
    },
  ]);

  expect((await runAt("2026-03-09T10:00:00.000Z")).nudged).toBe(0);
  expect(mockNotify).not.toHaveBeenCalled();
  expect(mockSendEmail).not.toHaveBeenCalled();
  expect(mockPrisma.notificationPreference.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { userId: { in: ["user-1"] }, quietHoursEnabled: true },
    }),
  );
});

it("enforces the displayed 22:00-08:00 window when the times were never saved", async () => {
  // 10:00 in London (inside the waking window) is 03:00 in Los Angeles.
  mockPrisma.notificationPreference.findMany.mockResolvedValue([
    {
      userId: "user-1",
      quietHoursStart: null,
      quietHoursEnd: null,
      quietHoursTimezone: "America/Los_Angeles",
    },
  ]);

  expect((await runAt("2026-03-09T10:00:00.000Z")).nudged).toBe(0);
  expect(mockNotify).not.toHaveBeenCalled();
  expect(mockSendEmail).not.toHaveBeenCalled();
});

describe("rotation", () => {
  it("starts at an offset that moves one budget an hour and wraps", () => {
    const hour = (h: number) => new Date(h * HOUR);
    expect(rotationOffset(800, 1000, hour(7))).toBe(0);
    expect(rotationOffset(2500, 1000, hour(0))).toBe(0);
    expect(rotationOffset(2500, 1000, hour(1))).toBe(1000);
    expect(rotationOffset(2500, 1000, hour(2))).toBe(2000);
    expect(rotationOffset(2500, 1000, hour(3))).toBe(500);
  });

  it("reads experts from the pivot to the end, then from the start", async () => {
    mockPrisma.expertProfile.count.mockResolvedValue(2500);
    mockPrisma.expertProfile.findFirst.mockResolvedValue({
      id: "cp-pivot",
    });
    mockPrisma.expertProfile.findMany.mockResolvedValue([]);
    const now = "2026-03-09T10:00:00.000Z";
    await runAt(now);
    const offset = rotationOffset(2500, 1000, new Date(now));
    expect(mockPrisma.expertProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ skip: offset, orderBy: { id: "asc" } }),
    );
    const segments = mockPrisma.expertProfile.findMany.mock.calls.map(
      ([args]) => args.where.AND[1],
    );
    expect(segments).toEqual([
      { id: { gte: "cp-pivot" } },
      { id: { lt: "cp-pivot" } },
    ]);
  });

  it("reads every plan of each selected expert, so a group is never split", async () => {
    // A tiny budget (one page of experts): the two plans still go together.
    mockPrisma.expertProfile.findMany.mockResolvedValue([{ id: "cp-1" }]);
    vi.useFakeTimers({
      now: new Date("2026-03-09T10:00:00.000Z"),
      toNotFake: ["nextTick", "setImmediate", "queueMicrotask", "setTimeout"],
    });
    expect((await nudgeUnplacedPlanWeeks({ maxRequests: 1 })).nudged).toBe(1);
    const { where, take } = mockPrisma.mentorship.findMany.mock.calls[0][0];
    expect(take).toBeUndefined();
    expect(where.AND[1]).toEqual({
      mentorshipPlan: { expertProfileId: { in: ["cp-1"] } },
    });
    expect(mockSendEmail.mock.calls[0][0].weeks).toEqual([
      expect.objectContaining({ learnerName: "Priya" }),
      expect.objectContaining({ learnerName: "Ravi" }),
    ]);
  });
});

it("reminds on the week's first day, however the plan was first scheduled", async () => {
  expect((await runAt("2026-03-09T10:00:00.000Z")).nudged).toBe(1);
  expect(mockSendEmail.mock.calls[0][0].weeks).toEqual([
    expect.objectContaining({ learnerName: "Priya" }),
    expect.objectContaining({ learnerName: "Ravi" }),
  ]);
});

it("never sends a reminder at 08:00 that would use up the day's batch", async () => {
  // Priya's plan is on day +1 of its week; Ravi's started a day later and is
  // on day 0 (due from 09:00). Both go out together at 09:00 London.
  mockPrisma.mentorship.findMany.mockResolvedValue([
    sub("sub-a", "Priya"),
    sub("sub-b", "Ravi", 1),
  ]);
  expect((await runAt("2026-03-10T08:00:00.000Z")).nudged).toBe(0);
  expect((await runAt("2026-03-10T09:00:00.000Z")).nudged).toBe(1);
  expect(mockSendEmail.mock.calls[0][0].weeks).toEqual([
    expect.objectContaining({ learnerName: "Priya" }),
    expect.objectContaining({ learnerName: "Ravi" }),
  ]);
});

it("reports a failed read instead of throwing into the expiry job", async () => {
  mockPrisma.notificationPreference.findMany.mockRejectedValue(
    new Error("db down"),
  );
  const result = await runAt("2026-03-09T10:00:00.000Z");
  expect(result.nudged).toBe(0);
  expect(result.errors).toEqual([
    expect.stringContaining("Week reminders stopped: Error: db down"),
  ]);
});

describe("the organisation that paid for the plan", () => {
  // The expert's third and last reminder of week 2: three days after 9 March.
  const LAST = "2026-03-12T10:00:00.000Z";
  const toldOperators = () =>
    mockNotify.mock.calls.filter(([, payload]) => payload.forOperators);

  it("tells each operator once, on the expert's last reminder of the week", async () => {
    mockPrisma.mentorship.findMany.mockResolvedValue([orgPlan("WALLET")]);
    await runAt("2026-03-09T10:00:00.000Z");
    expect(toldOperators()).toEqual([]);

    await runAt(LAST);
    expect(toldOperators()).toEqual(
      ["manager", "owner"].map((userId) => [
        userId,
        expect.objectContaining({
          scope: "org",
          organizationId: "org-1",
          weekSummary: "Priya's week 2 (3 sessions) still needs session times.",
          dashboardUrl: expect.stringContaining("/appointments/appt-sub-a"),
        }),
        "mentorship-week-operators:sub-a:2",
      ]),
    );
    // The booking's own expert and learner hear on their side, so they are never read as operators.
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: "org-1",
          organization: { status: "ACTIVE", deletedAt: null },
          userId: { notIn: ["user-1", "learner-sub-a"] },
        }),
      }),
    );
  });

  it("leaves out an operator already told and one inside their quiet hours", async () => {
    mockPrisma.mentorship.findMany.mockResolvedValue([orgPlan("INVOICE")]);
    mockPrisma.notificationPreference.findMany.mockResolvedValue([
      {
        userId: "manager",
        quietHoursStart: "09:30",
        quietHoursEnd: "11:00",
        quietHoursTimezone: "Europe/London",
      },
    ]);
    mockPrisma.notificationOutbox.findMany.mockImplementation(
      async ({ where }: { where: { transactionId: { in: string[] } } }) =>
        where.transactionId.in
          .filter((id) => id.includes("owner"))
          .map((transactionId) => ({ transactionId })),
    );
    await runAt(LAST);
    expect(toldOperators()).toEqual([]);
  });

  it("tells nobody when the learner's own card paid, whatever the booking is tagged", async () => {
    mockPrisma.mentorship.findMany.mockResolvedValue([orgPlan("CARD")]);
    await runAt(LAST);
    expect(toldOperators()).toEqual([]);
    expect(mockPrisma.orgMembership.findMany).not.toHaveBeenCalled();
  });

  it("still reminds the expert when the organisation's operators can't be read", async () => {
    mockPrisma.mentorship.findMany.mockResolvedValue([orgPlan("WALLET")]);
    mockPrisma.orgMembership.findMany.mockRejectedValue(new Error("down"));
    const run = await runAt(LAST);
    expect(run.nudged).toBe(1);
    expect(run.errors).toHaveLength(1);
  });
});

describe("a plan week that ended with sessions never placed", () => {
  /** Week 1 held `inWeekOne` of its 3 sessions; nothing is placed later. */
  const heldInWeekOne = (inWeekOne: number) => {
    const plan = sub("sub-a", "Priya");
    mockPrisma.mentorship.findMany.mockResolvedValue([
      {
        ...plan,
        appointment: {
          ...plan.appointment,
          occurrences: delivered.slice(0, inWeekOne),
        },
      },
    ]);
  };

  it("tells the learner once per week, the morning after, with the way to cancel, and nobody in operations", async () => {
    heldInWeekOne(1);
    await runAt("2026-03-09T09:30:00.000Z");
    expect(mockTellLearner).toHaveBeenCalledTimes(1);
    expect(mockTellLearner).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "mentorship-week-closed:sub-a:1",
        learnerUserId: "learner-sub-a",
        appointmentId: "appt-sub-a",
        notice: expect.objectContaining({
          content: expect.stringMatching(
            /Week 1 of Weekly coaching ended with 2 sessions .*cancel the plan from your booking/,
          ),
        }),
      }),
    );
    expect(mockFinding).toHaveBeenCalledWith(
      expect.objectContaining({ ids: [] }),
    );
  });

  it("tells operations after a second such week in a row", async () => {
    heldInWeekOne(1);
    await runAt("2026-03-16T09:30:00.000Z");
    expect(mockTellLearner).toHaveBeenCalledWith(
      expect.objectContaining({ key: "mentorship-week-closed:sub-a:2" }),
    );
    expect(mockFinding).toHaveBeenCalledWith(
      expect.objectContaining({ ids: ["sub-a:week:2"] }),
    );
  });

  it.each([
    ["the week was filled", 3, "2026-03-09T09:30:00.000Z"],
    ["it ended more than three days ago", 1, "2026-03-13T09:30:00.000Z"],
    ["it is night in the plan's zone", 1, "2026-03-08T20:00:00.000Z"],
  ])("says nothing when %s", async (_why, held, now) => {
    heldInWeekOne(held);
    await runAt(now);
    expect(mockTellLearner).not.toHaveBeenCalled();
  });
});
