/**
 * The transaction the appointment cancel and reschedule routes run on. Every
 * model they can touch answers as for a booking in `fromStatus` with nothing
 * else attached, so a suite fails on an assertion and never on a missing
 * method. `appointmentData` is what the appointment read finds.
 */
export function cancelRescheduleTx(
  appointmentData: unknown = null,
  fromStatus = "APPROVED",
) {
  const eventStatus = { status: "SCHEDULED" };
  return {
    // The payment lock a plan's cancel takes before it reads the refunds.
    $queryRaw: jest.fn().mockResolvedValue([]),
    appointment: {
      findUnique: jest.fn().mockResolvedValue(appointmentData),
      findMany: jest.fn().mockResolvedValue([]),
      // The refund context is read on the tx client, under the lock.
      findFirst: jest.fn().mockResolvedValue(null),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    consultation: {
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue({ status: fromStatus }),
      // The cancel and reschedule CAS guards use updateMany.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // Paid unless a case says otherwise (the proposal lead reads it).
      count: jest.fn().mockResolvedValue(1),
    },
    mentorship: {
      update: jest.fn(),
      count: jest.fn().mockResolvedValue(1),
      findUnique: jest.fn().mockResolvedValue({ status: fromStatus }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(eventStatus),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    class: {
      update: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(eventStatus),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    // transitionOccurrenceCompletion reads the from-status, then moves the cohort
    // with updateManyAndReturn so each moved id gets its history row.
    appointmentOccurrence: {
      findMany: jest.fn().mockResolvedValue([]),
      updateManyAndReturn: jest.fn().mockResolvedValue([{ id: "slot-1" }]),
      deleteMany: jest.fn(),
    },
    // The cancel expires the booking's live payments in its own commit.
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentParticipant: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      // An event cancel reads the seats it records history for, then reads back what its sweep released.
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateManyAndReturn: jest.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: {
      create: jest.fn().mockResolvedValue({}),
      // The reschedule caps count past release acts.
      groupBy: jest.fn().mockResolvedValue([]),
    },
    // An expert's cancel of a confirmed booking records a reliability strike.
    systemEvent: { create: jest.fn().mockResolvedValue({}) },
    // Cancel closes any live reschedule proposal so the appointment's
    // openForAppointmentId reservation is released.
    rescheduleRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      // The cancel route reads the open proposals, then CASes each by id.
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue({ status: "PENDING_REVIEW" }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: "reschedule-request-1" }),
    },
  };
}
