/**
 * @vitest-environment node
 */

// The refund door's balance counts what the bank took on a dispute that ended
// lost, charge-refunded or closed: the recorded deduction, an explicit 0 as
// nothing, and the whole disputed amount while no figure is recorded. The fake
// keeps one card payment, its disputes and its refunds in memory; an accepted
// refund runs through the reservation, a stubbed successful gateway and the
// settling transaction, so it must end SUCCEEDED for its amount.

import { beforeEach, describe, expect, it, vi } from "vitest";
type DisputeRow = {
  paymentId: string;
  status: string;
  amountPaise: number;
  deductedAmountPaise: number | null;
};

type RefundRow = {
  id: string;
  paymentId: string;
  amountPaise: number;
  status: "PENDING" | "SUCCEEDED" | "FAILED";
  refundId: string;
  dedupeKey: string | null;
  cascadedAt: Date | null;
  deletedAt: null;
  metadata: unknown;
};

type DisputeAggregateArgs = {
  where: {
    paymentId: string;
    status: { in: string[] };
    OR: (
      { deductedAmountPaise: null } | { deductedAmountPaise: { gt: number } }
    )[];
    deductedAmountPaise: null | { not: null };
  };
};

type RefundWhere = {
  id?: string;
  paymentId?: string;
  status?: string | { in: string[] };
  cascadedAt?: null;
};

const PAYMENT = vi.hoisted(
  () =>
    ({
      id: "pay-1",
      userId: "payer",
      amountPaise: 10_000,
      currency: "INR",
      paymentStatus: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      paymentIntent: "order_1",
      organizationId: null,
      appointmentId: "apt-1",
      billableToOrgInvoiceId: null,
      billingAccountId: null,
      refundOwedKey: null,
      taxAmountPaise: 0,
    }) as const,
);

const mockDisputes: DisputeRow[] = vi.hoisted(() => []);
const mockRefunds: RefundRow[] = vi.hoisted(() => []);
/** The gateway's answer to the refund call; a test may swap it. */
const mockGatewayStatus: { status: "SUCCEEDED" | "PENDING" } = vi.hoisted(
  () => ({
    status: "SUCCEEDED",
  }),
);

function mockAggregate({ where }: DisputeAggregateArgs) {
  const rows = mockDisputes.filter(
    (d) =>
      d.paymentId === where.paymentId &&
      where.status.in.includes(d.status) &&
      (d.deductedAmountPaise === null || d.deductedAmountPaise > 0) &&
      (where.deductedAmountPaise === null) === (d.deductedAmountPaise === null),
  );
  return {
    _sum: {
      amountPaise: rows.reduce((a, d) => a + d.amountPaise, 0),
      deductedAmountPaise: rows.reduce(
        (a, d) => a + (d.deductedAmountPaise ?? 0),
        0,
      ),
    },
  };
}

function mockRefundMatches(r: RefundRow, where: RefundWhere): boolean {
  if (where.id !== undefined && r.id !== where.id) return false;
  if (where.paymentId !== undefined && r.paymentId !== where.paymentId)
    return false;
  if (typeof where.status === "string" && r.status !== where.status)
    return false;
  if (typeof where.status === "object" && !where.status.in.includes(r.status))
    return false;
  if (where.cascadedAt === null && r.cascadedAt !== null) return false;
  return true;
}

const mockDb = vi.hoisted(() => ({
  payment: {
    findUnique: vi.fn(async function () {
      return {
        ...PAYMENT,
        refunds: mockRefunds.map((r) => ({
          amountPaise: r.amountPaise,
          status: r.status,
        })),
      };
    }),
    // The cascade's read: a card payment with no legs, earnings or seat to reverse.
    findUniqueOrThrow: vi.fn(async function () {
      return {
        ...PAYMENT,
        legs: [],
        earnings: [],
        organizationEarnings: [],
        bookingUtilization: null,
        appointment: { mentorship: null, trial: null },
        refunds: mockRefunds.map((r) => ({ ...r })),
        disputes: mockDisputes.map((d) => ({ ...d })),
      };
    }),
  },
  dispute: {
    aggregate: vi.fn(async (args: DisputeAggregateArgs) => mockAggregate(args)),
    // No dispute here is live.
    findFirst: vi.fn(async () => null),
  },
  refund: {
    findMany: vi.fn(async ({ where }: { where: RefundWhere }) =>
      mockRefunds.filter((r) => mockRefundMatches(r, where)),
    ),
    findUnique: vi.fn(
      async ({ where }: { where: { id?: string; dedupeKey?: string } }) =>
        mockRefunds.find((r) =>
          where.id !== undefined
            ? r.id === where.id
            : r.dedupeKey === where.dedupeKey,
        ) ?? null,
    ),
    create: vi.fn(
      async ({
        data,
      }: {
        data: { paymentId: string; amountPaise: number; refundId: string };
      }) => {
        const row: RefundRow = {
          id: `rf-${mockRefunds.length + 1}`,
          paymentId: data.paymentId,
          amountPaise: data.amountPaise,
          status: "PENDING",
          refundId: data.refundId,
          dedupeKey: null,
          cascadedAt: null,
          deletedAt: null,
          metadata: null,
        };
        mockRefunds.push(row);
        return { ...row };
      },
    ),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: RefundWhere;
        data: Partial<RefundRow>;
      }) => {
        const hit = mockRefunds.filter((r) => mockRefundMatches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
    ),
  },
  // Not credit-funded: nothing to restore.
  referralCreditUsage: { findMany: vi.fn(async () => []) },
  // No parked receipt, and no journal the cascade looks up.
  ledgerTransaction: { findUnique: vi.fn(async () => null) },
  // The raise notice reads the operators; none here.
  user: { findMany: vi.fn(async () => []) },
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown): Promise<unknown> =>
    fn(mockDb),
  ),
}));

vi.mock("../../lib/payments/payouts/payment-hold", async () =>
  (
    await vi.importActual<typeof import("../fixtures/no-payout-to-stop")>(
      "../fixtures/no-payout-to-stop",
    )
  ).noPayoutToStop(),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
vi.mock("../../lib/payments", () => ({
  __esModule: true,
  createRefund: vi.fn(async function (args: { amount: number }) {
    return {
      refundId: "rfnd_gw_1",
      amount: args.amount,
      currency: "INR",
      status: mockGatewayStatus.status,
    };
  }),
}));
// The payer's bell and receipt have suites of their own.
vi.mock("../../lib/novu/service", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/service")>(
    "../../lib/novu/service",
  )),
  notifyRefundProcessed: vi.fn(async () => null),
}));
vi.mock("../../lib/email/senders/money", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email/senders/money")>(
    "../../lib/email/senders/money",
  )),
  stageRefundProcessedEmail: vi.fn(async () => []),
}));
// No consumer tax invoice to credit on this payment.
vi.mock("../../lib/payments/billing/consumer-invoice", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/billing/consumer-invoice")
  >("../../lib/payments/billing/consumer-invoice")),
  mintConsumerCreditNote: vi.fn(async function () {
    return { consumerCreditNoteId: null };
  }),
}));
vi.mock(
  "../../lib/payments/ledger/refund-reversal-basis",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/no-refund-reversal-basis")
    >("../fixtures/no-refund-reversal-basis"),
);

import { refundPayment } from "../../lib/payments/operations/refund";

const disputed = (
  status: string,
  amountPaise: number,
  deductedAmountPaise: number | null,
) => {
  mockDisputes.push({
    paymentId: "pay-1",
    status,
    amountPaise,
    deductedAmountPaise,
  });
};

const refund = (amountPaise: number) =>
  refundPayment({ paymentId: "pay-1", amountPaise, reason: "x" });

beforeEach(() => {
  mockDisputes.length = 0;
  mockRefunds.length = 0;
  mockGatewayStatus.status = "SUCCEEDED";
  vi.clearAllMocks();
});

describe("what the bank left after a dispute bounds a refund", () => {
  it("closed with the whole payment deducted: nothing is left to refund", async () => {
    disputed("CLOSED", 10_000, 10_000);
    await expect(refund(1)).rejects.toMatchObject({
      code: "ALREADY_FULLY_REFUNDED",
    });
    expect(mockRefunds).toHaveLength(0);
  });

  it("closed with no figure recorded: the whole disputed amount counts, so nothing is left to refund", async () => {
    disputed("CLOSED", 10_000, null);
    await expect(refund(1)).rejects.toMatchObject({
      code: "ALREADY_FULLY_REFUNDED",
    });
    expect(mockRefunds).toHaveLength(0);
  });

  it("closed with nothing taken, recorded as 0: the whole payment refunds and settles", async () => {
    disputed("CLOSED", 10_000, 0);
    await expect(refund(10_000)).resolves.toMatchObject({
      amountRefundedPaise: 10_000,
      status: "SUCCEEDED",
    });
    expect(mockRefunds).toEqual([
      expect.objectContaining({ amountPaise: 10_000, status: "SUCCEEDED" }),
    ]);
  });

  it("lost for 4,000 of the 10,000 disputed: 6,001 is one paisa too many", async () => {
    disputed("LOST", 10_000, 4_000);
    await expect(refund(6_001)).rejects.toMatchObject({
      code: "AMOUNT_EXCEEDS_REFUNDABLE",
    });
    expect(mockRefunds).toHaveLength(0);
  });

  it("lost for 4,000 of the 10,000 disputed: the remaining 6,000 refunds and settles", async () => {
    disputed("LOST", 10_000, 4_000);
    await expect(refund(6_000)).resolves.toMatchObject({
      amountRefundedPaise: 6_000,
      status: "SUCCEEDED",
    });
    expect(mockRefunds).toEqual([
      expect.objectContaining({ amountPaise: 6_000, status: "SUCCEEDED" }),
    ]);
  });
});
