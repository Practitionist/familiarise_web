/**
 * @vitest-environment node
 */

/**
 * A session parked for ops more than 7 days is escalated once per new id per
 * day, naming how many hold an ended plan's settlement. No money moves.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockStanding = vi.hoisted(() =>
  vi.fn(async (_args: unknown, report?: () => void): Promise<boolean> => {
    report?.();
    return true;
  }),
);
const mockSentry = vi.hoisted(() => vi.fn());

vi.mock("../../lib/observability/standing-finding", () => ({
  reportStandingFinding: (args: unknown, report?: () => void) =>
    mockStanding(args, report),
}));
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryMessage: (...a: unknown[]) => mockSentry(...a),
}));

import {
  agedNeedsHumanWhere,
  isAgedNeedsHuman,
  needsHumanWhere,
  NEEDS_HUMAN_ESCALATE_DAYS,
} from "@/lib/booking/misses";
import {
  escalateAgedNeedsHuman,
  readOutcomeQueueAge,
} from "@/lib/booking/session-outcome-sweep";

const NOW = new Date("2026-11-09T12:00:00Z");
const CUTOFF = new Date(NOW.getTime() - 7 * 24 * 3_600_000);

beforeEach(() => vi.clearAllMocks());

it("ages from the verdict, or from the call's end when none was written", () => {
  expect(NEEDS_HUMAN_ESCALATE_DAYS).toBe(7);
  expect(agedNeedsHumanWhere(NOW)).toEqual({
    AND: [
      needsHumanWhere(NOW),
      {
        OR: [
          { outcomeAt: { lt: CUTOFF } },
          { outcomeAt: null, endsAt: { lt: CUTOFF } },
        ],
      },
    ],
  });
  const before = new Date(CUTOFF.getTime() - 1);
  expect(isAgedNeedsHuman({ outcomeAt: before, endsAt: NOW }, NOW)).toBe(true);
  expect(isAgedNeedsHuman({ outcomeAt: null, endsAt: before }, NOW)).toBe(true);
  expect(isAgedNeedsHuman({ outcomeAt: NOW, endsAt: before }, NOW)).toBe(false);
});

it("escalates aged sessions as a standing finding with one Sentry warning", async () => {
  const count = vi
    .fn()
    .mockResolvedValueOnce(3) // aged
    .mockResolvedValueOnce(2); // on an ended plan
  const db = {
    appointmentOccurrence: {
      count,
      findMany: vi.fn(async () => [{ id: "o1" }, { id: "o2" }, { id: "o3" }]),
    },
  };

  expect(await escalateAgedNeedsHuman(db as never, NOW)).toBe(3);

  expect(mockStanding).toHaveBeenCalledWith(
    {
      key: "session-outcome-sweep:needs-human-escalation",
      ids: ["o1", "o2", "o3", "count:3"],
      message:
        "3 session(s) waited over 7 days for an ops decision; 2 hold an ended plan's settlement",
    },
    expect.any(Function),
  );
  expect(mockSentry).toHaveBeenCalledTimes(1);
  const [, blockingQuery] = count.mock.calls as unknown as [
    unknown,
    [{ where: { AND: unknown[] } }],
  ];
  expect(blockingQuery[0].where.AND[1]).toEqual({
    appointment: { mentorship: { planEndsAt: { lte: NOW } } },
  });
});

it("reports nothing when no session has waited 7 days", async () => {
  const db = {
    appointmentOccurrence: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(),
    },
  };
  expect(await escalateAgedNeedsHuman(db as never, NOW)).toBe(0);
  expect(mockStanding).not.toHaveBeenCalled();
});

it("reports the queue's age: the oldest undecided session, and how many wait for a person and for how long", async () => {
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
  const undecided = { completionStatus: "SCHEDULED" as const };
  const findFirst = vi.fn(
    async ({
      where,
    }: {
      where: { AND?: [unknown, { outcomeAt: unknown }] };
    }) => {
      if (where === undecided) return { endsAt: minutesAgo(400) };
      // The waiting list splits on whether a verdict was written.
      return where.AND?.[1].outcomeAt === null
        ? { endsAt: minutesAgo(9000) }
        : { outcomeAt: minutesAgo(3000) };
    },
  );
  const db = { appointmentOccurrence: { findFirst, count: async () => 7 } };

  expect(await readOutcomeQueueAge(db as never, NOW, undecided)).toEqual({
    oldestUndecidedMinutes: 400,
    needsHuman: 7,
    // A session with no verdict waits from its booked end.
    oldestNeedsHumanMinutes: 9000,
  });

  const empty = {
    appointmentOccurrence: {
      findFirst: async () => null,
      count: async () => 0,
    },
  };
  expect(await readOutcomeQueueAge(empty as never, NOW, undecided)).toEqual({
    oldestUndecidedMinutes: null,
    needsHuman: 0,
    oldestNeedsHumanMinutes: null,
  });
});
