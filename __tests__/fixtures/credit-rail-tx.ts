/**
 * The shared half of the credits rail's transaction double, and the credit-funded payment its
 * suites refund. A suite spreads the delegates into its own `tx` and adds its earnings and payment reads.
 */

/** A ₹1,000 list price paid wholly in credit, as the writer reads the payment. */
import { vi, type Mock } from "vitest";
export const CREDIT_FUNDED = {
  paymentIntent: "free_1730000000_abc",
  amountPaise: 0,
  originalAmountPaise: 100_000,
};

/** The participant, credit-usage, revocation and refund delegates every credits-rail run touches. */
export function creditRailTxBase() {
  const refund = {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(async (...a: unknown[]) => {
      refund.update(...a);
      return { count: 1 };
    }),
  };
  return {
    appointmentParticipant: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findFirst: vi.fn(),
      // The REFUNDED stamp's pre-read for event learner seats; a 1:1 seat has none.
      findMany: vi.fn().mockResolvedValue([]),
    },
    referralCreditUsage: {
      findMany: vi.fn(),
      aggregate: vi.fn(),
      // Usage rows still consumed after a partial return; 0 makes it the completing one.
      count: vi.fn().mockResolvedValue(1),
    },
    chatChannelDirtyMark: { createMany: vi.fn() },
    streamRevocationOutbox: { updateMany: vi.fn(), createMany: vi.fn() },
    appointment: { findUnique: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn(), count: vi.fn() },
    refund,
    // No credit return of the payment waits for a person.
    systemEvent: { findMany: vi.fn().mockResolvedValue([]) },
    // No refund left pay with its payee.
    ledgerTransaction: { findMany: vi.fn().mockResolvedValue([]) },
    // The reversal writer's row for each earning it reverses.
    expertEarningsReversal: {
      create: vi.fn(async function (..._a: unknown[]) {
        return {};
      }),
    },
  };
}

/** The booking's ₹1,180 of credit is still consumed, so the rail has something to restore. */
export function creditStillConsumed(usage: Record<string, Mock>): void {
  const { aggregate } = usage;
  if (!aggregate)
    throw new Error("the tx double has no referralCreditUsage.aggregate");
  aggregate.mockResolvedValue({
    _sum: { amountPaise: 118_000 },
    _count: { _all: 1 },
  });
}
