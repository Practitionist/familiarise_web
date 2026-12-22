/**
 * The mocked `lib/prisma` the abandoned-payments suites share: the models its
 * three passes touch, with `$transaction` handing its callback the `__tx`
 * doubles. A suite passes this to `jest.mock("../../lib/prisma", ...)`.
 */
export function abandonedPaymentsDb(): object {
  const tx = {
    payment: { findUnique: jest.fn(), updateMany: jest.fn() },
    appointmentOccurrence: {
      updateManyAndReturn: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    // The lapse core re-reads the live wrapper inside the transaction.
    appointment: { updateMany: jest.fn(), findFirst: jest.fn() },
    appointmentParticipant: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    consultation: { findUnique: jest.fn(), updateMany: jest.fn() },
    mentorship: { findUnique: jest.fn(), updateMany: jest.fn() },
    bookingStatusHistory: { create: jest.fn() },
    bookingUtilization: { findUnique: jest.fn(async () => null) },
  };
  const client = {
    ...tx,
    appointment: { ...tx.appointment, findMany: jest.fn() },
    consultation: { ...tx.consultation, findMany: jest.fn() },
    mentorship: { ...tx.mentorship, findMany: jest.fn() },
    emailOutbox: { findMany: jest.fn() },
    $transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    __tx: tx,
  };
  return { __esModule: true, default: client };
}
