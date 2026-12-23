/**
 * Paid sessions without a time, counted against the open hours all plans share.
 */
import type { TimeSpan } from "@/lib/booking/feasibility";
import {
  countOwedThatFit,
  readOwedWeeks,
  type OwedWeek,
} from "@/lib/booking/owed-sessions";

const HOUR = 3_600_000;
const IST = "Asia/Kolkata";
const at = (iso: string) => Date.parse(`${iso}+05:30`);
const evening = (day: string, hours = 2): TimeSpan => ({
  startMs: at(`${day}T18:00:00`),
  endMs: at(`${day}T18:00:00`) + hours * HOUR,
});
const week = (count: number, over: Partial<OwedWeek> = {}): OwedWeek => ({
  fromMs: at("2026-12-29T00:00:00"),
  toMs: at("2027-01-05T00:00:00"),
  zone: IST,
  sessionMinutes: 60,
  count,
  placedStarts: [],
  ...over,
});

describe("countOwedThatFit", () => {
  it("finds the shortage two plans make together that neither makes alone", () => {
    const free = [evening("2026-12-29"), evening("2026-12-31")];
    expect(countOwedThatFit(free, [week(2)])).toBe(2);
    expect(countOwedThatFit(free, [week(3), week(3)])).toBe(4);
  });

  it("keeps a day with one opening for the plan that needs it", () => {
    const free = [evening("2026-12-29", 1), evening("2026-12-31", 2)];
    expect(countOwedThatFit(free, [week(1), week(2)])).toBe(3);
  });

  it("does not use a day the plan already has a session on", () => {
    const free = [evening("2026-12-29"), evening("2026-12-31")];
    const placed = week(2, { placedStarts: [at("2026-12-29T10:00:00")] });
    expect(countOwedThatFit(free, [placed])).toBe(1);
  });

  it("does not use time after the plan week ends", () => {
    expect(countOwedThatFit([evening("2027-01-05")], [week(1)])).toBe(0);
  });
});

describe("readOwedWeeks", () => {
  const now = new Date(at("2026-12-22T12:00:00"));
  const session = (day: string) => ({
    startsAt: new Date(at(`${day}T18:00:00`)),
    endsAt: new Date(at(`${day}T19:00:00`)),
    completionStatus: "SCHEDULED",
    isTentative: false,
    deletedAt: null,
  });
  const read = (occurrences: ReturnType<typeof session>[]) =>
    readOwedWeeks(
      {
        mentorship: {
          findMany: jest.fn().mockResolvedValue([
            {
              schedulingPeriodStartsAt: now,
              schedulingTimezone: IST,
              planEndsAt: new Date(at("2027-01-05T00:00:00")),
              sessionsTotal: 6,
              sessionsPerWeek: 3,
              sessionMinutes: 60,
              sessionsRefunded: 0,
              mentorshipPlan: {
                totalSessions: 6,
                sessionsPerWeek: 3,
                durationInMonths: 1,
                sessionDurationInHours: 1,
              },
              appointment: { occurrences },
            },
          ]),
        },
      } as unknown as Parameters<typeof readOwedWeeks>[0],
      {
        expertProfileId: "e1",
        notBeforeMs: now.getTime(),
        untilMs: now.getTime() + 28 * 24 * HOUR,
        now,
      },
    );

  it("splits what a plan owes over its own weeks and stops at the plan's end", async () => {
    const weeks = await read([]);
    expect(weeks.map((w) => w.count)).toEqual([3, 3]);
    expect(weeks[1].fromMs).toBe(at("2026-12-29T00:00:00"));
    expect(weeks[1].toMs).toBe(at("2027-01-05T00:00:00"));
  });

  it("owes only the second week once the first is placed", async () => {
    const weeks = await read(
      ["2026-12-23", "2026-12-24", "2026-12-25"].map(session),
    );
    expect(weeks.map((w) => w.count)).toEqual([3]);
    expect(weeks[0].fromMs).toBe(at("2026-12-29T00:00:00"));
  });
});
