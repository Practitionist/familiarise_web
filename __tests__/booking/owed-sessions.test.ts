/**
 * Paid sessions without a time, counted against the open hours all plans share.
 */
import { describe, expect, it, vi } from "vitest";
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

  it("moves one plan to another day when that lets a second plan fit", () => {
    // One free hour on each of Mon 4 to Sat 9 Jan; the second plan already holds Saturday.
    const days = ["04", "05", "06", "07", "08", "09"];
    const free = days.map((d) => evening(`2027-01-${d}`, 1));
    const span = {
      fromMs: at("2027-01-04T00:00:00"),
      toMs: at("2027-01-11T00:00:00"),
    };
    const first = week(5, span);
    const second = week(4, {
      ...span,
      placedStarts: [at("2027-01-09T11:00:00")],
    });
    expect(countOwedThatFit(free, [first, second])).toBe(6);
    expect(countOwedThatFit(free, [second, first])).toBe(6);
  });

  it("finds the most that fit in every small arrangement of two or three plans", () => {
    const days = ["2026-12-29", "2026-12-30", "2026-12-31"];
    // Every way to seat the plans one by one, trying each day and leaving gaps.
    const best = (open: number[], plans: number[][], counts: number[]) => {
      const step = (p: number, d: number, left: number[], owed: number) => {
        if (p === plans.length) return 0;
        if (d === days.length || owed === 0) {
          return step(p + 1, 0, left, counts[p + 1] ?? 0);
        }
        let most: number = step(p, d + 1, left, owed);
        if (plans[p].includes(d) && left[d] > 0) {
          const next = left.map((n, i) => (i === d ? n - 1 : n));
          most = Math.max(most, 1 + step(p, d + 1, next, owed - 1));
        }
        return most;
      };
      return step(0, 0, open, counts[0]);
    };
    const subsets = [[0, 1, 2], [0, 1], [1, 2], [0]];
    for (const a of [0, 1, 2])
      for (const b of [0, 1, 2])
        for (const c of [0, 1])
          for (const p of subsets)
            for (const q of subsets)
              for (const counts of [
                [1, 2, 1],
                [2, 2, 2],
                [3, 1, 2],
              ]) {
                const plans = [p, q, [0, 2]];
                const open = [a, b, c];
                const free = open.flatMap((n, d) =>
                  n > 0 ? [evening(days[d], n)] : [],
                );
                const owed = plans.map((on, i) =>
                  week(counts[i], {
                    placedStarts: days
                      .filter((_, d) => !on.includes(d))
                      .map((d) => at(`${d}T09:00:00`)),
                  }),
                );
                expect(countOwedThatFit(free, owed)).toBe(
                  best(open, plans, counts),
                );
              }
  });

  it("starts the second night's session where the first one leaves room for it", () => {
    // Open 21:00 to 02:00: back to back is 21:00 and 23:00, both on the first day.
    const night = {
      startMs: at("2026-12-29T21:00:00"),
      endMs: at("2026-12-30T02:00:00"),
    };
    expect(countOwedThatFit([night], [week(2, { sessionMinutes: 120 })])).toBe(
      2,
    );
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
  const read = (occurrences: ReturnType<typeof session>[], readAt = now) =>
    readOwedWeeks(
      {
        mentorship: {
          findMany: vi.fn().mockResolvedValue([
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
        notBeforeMs: readAt.getTime(),
        untilMs: readAt.getTime() + 28 * 24 * HOUR,
        now: readAt,
      },
    );

  it("splits what a plan owes over its own weeks and stops at the plan's end", async () => {
    const weeks = await read([]);
    expect(weeks.map((w) => w.count)).toEqual([3, 3]);
    expect(weeks[1].fromMs).toBe(at("2026-12-29T00:00:00"));
    expect(weeks[1].toMs).toBe(at("2027-01-05T00:00:00"));
  });

  it("owes no more than one session for each day left in the plan week", async () => {
    // Sunday 3 January at noon: only Sunday and Monday are left before the plan ends.
    const weeks = await read([], new Date(at("2027-01-03T12:00:00")));
    expect(weeks.map((w) => w.count)).toEqual([2]);
  });

  it("owes a voided session again in its own week", async () => {
    const weeks = await read([
      { ...session("2026-12-23"), completionStatus: "VOIDED" },
      session("2026-12-24"),
      session("2026-12-25"),
    ]);
    expect(weeks.map((w) => w.count)).toEqual([1, 3]);
  });

  it("owes only the second week once the first is placed", async () => {
    const weeks = await read(
      ["2026-12-23", "2026-12-24", "2026-12-25"].map(session),
    );
    expect(weeks.map((w) => w.count)).toEqual([3]);
    expect(weeks[0].fromMs).toBe(at("2026-12-29T00:00:00"));
  });
});
