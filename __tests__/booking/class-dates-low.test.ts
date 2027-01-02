/**
 * @vitest-environment node
 */

/** The host of a sold class hears when its dates run low: once a stage, one message a day, never when all are dated. */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockBell = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => null));
vi.mock("../../lib/novu/stage-bell", () => ({ stageBell: mockBell }));
const mockEmail = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => []));
vi.mock("../../lib/email/senders/booking", () => ({
  stageClassDatesLowEmail: mockEmail,
}));

import type { PrismaLike, Tx } from "@/lib/prisma";
import { dueClassOf, remindClassDatesLow } from "@/lib/booking/class-dates-low";

const DAY = 86_400_000;
// 10:00 in India.
const NOW = new Date("2026-12-28T04:30:00Z");
const inDays = (days: number, from = NOW) =>
  new Date(from.getTime() + days * DAY);

/** A class whose seat bought `total` sessions, one dated on each given day from NOW. */
function classRow(id: string, days: number[], total = 12) {
  return {
    id,
    schedulingPeriodEndsAt: inDays(90),
    classPlan: {
      title: `Class ${id}`,
      expertProfile: {
        id: "ep-1",
        user: { id: "host", timezone: "Asia/Kolkata" },
      },
    },
    appointment: {
      id: `appt-${id}`,
      participants: [
        {
          role: "LEARNER",
          status: "CONFIRMED",
          sessionsSold: Array.from({ length: total }, (_, i) => i + 1),
        },
      ],
      occurrences: days.map((d, i) => ({
        ordinal: i + 1,
        isTentative: false,
        startsAt: inDays(d),
        completionStatus: d > 0 ? "SCHEDULED" : "COMPLETED",
        hostCancelledAt: null as Date | null,
      })),
    },
  };
}
type Row = ReturnType<typeof classRow>;
const due = (row: Row, now = NOW) =>
  dueClassOf(row as unknown as Parameters<typeof dueClassOf>[0], now);

describe("when a class is due a reminder", () => {
  it.each([
    [[-7, 15], null],
    [[-7, 14], null],
    [[-7, 13.9], 14],
    [[-7, 7], 14],
    [[-7, 6.9], 7],
    [[-14, -7], 0],
  ])("dates on days %j: stage %s", (days, stage) => {
    const row = classRow("a", days);
    expect(due(row)?.claimKey.split(":")[1] ?? null).toBe(
      stage === null ? null : String(stage),
    );
  });

  it("is never due while every session it sold has a date", () => {
    expect(due(classRow("a", [-7, 2], 2))).toBeNull();
    expect(due(classRow("a", [-14, -7], 2))).toBeNull();
  });

  it("counts a session and its make-up once", () => {
    const row = classRow("a", [-7, -5, 3], 3);
    row.appointment.occurrences[0].hostCancelledAt = NOW;
    row.appointment.occurrences[1].ordinal = 1;
    row.appointment.occurrences[2].ordinal = 2;
    expect(due(row)).toMatchObject({ undated: 1 });
  });

  it("starts again once dates are added", () => {
    const before = due(classRow("a", [5]))!.claimKey;
    expect(due(classRow("a", [5, 6]))!.claimKey).not.toBe(before);
  });
});

/** The rows a run reads and the claims it keeps, which a second run sees. */
function world(rows: Row[], quiet = false) {
  const claims: { key: string; userId: string }[] = [];
  const createMany = async ({
    data,
  }: {
    data: { key: string; userId: string } | { key: string; userId: string }[];
  }) => {
    const fresh = [data]
      .flat()
      .filter((d) => !claims.some((c) => c.key === d.key));
    claims.push(...fresh);
    return { count: fresh.length };
  };
  const db = {
    class: { findMany: async () => rows },
    idempotencyRecord: { findMany: async () => claims, createMany },
    notificationPreference: {
      findMany: async () =>
        quiet
          ? [
              {
                userId: "host",
                quietHoursStart: "09:00",
                quietHoursEnd: "11:00",
                quietHoursTimezone: "Asia/Kolkata",
              },
            ]
          : [],
    },
  };
  return (now = NOW) =>
    remindClassDatesLow({
      db: db as unknown as PrismaLike,
      now,
      inTx: (write) => write(db as unknown as Tx),
      pastDeadline: () => false,
    });
}

describe("the reminder", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is one bell and one email a day for every class due, and is not repeated for the same stage", async () => {
    const run = world([classRow("a", [-7, 5]), classRow("b", [-14, -7], 8)]);
    expect(await run()).toEqual({ sent: 1, errors: [] });
    expect(mockBell).toHaveBeenCalledTimes(1);
    expect(mockBell.mock.calls[0][1]).toMatchObject({
      recipients: ["host"],
      payload: {
        summary:
          "Class a has dates until 2 Jan 2027. 10 of 12 sessions still need a date.\nClass b has no date ahead. 6 of 8 sessions still need a date.",
      },
    });
    expect(mockEmail).toHaveBeenCalledTimes(1);

    expect((await run()).sent).toBe(0);
    expect((await run(inDays(1))).sent).toBe(0);
    expect(mockBell).toHaveBeenCalledTimes(1);
  });

  it("keeps a class that becomes due later the same day for the next day", async () => {
    const rows = [classRow("a", [5])];
    const run = world(rows);
    await run();
    rows.push(classRow("b", [6]));
    expect((await run()).sent).toBe(0);
    expect((await run(inDays(1))).sent).toBe(1);
    expect(mockBell.mock.calls[1][1]).toMatchObject({
      payload: { summary: expect.stringMatching(/^Class b [^\n]*$/) },
    });
  });

  it("waits out the night and the host's quiet hours", async () => {
    const rows = [classRow("a", [5])];
    // 03:30 in India.
    expect((await world(rows)(new Date("2026-12-27T22:00:00Z"))).sent).toBe(0);
    expect((await world(rows, true)()).sent).toBe(0);
    expect(mockBell).not.toHaveBeenCalled();
  });
});
