/**
 * @jest-environment node
 */

// The refund door's balance counts what the bank took on a dispute that ended
// lost, charge-refunded or closed: the recorded deduction, an explicit 0 as
// nothing, and the whole disputed amount while no figure is recorded. The fake
// answers the door's reads from one payment and its disputes, and stops the
// flow at the reservation, which is written only once both balance checks pass.

type DisputeRow = {
  paymentId: string;
  status: string;
  amountPaise: number;
  deductedAmountPaise: number | null;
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

type ReservationArgs = { data: { paymentId: string; amountPaise: number } };

const mockDisputes: DisputeRow[] = [];
const mockReservations: ReservationArgs["data"][] = [];

/** Thrown by the reservation write: the door got past every balance check. */
class Reserved extends Error {}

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

const mockDb = {
  payment: {
    findUnique: jest.fn(async () => ({
      id: "pay-1",
      userId: "payer",
      amount: 10_000,
      currency: "INR",
      paymentStatus: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      paymentIntent: "order_1",
      displayCurrencyAtCheckout: null,
      exchangeRateAtCheckout: null,
      organizationId: null,
      refunds: [],
    })),
  },
  dispute: {
    aggregate: jest.fn(async (args: DisputeAggregateArgs) =>
      mockAggregate(args),
    ),
    // No dispute here is live.
    findFirst: jest.fn(async () => null),
  },
  refund: {
    findMany: jest.fn(async () => []),
    create: jest.fn(async ({ data }: ReservationArgs) => {
      mockReservations.push(data);
      throw new Reserved();
    }),
  },
  $transaction: jest.fn(
    async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(mockDb),
  ),
};

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
jest.mock("../../lib/payments", () => ({
  __esModule: true,
  createRefund: jest.fn(),
}));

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
  mockReservations.length = 0;
  jest.clearAllMocks();
});

describe("what the bank left after a dispute bounds a refund", () => {
  it("closed with the whole payment deducted: nothing is left to refund", async () => {
    disputed("CLOSED", 10_000, 10_000);
    await expect(refund(1)).rejects.toMatchObject({
      code: "ALREADY_FULLY_REFUNDED",
    });
    expect(mockReservations).toHaveLength(0);
  });

  it("closed with no figure recorded: the whole disputed amount counts, so nothing is left to refund", async () => {
    disputed("CLOSED", 10_000, null);
    await expect(refund(1)).rejects.toMatchObject({
      code: "ALREADY_FULLY_REFUNDED",
    });
    expect(mockReservations).toHaveLength(0);
  });

  it("closed with nothing taken, recorded as 0: the whole payment is reserved", async () => {
    disputed("CLOSED", 10_000, 0);
    await expect(refund(10_000)).rejects.toBeInstanceOf(Reserved);
    expect(mockReservations).toEqual([
      expect.objectContaining({ paymentId: "pay-1", amountPaise: 10_000 }),
    ]);
  });

  it("lost for 4,000 of the 10,000 disputed: 6,001 is one paisa too many", async () => {
    disputed("LOST", 10_000, 4_000);
    await expect(refund(6_001)).rejects.toMatchObject({
      code: "AMOUNT_EXCEEDS_REFUNDABLE",
    });
    expect(mockReservations).toHaveLength(0);
  });

  it("lost for 4,000 of the 10,000 disputed: the remaining 6,000 is reserved", async () => {
    disputed("LOST", 10_000, 4_000);
    await expect(refund(6_000)).rejects.toBeInstanceOf(Reserved);
    expect(mockReservations).toEqual([
      expect.objectContaining({ paymentId: "pay-1", amountPaise: 6_000 }),
    ]);
  });
});
