/**
 * The transaction models `createEarningsFromPayment` reads for a booking paid on
 * the marketplace: no fee schedule row (the marketplace fallback), no fee waiver,
 * no stored owner, no legs, no overage, an active organisation with an invoice
 * and personal plans. A suite adds the models whose writes it captures.
 */
export function earningsTxBase() {
  return {
    platformFeeSchedule: { findFirst: jest.fn().mockResolvedValue(null) },
    expertFeeWaiver: { findFirst: jest.fn().mockResolvedValue(null) },
    expertCustomerRelationship: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    payment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    supportCase: { findMany: jest.fn(async () => []) },
    ledgerAccount: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    paymentLeg: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    // Only read when an OVERAGE_INVOICE_ACCRUAL leg funded the payment.
    overageEvent: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    organization: {
      findUnique: jest.fn().mockResolvedValue({ status: "ACTIVE" }),
    },
    organizationInvoice: { count: jest.fn().mockResolvedValue(1) },
    orgMembership: { findFirst: jest.fn() },
    // Plan ownership is read in the transaction so an org-published plan settles to the org that sold it; these are personal plans.
    webinarPlan: {
      findUnique: jest.fn().mockResolvedValue({ organizationId: null }),
    },
    classPlan: {
      findUnique: jest.fn().mockResolvedValue({ organizationId: null }),
    },
  };
}

/** `lib/prisma` whose `$transaction` runs its callback on `mockTx`, which a suite reads back as `__mockTx`. */
export function prismaOnEarningsTx(mockTx: unknown): object {
  return {
    __esModule: true,
    default: {
      $transaction: jest
        .fn()
        .mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
          return await fn(mockTx);
        }),
      __mockTx: mockTx,
    },
  };
}
