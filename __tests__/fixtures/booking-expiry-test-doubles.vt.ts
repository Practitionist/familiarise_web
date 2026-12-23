import { vi } from "vitest";
export const refundOwedTestModule = {
  REFUND_OWED_SELECT: {
    id: true,
    refundOwedKey: true,
    refundOwedPaise: true,
    refundOwedReason: true,
    refundOwedAttempts: true,
  },
  markerFromRow: (row: {
    id: string;
    refundOwedKey: string | null;
    refundOwedPaise: number | null;
    refundOwedReason: string | null;
    refundOwedAttempts: number;
  }) =>
    row.refundOwedKey
      ? {
          paymentId: row.id,
          amountPaise: row.refundOwedPaise,
          key: row.refundOwedKey,
          reason: row.refundOwedReason ?? "refund owed",
          attempts: row.refundOwedAttempts,
        }
      : null,
  stampRefundOwed: async () => true,
  // Every stamp wins: no other door's owed refund holds the payment.
  stampOwedOrHeld: async () => null,
  heldInsteadOf: async () => [],
  stampRefundsOwed: async (_tx: unknown, markers: readonly unknown[]) =>
    markers.length,
};

export function bookingExpiryPrismaModels() {
  return {
    consultation: {
      findMany: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    mentorship: {
      findMany: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: {
      create: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
    },
    appointment: { findMany: vi.fn() },
  };
}

/** `lib/prisma` over the sweep's models; a transaction runs on the same client. */
export function bookingExpiryPrismaModule() {
  const db: Record<string, unknown> = {
    ...bookingExpiryPrismaModels(),
    $queryRaw: vi.fn(async () => []),
    $disconnect: vi.fn(),
  };
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
}

export function withNoRefundOwedMarker<T extends { id: string }>(rows: T[]) {
  return rows.map((row) => ({
    ...row,
    refundOwedKey: null,
    refundOwedPaise: null,
  }));
}

export async function countRefundOwedBatch(query: { values: unknown[] }) {
  const ids = query.values[0];
  if (!Array.isArray(ids)) throw new Error("missing marker ids");
  return ids.length;
}
