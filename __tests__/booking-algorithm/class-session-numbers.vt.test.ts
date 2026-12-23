/**
 * After a save on an unsold class its sessions are numbered in date order, so
 * "Session 2" is the second session by date for every reader of the number.
 * A session that has started or been delivered keeps its number, and a class
 * holding a cancelled, voided or released row keeps every number.
 */

import { describe, expect, it, vi } from "vitest";
import "./setup.vt";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import {
  classSessionNumbers,
  numberClassSessionsInTx,
} from "@/lib/booking/allocation/commit/number-class-sessions";
import type { AppointmentWithSlots } from "@/lib/booking/allocation/types";
import type { Tx } from "@/lib/prisma";

const NOW = new Date("2027-06-01T00:00:00.000Z");
const june = (day: number) =>
  new Date(`2027-06-${String(day).padStart(2, "0")}T10:00:00.000Z`);

function session(
  id: string,
  ordinal: number,
  startsAt: Date,
  over: Record<string, unknown> = {},
) {
  return {
    id,
    ordinal,
    startsAt,
    completionStatus: "SCHEDULED",
    deletedAt: null,
    ...over,
  };
}

const numbersOf = (rows: ReturnType<typeof session>[]) =>
  Object.fromEntries(classSessionNumbers(rows, NOW));

describe("classSessionNumbers", () => {
  it("numbers sessions added between saved ones in date order", () => {
    // Saved 6 and 27 June as 1 and 2, then added 13 and 20 June as 3 and 4.
    expect(
      numbersOf([
        session("jun-6", 1, june(6)),
        session("jun-27", 2, june(27)),
        session("jun-13", 3, june(13)),
        session("jun-20", 4, june(20)),
      ]),
    ).toEqual({ "jun-27": 4, "jun-13": 2, "jun-20": 3 });
  });

  it("changes nothing when the numbers already follow the dates", () => {
    expect(
      numbersOf([
        session("a", 1, june(6)),
        session("b", 2, june(13)),
        session("c", 3, june(20)),
      ]),
    ).toEqual({});
  });

  it("closes a gap left by a replaced session", () => {
    expect(
      numbersOf([session("a", 1, june(6)), session("c", 3, june(20))]),
    ).toEqual({ c: 2 });
  });

  it("keeps the number of a session that has started or been delivered", () => {
    const delivered = session("done", 2, new Date("2027-05-20T10:00:00Z"), {
      completionStatus: "COMPLETED",
    });
    const started = session("started", 4, new Date("2027-05-31T23:30:00Z"));
    expect(
      numbersOf([
        delivered,
        started,
        session("late", 1, june(20)),
        session("early", 3, june(6)),
      ]),
    ).toEqual({ early: 1, late: 3 });
  });

  it.each(["CANCELLED", "VOIDED", "RESCHEDULED"])(
    "leaves every number alone while a %s row holds one",
    (completionStatus) => {
      expect(
        numbersOf([
          session("a", 1, june(27)),
          session("b", 2, june(6)),
          session("tied", 3, june(13), { completionStatus }),
        ]),
      ).toEqual({});
    },
  );

  it("ignores a tombstoned row", () => {
    expect(
      numbersOf([
        session("gone", 1, june(6), { deletedAt: NOW }),
        session("a", 2, june(13)),
      ]),
    ).toEqual({ a: 1 });
  });
});

describe("numberClassSessionsInTx", () => {
  const wrapper = () =>
    ({
      id: "apt-class",
      occurrences: [
        session("jun-6", 1, june(6)),
        session("jun-27", 2, june(27)),
        session("jun-13", 3, june(13)),
        session("jun-20", 4, june(20)),
      ],
    }) as unknown as AppointmentWithSlots;
  const txWith = (learnerRows: number) => ({
    appointmentParticipant: { count: vi.fn().mockResolvedValue(learnerRows) },
    appointmentOccurrence: {
      updateMany: vi.fn().mockResolvedValue({ count: 3 }),
    },
    $executeRaw: vi.fn().mockResolvedValue(3),
  });

  it("moves the changing rows off their numbers, then writes the new ones", async () => {
    const tx = txWith(0);
    const booking = wrapper();

    await numberClassSessionsInTx(tx as unknown as Tx, booking, NOW);

    // In date order, as the numbers are handed out.
    const ids = ["jun-13", "jun-20", "jun-27"];
    expect(tx.appointmentOccurrence.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ids } },
      data: { ordinal: { multiply: -1 } },
    });
    const statement = tx.$executeRaw.mock.calls[0][0] as { values: unknown[] };
    expect(statement.values).toEqual([ids, [2, 3, 4]]);
    expect(
      tx.appointmentOccurrence.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(tx.$executeRaw.mock.invocationCallOrder[0]);
    // The rows the caller returns carry the numbers that were written.
    expect(booking.occurrences.map((row) => [row.id, row.ordinal])).toEqual([
      ["jun-6", 1],
      ["jun-27", 4],
      ["jun-13", 2],
      ["jun-20", 3],
    ]);
  });

  it("writes nothing for a class that has ever had a learner seat", async () => {
    const tx = txWith(1);
    const booking = wrapper();

    await numberClassSessionsInTx(tx as unknown as Tx, booking, NOW);

    expect(tx.appointmentParticipant.count).toHaveBeenCalledWith({
      where: { appointmentId: "apt-class", role: "LEARNER" },
    });
    expect(tx.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(booking.occurrences.map((row) => row.ordinal)).toEqual([1, 2, 3, 4]);
  });

  it("reads and writes nothing when the numbers already follow the dates", async () => {
    const tx = txWith(0);
    const booking = {
      id: "apt-class",
      occurrences: [session("a", 1, june(6)), session("b", 2, june(13))],
    } as unknown as AppointmentWithSlots;

    await numberClassSessionsInTx(tx as unknown as Tx, booking, NOW);

    expect(tx.appointmentParticipant.count).not.toHaveBeenCalled();
    expect(tx.appointmentOccurrence.updateMany).not.toHaveBeenCalled();
  });
});
