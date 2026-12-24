/**
 * The mocked `lib/prisma` the abandoned-payments suites share: the models its
 * three passes touch, with `$transaction` handing its callback the `__tx`
 * doubles. A suite passes this to `jest.mock("../../lib/prisma", ...)`.
 */
import { vi } from "vitest";
export function abandonedPaymentsDb(): object {
  const tx = {
    payment: { findUnique: vi.fn(), updateMany: vi.fn() },
    appointmentOccurrence: {
      updateManyAndReturn: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    // The lapse core re-reads the live wrapper inside the transaction.
    appointment: { updateMany: vi.fn(), findFirst: vi.fn() },
    appointmentParticipant: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    consultation: { findUnique: vi.fn(), updateMany: vi.fn() },
    mentorship: { findUnique: vi.fn(), updateMany: vi.fn() },
    bookingStatusHistory: { create: vi.fn() },
    bookingUtilization: { findUnique: vi.fn(async () => null) },
  };
  const client = {
    ...tx,
    appointment: { ...tx.appointment, findMany: vi.fn() },
    consultation: { ...tx.consultation, findMany: vi.fn() },
    mentorship: { ...tx.mentorship, findMany: vi.fn() },
    emailOutbox: { findMany: vi.fn() },
    $transaction: vi.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    __tx: tx,
  };
  return { __esModule: true, default: client };
}
