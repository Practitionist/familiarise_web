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

/** The transaction client an allocation of a webinar or class writes through, with nothing booked and nobody on the team. */
export function groupAllocationTx() {
  return {
    // The expert-standing read under a share lock; no row reads as standing.
    $queryRaw: jest.fn(async () => []),
    class: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    consultation: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    mentorship: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    expertProfile: {
      findFirst: jest.fn().mockResolvedValue({ id: "consultant-profile-1" }),
    },
    // The two reads the guard makes.
    collaborator: { findMany: jest.fn().mockResolvedValue([]) },
    // Allocation writes the participant edge and
    // appends status history inside the CAS helpers.
    appointmentParticipant: {
      // Live seats on the event; a sold webinar/class refuses a re-plan.
      count: jest.fn().mockResolvedValue(0),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    bookingStatusHistory: { create: jest.fn().mockResolvedValue({}) },
    appointment: {
      // The earnings-hold recompute reads the wrapper; none paid here.
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      // createAppointments reads the originating appointment to
      // inherit the policy version the booking was sold under. Null here:
      // these fixtures predate the FK, so the created rows carry no policy.
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "apt-1", occurrences: [] }),
      update: jest.fn().mockResolvedValue({ id: "apt-1", occurrences: [] }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    appointmentOccurrence: {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
}
