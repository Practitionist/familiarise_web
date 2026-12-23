import { vi } from "vitest";
import { allocationTx } from "./allocation-tx.vt";
import type { DayOfWeek } from "@prisma/client";

/** One weekly availability row, in the shape ConsultantAllocationData wants. */
export const weeklyRow = (
  day: DayOfWeek,
  startHourUtc: number,
  endHourUtc: number,
) => ({
  id: `weekly-${day}-${startHourUtc}`,
  startDay: day,
  startTimeUtc: startHourUtc * 60,
  endDay: day,
  endTimeUtc: endHourUtc * 60,
  utcOffsetMinutes: 0,
  timezone: "UTC",
  localStartDay: day,
  localStartMinutes: startHourUtc * 60,
  localEndMinutes: endHourUtc * 60,
  localEndDay: day,
});

/** A model whose event row is read and claimed. */
const eventRow = () => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn().mockResolvedValue({ count: 1 }),
});

/** The transaction client an allocation of a webinar or class writes through, with nothing booked and nobody on the team. */
export function groupAllocationTx() {
  const oneToOne = allocationTx();
  return {
    ...oneToOne,
    // The expert-standing read under a share lock; no row reads as standing.
    $queryRaw: vi.fn(async () => []),
    class: eventRow(),
    webinar: eventRow(),
    mentorship: eventRow(),
    appointmentParticipant: {
      ...oneToOne.appointmentParticipant,
      // Live seats on the event; a sold webinar or class refuses a re-plan.
      count: vi.fn().mockResolvedValue(0),
    },
  };
}
