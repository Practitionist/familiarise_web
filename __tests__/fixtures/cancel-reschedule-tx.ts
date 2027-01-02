/**
 * The transaction the appointment cancel and reschedule routes run on. Every
 * model they can touch answers as for a booking in `fromStatus` with nothing
 * else attached, so a suite fails on an assertion and never on a missing
 * method. `appointmentData` is what the appointment read finds.
 */
import { vi } from "vitest";
export function cancelRescheduleTx(
  appointmentData: unknown = null,
  fromStatus = "APPROVED",
) {
  const eventStatus = { status: "SCHEDULED" };
  return {
    // No seat of a cancelled event is under a dispute.
    dispute: { findMany: vi.fn().mockResolvedValue([]) },
    // The payment lock a plan's cancel takes before it reads the refunds.
    $queryRaw: vi.fn().mockResolvedValue([]),
    appointment: {
      findUnique: vi.fn().mockResolvedValue(appointmentData),
      findMany: vi.fn().mockResolvedValue([]),
      // The refund context is read on the tx client, under the lock.
      findFirst: vi.fn().mockResolvedValue(null),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    consultation: {
      update: vi.fn(),
      findUnique: vi.fn().mockResolvedValue({ status: fromStatus }),
      // The cancel and reschedule CAS guards use updateMany.
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      // Paid unless a case says otherwise (the proposal lead reads it).
      count: vi.fn().mockResolvedValue(1),
    },
    mentorship: {
      update: vi.fn(),
      count: vi.fn().mockResolvedValue(1),
      findUnique: vi.fn().mockResolvedValue({ status: fromStatus }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      update: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(eventStatus),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    class: {
      update: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(eventStatus),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    // transitionOccurrenceCompletion reads the from-status, then moves the cohort
    // with updateManyAndReturn so each moved id gets its history row.
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue([]),
      updateManyAndReturn: vi.fn().mockResolvedValue([{ id: "slot-1" }]),
      // A new move holds the sessions it names, each where it stands.
      updateMany: vi.fn(
        async ({ where }: { where: { id: { in: string[] } } }) => ({
          count: where.id.in.length,
        }),
      ),
      deleteMany: vi.fn(),
    },
    // The cancel expires the booking's live payments in its own commit.
    payment: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentParticipant: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      // An event cancel reads the seats it records history for, then reads back what its sweep released.
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: {
      create: vi.fn().mockResolvedValue({}),
      // The reschedule caps count past release acts.
      groupBy: vi.fn().mockResolvedValue([]),
    },
    // An expert's cancel of a confirmed booking records a reliability strike.
    systemEvent: { create: vi.fn().mockResolvedValue({}) },
    // Cancel closes any live reschedule proposal so the appointment's
    // openForAppointmentId reservation is released.
    rescheduleRequest: {
      findFirst: vi.fn().mockResolvedValue(null),
      // The cancel route reads the open proposals, then CASes each by id.
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({ status: "PENDING_REVIEW" }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockResolvedValue({ id: "reschedule-request-1" }),
    },
  };
}
