/**
 * @vitest-environment node
 */

// Invariant: a class meets at most twice on one day of its scheduling zone,
// counted the same way for the series move, the make-up and the make-up picker.

import { describe, expect, it, vi } from "vitest";
import { assertClassDailyCap } from "@/lib/booking/class-daily-cap";
import { fullClassDays } from "@/lib/booking/class-day-counts";

const ZONE = "Asia/Kolkata";
const at = (iso: string) => new Date(iso);
const session = (
  id: string,
  iso: string,
  over: {
    completionStatus?: string;
    deletedAt?: Date | null;
    isTentative?: boolean;
  } = {},
) => ({
  id,
  startsAt: at(iso),
  completionStatus: "SCHEDULED",
  deletedAt: null,
  isTentative: false,
  ...over,
});

// 9 March in Kolkata: 04:30 and 12:30 UTC. 20:00 UTC is already 10 March there.
const morning = session("morning", "2030-03-09T04:30:00Z");
const evening = session("evening", "2030-03-09T12:30:00Z");
const nextDay = session("next-day", "2030-03-09T20:00:00Z");

describe("fullClassDays", () => {
  it("names a day of the scheduling zone that already holds two sessions", () => {
    expect([...fullClassDays([morning, evening, nextDay], ZONE)]).toEqual([
      "2030-03-09",
    ]);
    // One session on each Kolkata day, two on the same UTC day: the zone decides.
    expect([...fullClassDays([morning, nextDay], ZONE)]).toEqual([]);
    expect([...fullClassDays([morning, nextDay], "UTC")]).toEqual([
      "2030-03-09",
    ]);
  });

  it("counts only confirmed rows that still hold their time", () => {
    const gone = [
      session("cancelled", "2030-03-09T06:30:00Z", {
        completionStatus: "CANCELLED",
      }),
      session("moved", "2030-03-09T07:30:00Z", {
        completionStatus: "RESCHEDULED",
      }),
      session("removed", "2030-03-09T08:30:00Z", { deletedAt: new Date() }),
      session("held", "2030-03-09T09:30:00Z", { isTentative: true }),
    ];
    expect(fullClassDays([morning, ...gone], ZONE).size).toBe(0);
  });
});

describe("assertClassDailyCap", () => {
  const findMany = vi.fn();
  /** A transaction whose only read answers `rows`. */
  const txWith = (rows: ReturnType<typeof session>[]) => {
    findMany.mockResolvedValue(rows);
    return { appointmentOccurrence: { findMany } } as never;
  };
  const ADVICE = "Pick another day.";

  it("refuses a third session on a day and reads only confirmed, kept rows", async () => {
    await expect(
      assertClassDailyCap(
        txWith([morning, evening]),
        "apt-1",
        { movingIds: [], starts: [at("2030-03-09T15:00:00Z")] },
        ZONE,
        ADVICE,
      ),
    ).rejects.toMatchObject({
      code: "EVENT_TIME_INVALID",
      httpStatus: 400,
      message: "A class can meet at most 2 times a day. Pick another day.",
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { appointmentId: "apt-1", deletedAt: null, isTentative: false },
      }),
    );
  });

  it("allows a second session, and a session that leaves the day it moves on", async () => {
    await expect(
      assertClassDailyCap(
        txWith([morning]),
        "apt-1",
        { movingIds: [], starts: [at("2030-03-09T15:00:00Z")] },
        ZONE,
        ADVICE,
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertClassDailyCap(
        txWith([morning, evening]),
        "apt-1",
        { movingIds: ["evening"], starts: [at("2030-03-09T15:00:00Z")] },
        ZONE,
        ADVICE,
      ),
    ).resolves.toBeUndefined();
  });

  it("is not blocked by another day that already holds three sessions", async () => {
    // Three on 9 March, from before the cap applied to make-ups; the new start is on 12 March.
    const third = session("third", "2030-03-09T08:30:00Z");
    await expect(
      assertClassDailyCap(
        txWith([morning, evening, third]),
        "apt-1",
        { movingIds: [], starts: [at("2030-03-12T04:30:00Z")] },
        ZONE,
        ADVICE,
      ),
    ).resolves.toBeUndefined();
  });
});
