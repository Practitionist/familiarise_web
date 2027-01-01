/**
 * The transaction models `createEarningsFromPayment` reads for a booking paid on
 * the marketplace: no fee schedule row (the marketplace fallback), no fee waiver,
 * no stored owner, no legs, no overage, an active organisation with an invoice
 * and personal plans. A suite adds the models whose writes it captures.
 */
import { vi } from "vitest";
export function earningsTxBase() {
  return {
    platformFeeSchedule: { findFirst: vi.fn().mockResolvedValue(null) },
    expertFeeWaiver: { findFirst: vi.fn().mockResolvedValue(null) },
    expertCustomerRelationship: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    payment: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    supportCase: { findMany: vi.fn(async () => []) },
    ledgerAccount: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    paymentLeg: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // Only read when an OVERAGE_INVOICE_ACCRUAL leg funded the payment.
    overageEvent: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    organization: {
      findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
    },
    organizationInvoice: { count: vi.fn().mockResolvedValue(1) },
    orgMembership: { findFirst: vi.fn() },
    // No program funded the booking, so settlement forwards no contract.
    bookingUtilization: { findUnique: vi.fn().mockResolvedValue(null) },
    // Plan ownership is read in the transaction so an org-published plan settles to the org that sold it; these are personal plans.
    webinarPlan: {
      findUnique: vi.fn().mockResolvedValue({ organizationId: null }),
    },
    classPlan: {
      findUnique: vi.fn().mockResolvedValue({ organizationId: null }),
    },
  };
}

/** `lib/prisma` whose `$transaction` runs its callback on `mockTx`, which a suite reads back as `__mockTx`. */
export function prismaOnEarningsTx(mockTx: unknown): object {
  return {
    __esModule: true,
    default: {
      $transaction: vi
        .fn()
        .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
          return await fn(mockTx);
        }),
      __mockTx: mockTx,
    },
  };
}
