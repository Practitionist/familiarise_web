// @vitest-environment node
/** How many extra sessions a class may have and when one may run; and what happens to them when the class ends. */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import type { Tx } from "@/lib/prisma";
import {
  extraSessionTimeRefusal,
  extraSessionUse,
} from "@/lib/booking/extra-session-rules";
import { transitionClassEvent } from "@/lib/booking/transitions";
import { memTable, type Row } from "../fixtures/mem-db.vt";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-23T10:00:00.000Z");
const after = (ms: number) => new Date(NOW.getTime() + ms);

describe("how many extras a class may have", () => {
  const placed = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  it.each([
    [0, 0],
    [1, 1],
    [4, 1],
    [5, 2],
    [10, 3],
    [15, 4],
    [16, 4],
  ])("allows, for %i sold sessions, %i", (sold, allowed) => {
    expect(extraSessionUse(placed(sold), [])).toMatchObject({
      allowed,
      used: 0,
    });
  });

  it("counts a sold session once, whatever make-ups it had", () => {
    expect(extraSessionUse([1, 2, 2, 3, 4], []).allowed).toBe(1);
  });

  const extra = (over: Partial<Row>) =>
    ({
      ordinal: 1,
      startsAt: after(-DAY),
      completionStatus: "COMPLETED",
      deletedAt: null,
      ...over,
    }) as never;

  it("gives a place back only for a cancel before the start, and never a number", () => {
    const extras = [
      extra({ ordinal: 1 }),
      extra({
        ordinal: 2,
        completionStatus: "CANCELLED",
        startsAt: after(-DAY),
        deletedAt: after(-DAY - HOUR),
      }),
      extra({
        ordinal: 3,
        completionStatus: "CANCELLED",
        startsAt: after(-DAY),
        deletedAt: after(-DAY + 1),
      }),
      extra({
        ordinal: 4,
        completionStatus: "SCHEDULED",
        startsAt: after(DAY),
      }),
    ];
    expect(extraSessionUse(placed(16), extras)).toEqual({
      allowed: 4,
      used: 3,
      nextOrdinal: 5,
    });
  });
});

describe("when an extra may run", () => {
  const lastSoldEndsAt = after(10 * DAY);
  const refusal = (startsAt: Date) =>
    extraSessionTimeRefusal({ startsAt, lastSoldEndsAt, now: NOW });

  it("needs 24 hours' notice, exactly 24 being enough", () => {
    expect(refusal(after(DAY - HOUR / 2))).toMatch(/24 hours/);
    expect(refusal(after(DAY))).toBeNull();
  });

  it("starts on the half hour", () => {
    expect(refusal(after(2 * DAY + 60_000))).toMatch(/half hour/);
  });

  it("starts at most 14 days after the last sold session ends", () => {
    expect(refusal(after(24 * DAY))).toBeNull();
    expect(refusal(after(24 * DAY + HOUR / 2))).toMatch(/14 days/);
  });
});

describe("extras when their class ends", () => {
  async function classMoves(to: "CANCELLED" | "COMPLETED") {
    const appointment = { extraOfAppointmentId: "class-booking" };
    const row = (id: string, startsAt: Date, over: Row = {}): Row => ({
      id,
      appointmentId: id,
      appointment,
      startsAt,
      isTentative: false,
      deletedAt: null,
      completionStatus: "SCHEDULED",
      ...over,
    });
    const sessions = memTable([
      row("ahead", after(DAY)),
      row("under-way", after(-HOUR / 2)),
      row("held", after(-DAY), { completionStatus: "COMPLETED" }),
      row("other-class", after(DAY), {
        appointment: { extraOfAppointmentId: "another" },
      }),
      row("sold", after(DAY), { appointment: { extraOfAppointmentId: null } }),
    ]);
    await transitionClassEvent(
      {
        class: memTable([
          {
            id: "class-1",
            status: "SCHEDULED",
            appointment: { id: "class-booking", deletedAt: null },
          },
        ]),
        appointmentOccurrence: sessions,
        bookingStatusHistory: memTable([]),
      } as unknown as Tx,
      { where: { id: "class-1" }, to, at: NOW },
    );
    return sessions.rows
      .filter((s) => s.completionStatus === "CANCELLED")
      .map((s) => s.id);
  }

  it("cancels only the ones still ahead when the class is cancelled", async () => {
    expect(await classMoves("CANCELLED")).toEqual(["ahead"]);
  });

  it("leaves every one of them when the class completes", async () => {
    expect(await classMoves("COMPLETED")).toEqual([]);
  });
});
