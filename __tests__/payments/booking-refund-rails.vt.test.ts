/**
 * @vitest-environment node
 */

/**
 * One booking payment, two funding rails (#1003, #1020).
 *
 * `refundPayment` calls the gateway unconditionally. An org-funded booking
 * carries a synthetic `org_wallet_` / `org_license_` / `org_invoice_` intent
 * that no gateway can resolve, so every org-funded 1:1 cancellation died on
 * UNKNOWN_GATEWAY in Phase 2 — before the cascade ran. Nothing was reversed:
 * the wallet was never credited back, the invoice accrual never netted down,
 * the program engagement never returned to the cap, and the consultant's
 * earnings stayed payable. The cancel route swallowed it as "refunded 0".
 *
 * Pinned here:
 *  - a card/mock intent still goes through the gateway path untouched
 *  - every org_ intent reverses in-ledger through the reversal engine instead
 *  - the in-ledger path mints its own Refund row and settles it SUCCEEDED
 *  - it refuses to oversubscribe an already-refunded payment
 *
 * SCOPE: this suite stubs `applyReversal`, so it proves ROUTING and nothing
 * about the reversal itself — not its postings, not its balance, not its
 * idempotency. Stubbing the engine here is deliberate (the routing decision is
 * what this module owns), but it does mean a cascade that reverses earnings
 * without posting a journal would sail through untouched. That class of bug is
 * covered by `license-refund-ledger.test.ts`, which runs the real cascade.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockRefundPayment = vi.hoisted(() => vi.fn());
const mockApplyReversal = vi.hoisted(() => vi.fn());
const mockReverseCredits = vi.hoisted(() => vi.fn());
const mockPaymentFindUnique = vi.hoisted(() => vi.fn());
const mockRefundFindMany = vi.hoisted(() => vi.fn());
const mockRefundCreate = vi.hoisted(() => vi.fn());
const mockRefundUpdate = vi.hoisted(() => vi.fn());
const mockRefundFindUnique = vi.hoisted(() => vi.fn());
const mockFindDedupedRefund = vi.hoisted(() =>
  vi.fn(async (_key?: string): Promise<unknown> => null),
);
/** Revocation rows a transaction wrote, kept only once its callback returns. */
const mockCommittedRetryRows: unknown[] = vi.hoisted(() => []);
const mockTxRetryCreateMany = vi.hoisted(() => vi.fn());
/** The owed marker a hand refund reads inside its transaction. */
const mockTxPaymentFindUnique = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      refundOwedKey: null as string | null,
      refundOwedPaise: null as bigint | null,
      refundOwedReason: null as string | null,
      refundOwedAttempts: 0,
    };
  }),
);
const mockGlobalRetryWrite = vi.hoisted(() => vi.fn());
type CreatedRefund = {
  paymentId: string;
  amountPaise: number;
  metadata: Record<string, unknown>;
};
/** The settle hook's read of the row the internal rail created, against its prior refunds. */
const mockSettleRow = await vi.hoisted(async () =>
  vi.fn(async (): Promise<unknown> => {
    const created = (
      mockRefundCreate.mock.calls.at(-1)?.[0] as
        { data: CreatedRefund } | undefined
    )?.data;
    if (!created) return null;
    const prior = ((await mockRefundFindMany()) ?? []) as {
      amountPaise: number;
    }[];
    // The row is created PENDING and reads SUCCEEDED only once the rail's status write flipped it.
    const flipped = mockRefundUpdate.mock.calls.some(
      ([args]) =>
        (args as { data?: { status?: string } } | undefined)?.data?.status ===
        "SUCCEEDED",
    );
    return {
      ...settledRow(
        created.metadata,
        [...prior, created].map((r) => r.amountPaise),
      ),
      status: flipped ? "SUCCEEDED" : "PENDING",
    };
  }),
);
/** A SUCCEEDED row on the ₹1,000 payment, its payment's SUCCEEDED refunds and lost chargebacks. */
function settledRow(
  metadata: Record<string, unknown>,
  refunds: number[],
  lostPaise = 0,
) {
  return {
    status: "SUCCEEDED",
    paymentId: "pay-1",
    metadata,
    payment: {
      amountPaise: 100_000,
      userId: "payer-1",
      refunds: refunds.map((amountPaise) => ({
        amountPaise,
        status: "SUCCEEDED",
      })),
      disputes: lostPaise ? [{ amountPaise: lostPaise, status: "LOST" }] : [],
    },
  };
}

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findUnique: (...a: unknown[]) => mockPaymentFindUnique(...a) },
    refund: {
      findMany: (...a: unknown[]) => mockRefundFindMany(...a),
      findUnique: (...a: unknown[]) => mockRefundFindUnique(...a),
    },
    chatChannelDirtyMark: { createMany: vi.fn() },
    streamRevocationOutbox: {
      updateMany: (...a: unknown[]) => mockGlobalRetryWrite(...a),
      createMany: (...a: unknown[]) => mockGlobalRetryWrite(...a),
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const staged: unknown[] = [];
      const out = await fn({
        payment: {
          findUnique: (...a: unknown[]) => mockTxPaymentFindUnique(...a),
          updateMany: async () => ({ count: 1 }),
        },
        appointmentParticipant: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        refund: {
          findMany: (...a: unknown[]) => mockRefundFindMany(...a),
          findUnique: () => mockSettleRow(),
          create: (...a: unknown[]) => mockRefundCreate(...a),
          update: (...a: unknown[]) => mockRefundUpdate(...a),
          updateMany: async (...a: unknown[]) => {
            mockRefundUpdate(...a);
            return { count: 1 };
          },
        },
        chatChannelDirtyMark: { createMany: vi.fn() },
        streamRevocationOutbox: {
          updateMany: async () => ({ count: 0 }),
          createMany: async (args: { data: unknown[] }) => {
            mockTxRetryCreateMany(args);
            staged.push(...args.data);
            return { count: args.data.length };
          },
        },
      });
      mockCommittedRetryRows.push(...staged);
      return out;
    },
  },
}));

vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => unknown) => fn(),
}));

vi.mock("../../lib/payments/operations/refund", () => ({
  refundPayment: (...a: unknown[]) => mockRefundPayment(...a),
  findDedupedRefund: (key?: string) => mockFindDedupedRefund(key),
  isDedupeKeyConflict: () => false,
  RefundValidationError: class RefundValidationError extends Error {
    constructor(
      message: string,
      public code: string,
    ) {
      super(message);
      this.name = "RefundValidationError";
    }
  },
}));

vi.mock("../../lib/payments/operations/reversal-engine", () => ({
  applyReversal: (...a: unknown[]) => mockApplyReversal(...a),
}));

vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: (...a: unknown[]) => mockReverseCredits(...a),
}));

// #1589 N-P0-01 — the in-tx notice pair and its post-commit attempts.
const mockNotifyRefundProcessed = vi.hoisted(() => vi.fn());
const mockAttemptTrigger = vi.hoisted(() => vi.fn());
const mockStageRefundProcessedEmail = vi.hoisted(() => vi.fn());
const mockAttemptStagedEmails = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu", () => ({
  notifyRefundProcessed: (...a: unknown[]) => mockNotifyRefundProcessed(...a),
  attemptTrigger: (...a: unknown[]) => mockAttemptTrigger(...a),
}));
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 1 },
  MONEY_EMAIL_TYPES: { REFUND_PROCESSED: "REFUND_PROCESSED" },
  stageRefundProcessedEmail: (...a: unknown[]) =>
    mockStageRefundProcessedEmail(...a),
  prepareRefundProcessedEmail: vi.fn(async () => null),
}));
vi.mock("../../lib/email/send-to-recipients", () => ({
  attemptStaged: (...a: unknown[]) => mockAttemptStagedEmails(...a),
}));
const mockTransitionParticipant = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 1),
);
vi.mock("../../lib/booking/participants", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/participants")>(
    "../../lib/booking/participants",
  )),
  transitionParticipant: (...a: unknown[]) => mockTransitionParticipant(...a),
}));
type RefundIntent = { refundId: string; payerUserId: string };
const mockRevokeRefundedSeatAccess = vi.hoisted(() =>
  vi.fn(async (_intent: RefundIntent, _generation?: Date | null) => undefined),
);
/** The generation a gateway settle's revocation intent was written at. */
const SETTLED_GENERATION = new Date("2026-11-22T10:00:00Z");
vi.mock("../../lib/stream/access-revocation", () => ({
  revokeRefundedSeatAccess: (intent: RefundIntent, generation?: Date | null) =>
    mockRevokeRefundedSeatAccess(intent, generation),
}));

import { refundBookingPayment } from "../../lib/payments/operations/booking-refund";
import { isInternalFundedIntent } from "../../lib/payments/funding-rail";
import { cancelRefundReason } from "../../lib/payments/operations/refund-cause";

const PAYMENT_ID = "pay-1";

/** ₹1,000 booking. */
function orgFundedPayment(intent: string) {
  return {
    id: PAYMENT_ID,
    refunds: [],
    amountPaise: 100_000,
    currency: "INR",
    paymentStatus: "SUCCEEDED",
    paymentGateway: "RAZORPAY",
    paymentIntent: intent,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPaymentFindUnique.mockReset();
  mockCommittedRetryRows.length = 0;
  mockRefundFindMany.mockResolvedValue([]);
  mockFindDedupedRefund.mockResolvedValue(null);
  mockRefundCreate.mockResolvedValue({ id: "refund-row-1" });
  mockRefundUpdate.mockResolvedValue({});
  mockApplyReversal.mockResolvedValue({
    kind: "BOOKING",
    cascades: [],
    childRefundIds: [],
    clawbackPosted: false,
  });
  mockReverseCredits.mockResolvedValue(0);
  mockNotifyRefundProcessed.mockResolvedValue({ staged: { id: "bell-1" } });
  mockStageRefundProcessedEmail.mockResolvedValue([]);
});

describe("isInternalFundedIntent", () => {
  it.each(["org_wallet_1_a", "org_license_1_a", "org_invoice_1_a"])(
    "treats %s as internal",
    (intent) => {
      expect(isInternalFundedIntent(intent)).toBe(true);
    },
  );

  it.each(["pay_ABC", "order_ABC", "pi_ABC", "cs_ABC", "rzp_mock_1", "free_1"])(
    "treats %s as gateway-bound",
    (intent) => {
      expect(isInternalFundedIntent(intent)).toBe(false);
    },
  );

  it("does not classify a fully-credit-funded booking as org-funded", () => {
    // `free_` is a THIRD rail this module does not yet serve: those payments
    // are zero-amount, so callers filter them out on `amount > 0` and their
    // credits and program utilization are never reversed on cancellation. That
    // is an open gap, not a solved case — asserted here only so the rail
    // predicate does not silently absorb it into the org branch.
    expect(isInternalFundedIntent("free_1730000000_abc")).toBe(false);
  });
});

describe("refundBookingPayment", () => {
  it("sends a card payment down the gateway path unchanged", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "pay_ABC",
      userId: "payer-1",
    });
    mockRefundPayment.mockResolvedValue({
      refundId: "r1",
      amountRefundedPaise: 50_000,
      endsSeat: true,
      revocationGeneration: SETTLED_GENERATION,
    });

    const result = await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 50_000,
      reason: "cancellation",
      initiatedByUserId: "user-1",
    });

    expect(mockRefundPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: PAYMENT_ID,
        amountPaise: 50_000,
        bookingSeat: true,
      }),
    );
    expect(mockApplyReversal).not.toHaveBeenCalled();
    expect(result).toEqual({
      refundId: "r1",
      amountRefundedPaise: 50_000,
      rail: "GATEWAY",
    });
    // The gateway settle stamped the seat in its transaction; only the Stream drive runs here.
    expect(mockTransitionParticipant).not.toHaveBeenCalled();
    expect(mockRevokeRefundedSeatAccess).toHaveBeenCalledWith(
      { refundId: "r1", payerUserId: "payer-1" },
      SETTLED_GENERATION,
    );
  });

  it("keeps a per-session refund's chat and call access", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "pay_ABC",
      userId: "payer-1",
    });
    mockRefundPayment.mockResolvedValue({
      refundId: "r1",
      amountRefundedPaise: 10_000,
      endsSeat: false,
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 10_000,
      reason: "missed session",
      keepSeat: true,
    });

    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });

  it("reverses an org-wallet booking in-ledger, never through the gateway", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_wallet_1_a"));

    const result = await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 100_000,
      reason: "cancellation",
      initiatedByUserId: "user-1",
    });

    // The whole point: this used to throw UNKNOWN_GATEWAY here.
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(mockApplyReversal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        source: { kind: "BOOKING", paymentId: PAYMENT_ID },
        amountPaise: 100_000,
        refundId: "refund-row-1",
      }),
    );
    expect(result.rail).toBe("INTERNAL");
    expect(result.amountRefundedPaise).toBe(100_000);
    // The member was not charged: the receipt says the organisation's balance got it back.
    expect(mockStageRefundProcessedEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ paymentId: PAYMENT_ID, rail: "INTERNAL" }),
      null,
    );
  });

  it("mints its own Refund row and settles it SUCCEEDED", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_invoice_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_invoice_1_a"));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
      initiatedByUserId: null,
    });

    // No gateway ever mints an id for these, so the row owns its own.
    expect(mockRefundCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentId: PAYMENT_ID,
          amountPaise: 100_000,
          status: "PENDING",
          refundId: expect.stringMatching(/^internal_/),
        }),
      }),
    );
    expect(mockRefundUpdate).toHaveBeenCalledWith({
      where: { id: "refund-row-1", status: "PENDING" },
      data: { status: "SUCCEEDED" },
    });
  });

  it("restores referral credits only after the row reads SUCCEEDED", async () => {
    // reverseCreditsForPayment derives its target from the cumulative SUCCEEDED
    // refund total, so running it before the flip under-restores.
    const order: string[] = [];
    // The status flip only; the seat decision's metadata write follows the credits.
    mockRefundUpdate.mockImplementation(
      async (args: { data: { status?: string } }) => {
        if (args.data.status) order.push("succeeded");
        return {};
      },
    );
    mockReverseCredits.mockImplementation(async () => {
      order.push("credits");
      return 0;
    });
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_wallet_1_a"));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    expect(order).toEqual(["succeeded", "credits"]);
    // Positional signature: a swap of `requested` and `payment.amount` would
    // under- or over-restore credits and the ordering assertion alone would
    // still pass.
    expect(mockReverseCredits).toHaveBeenCalledWith(
      PAYMENT_ID,
      expect.anything(),
      100_000,
      100_000,
      "refund-row-1",
    );
  });

  it("defaults to the full remaining balance, net of prior refunds", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "org_license_1_a" })
      .mockResolvedValueOnce(orgFundedPayment("org_license_1_a"));
    mockRefundFindMany.mockResolvedValue([{ amountPaise: 40_000 }]);

    const result = await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    expect(result.amountRefundedPaise).toBe(60_000);
  });

  it("refuses to oversubscribe a partly-refunded payment", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_wallet_1_a"));
    mockRefundFindMany.mockResolvedValue([{ amountPaise: 90_000 }]);

    await expect(
      refundBookingPayment({
        paymentId: PAYMENT_ID,
        amountPaise: 20_000,
        reason: "cancellation",
      }),
    ).rejects.toThrow(/exceeds refundable/);
    expect(mockApplyReversal).not.toHaveBeenCalled();
  });

  it("refuses a payment that never captured", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce({
        ...orgFundedPayment("org_wallet_1_a"),
        paymentStatus: "PENDING",
      });

    await expect(
      refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancellation" }),
    ).rejects.toThrow(/not SUCCEEDED/);
  });
});

// #1589 N-P0-01 — a gateway refund is announced by the `refund.processed`
// webhook; the org rail settles in one transaction and told the payer nothing.
describe("the internal rail tells the payer (#1589 N-P0-01)", () => {
  it("stages one refund-processed notice inside the tx and attempts it after", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      ...orgFundedPayment("org_wallet_1_a"),
      userId: "user-1",
      organizationId: "org-1",
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
      initiatedByUserId: "user-1",
    });

    expect(mockNotifyRefundProcessed).toHaveBeenCalledTimes(1);
    const [userId, payload, opts] = mockNotifyRefundProcessed.mock.calls[0];
    expect(userId).toBe("user-1");
    expect(payload).toMatchObject({
      amount: 100_000,
      currency: "INR",
      returnedTo: "ORGANISATION",
    });
    expect(opts).toMatchObject({
      entityRef: `payment:${PAYMENT_ID}`,
      tx: expect.anything(),
    });
    expect(mockStageRefundProcessedEmail).toHaveBeenCalledTimes(1);
    expect(mockAttemptTrigger).toHaveBeenCalledWith({ id: "bell-1" });
    expect(mockAttemptStagedEmails).toHaveBeenCalledTimes(1);
  });

  it("a hand refund that settles a host cancel's owed refund announces it as required", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      ...orgFundedPayment("org_wallet_1_a"),
      userId: "user-1",
      organizationId: "org-1",
    });
    mockTxPaymentFindUnique.mockResolvedValueOnce({
      refundOwedKey: "cancel:appt-1:pay-1",
      refundOwedPaise: null,
      refundOwedReason: cancelRefundReason(100, "consultant"),
      refundOwedAttempts: 0,
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "support refund",
      initiatedByUserId: "ops-1",
      settlesOwedByHand: true,
    });

    const [, , opts] = mockNotifyRefundProcessed.mock.calls[0];
    expect(opts.required).toEqual({
      kind: "REFUND_FROM_HOST_CANCEL",
      recipients: ["user-1"],
    });
  });

  it("a partial refund tells the payer the requested amount, not the payment's, and which sessions our own problem took", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      ...orgFundedPayment("org_wallet_1_a"),
      userId: "user-1",
      organizationId: "org-1",
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 40_000,
      reason: cancelRefundReason(40, "consultee", {
        sessions: 2,
        refundPaise: 40_000,
      }),
    });

    expect(mockNotifyRefundProcessed.mock.calls[0][1]).toMatchObject({
      amount: 40_000,
      note: "It includes 2 sessions lost to a problem on our side, returned in full.",
    });
    expect(mockStageRefundProcessedEmail.mock.calls[0][1]).toMatchObject({
      amountPaise: 40_000,
      reason: cancelRefundReason(40, "consultee", {
        sessions: 2,
        refundPaise: 40_000,
      }),
    });
  });

  it("stages nothing for a gateway refund — the webhook owns that notice", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "pay_ABC",
      userId: "payer-1",
    });
    mockRefundPayment.mockResolvedValue({
      refundId: "r1",
      amountRefundedPaise: 100_000,
    });

    await refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancel" });

    expect(mockNotifyRefundProcessed).not.toHaveBeenCalled();
    expect(mockStageRefundProcessedEmail).not.toHaveBeenCalled();
  });
});

describe("keepSeatIfPartial: the seat ends once the payment is fully returned", () => {
  const seatEnded = () =>
    mockTransitionParticipant.mock.calls.some((c) => c[2] === "REFUNDED");

  it("internal rail: a partial keeps the seat", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_wallet_1_a"));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 10_000,
      reason: "goodwill",
      keepSeatIfPartial: true,
    });

    expect(seatEnded()).toBe(false);
  });

  it("internal rail: an explicit amount equal to the balance ends the seat", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_wallet_1_a"));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 100_000,
      reason: "goodwill",
      keepSeatIfPartial: true,
    });

    expect(seatEnded()).toBe(true);
  });

  it("internal rail: a partial that returns the rest ends the seat", async () => {
    mockRefundFindMany.mockResolvedValue([{ amountPaise: 60_000 }]);
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce(orgFundedPayment("org_wallet_1_a"));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 40_000,
      reason: "goodwill",
      keepSeatIfPartial: true,
    });

    expect(seatEnded()).toBe(true);
  });

  it("gateway rail: a PENDING answer or a replay with a stored decision drives no revocation", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "pay_ABC",
      userId: "payer-1",
    });
    mockRefundPayment
      .mockResolvedValueOnce({
        refundId: "r1",
        amountRefundedPaise: 100_000,
        status: "PENDING",
      })
      .mockResolvedValueOnce({
        refundId: "r1",
        amountRefundedPaise: 100_000,
        status: "SUCCEEDED",
        endsSeat: true,
      });

    for (let i = 0; i < 2; i++)
      await refundBookingPayment({
        paymentId: PAYMENT_ID,
        reason: "cancel",
        dedupeKey: "cancel:k",
      });

    expect(seatEnded()).toBe(false);
    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });
});

describe("the access revocation a seat-ending refund owes", () => {
  const internalPayment = () =>
    mockPaymentFindUnique
      .mockResolvedValueOnce({
        paymentIntent: "org_wallet_1_a",
        userId: "payer-1",
      })
      .mockResolvedValueOnce({
        ...orgFundedPayment("org_wallet_1_a"),
        userId: "payer-1",
      });

  it("internal rail: writes the intent through its transaction and drives that generation", async () => {
    internalPayment();

    await refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancel" });

    expect(mockGlobalRetryWrite).not.toHaveBeenCalled();
    expect(mockCommittedRetryRows).toEqual([
      expect.objectContaining({
        kind: "REFUND_ACCESS_REVOKE",
        planId: "refund-row-1",
        userId: "payer-1",
      }),
    ]);
    // The internal rail's stamp and its SEAT row share its settlement transaction.
    expect(mockTransitionParticipant).toHaveBeenCalledWith(
      expect.objectContaining({ appointmentParticipant: expect.anything() }),
      { paymentId: PAYMENT_ID },
      "REFUNDED",
      { history: { reason: "refunded", actorUserId: null } },
    );
    const { nextRetryAt } = mockCommittedRetryRows[0] as { nextRetryAt: Date };
    expect(mockRevokeRefundedSeatAccess).toHaveBeenCalledWith(
      { refundId: "refund-row-1", payerUserId: "payer-1" },
      nextRetryAt,
    );
  });

  it("internal rail: a transaction that throws after the intent leaves no row and drives nothing", async () => {
    internalPayment();
    mockNotifyRefundProcessed.mockRejectedValueOnce(new Error("db blip"));

    await expect(
      refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancel" }),
    ).rejects.toThrow("db blip");

    expect(mockTxRetryCreateMany).toHaveBeenCalledTimes(1);
    expect(mockCommittedRetryRows).toEqual([]);
    expect(mockGlobalRetryWrite).not.toHaveBeenCalled();
    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });

  it("internal rail: a keepSeatIfPartial partial owes no revocation", async () => {
    internalPayment();

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      amountPaise: 10_000,
      reason: "goodwill",
      keepSeatIfPartial: true,
    });

    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
    expect(mockCommittedRetryRows).toEqual([]);
  });
});

describe("a replayed refund follows the seat decision stored on its row", () => {
  // ₹1,000 seat; the first call under the key refunded ₹100 and kept the seat.
  const keptSeatReplay = {
    refundId: "refund-row-1",
    paymentId: PAYMENT_ID,
    amountRefundedPaise: 10_000,
    status: "SUCCEEDED" as const,
    endsSeat: false,
  };
  const seatEnded = () =>
    mockTransitionParticipant.mock.calls.some((c) => c[2] === "REFUNDED");
  const resend = (keepSeat?: boolean) =>
    refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "ops refund: goodwill",
      dedupeKey: "ops:k",
      ...(keepSeat ? { keepSeat } : { keepSeatIfPartial: true }),
    });
  const gateway = () =>
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "pay_ABC",
      userId: "payer-1",
    });

  it("gateway rail: a resend without an amount keeps the seat the first call kept", async () => {
    gateway();
    mockRefundPayment.mockResolvedValue(keptSeatReplay);

    await expect(resend()).resolves.toMatchObject({
      refundId: "refund-row-1",
      amountRefundedPaise: 10_000,
    });
    expect(seatEnded()).toBe(false);
    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });

  it("internal rail: a resend without an amount keeps the seat the first call kept", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "org_wallet_1_a",
      userId: "payer-1",
    });
    mockFindDedupedRefund.mockResolvedValue(keptSeatReplay);

    await expect(resend()).resolves.toMatchObject({
      refundId: "refund-row-1",
      rail: "INTERNAL",
    });
    expect(mockApplyReversal).not.toHaveBeenCalled();
    expect(seatEnded()).toBe(false);
    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });

  it("a replay while the refund is still PENDING answers it and touches no seat", async () => {
    // Support's full refund kept the seat (keepSeat) and is in flight; this replay omits keepSeat.
    gateway();
    mockRefundPayment.mockResolvedValue({
      refundId: "refund-row-1",
      paymentId: PAYMENT_ID,
      amountRefundedPaise: 50_000,
      status: "PENDING",
    });

    await expect(
      refundBookingPayment({
        paymentId: PAYMENT_ID,
        reason: "support refund",
        dedupeKey: "case-recommendation:rec-1",
      }),
    ).resolves.toMatchObject({ refundId: "refund-row-1", status: "PENDING" });
    expect(seatEnded()).toBe(false);
    expect(mockSettleRow).not.toHaveBeenCalled();
    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });
});

describe("a replayed row from before the seat intent was stored", () => {
  // A SUCCEEDED row with neither an intent nor a decision: the replaying request decides it, once.
  const legacy = {
    refundId: "refund-row-1",
    paymentId: PAYMENT_ID,
    amountRefundedPaise: 10_000,
    status: "SUCCEEDED" as const,
    legacySeat: true as const,
  };
  const seatEnded = () =>
    mockTransitionParticipant.mock.calls.some((c) => c[2] === "REFUNDED");
  const replay = (opts: { keepSeat?: boolean } = {}) => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "pay_ABC",
      userId: "payer-1",
    });
    mockRefundPayment.mockResolvedValue(legacy);
    return refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "admin refund",
      dedupeKey: "admin-refund-1",
      ...opts,
    });
  };

  it.each<[string, number[], number, boolean]>([
    [
      "keeps the seat while part of the payment is still refundable",
      [10_000],
      0,
      false,
    ],
    [
      "ends the seat once refunds and a lost chargeback returned it all",
      [70_000],
      30_000,
      true,
    ],
  ])("%s", async (_case, refunds, lostPaise, ends) => {
    mockSettleRow.mockResolvedValueOnce(settledRow({}, refunds, lostPaise));

    await replay();

    expect(seatEnded()).toBe(ends);
    expect(mockRefundUpdate).toHaveBeenCalledWith({
      where: { id: "refund-row-1", status: "SUCCEEDED" },
      data: { endsSeat: ends },
    });
    expect(mockRevokeRefundedSeatAccess).toHaveBeenCalledTimes(ends ? 1 : 0);
  });

  it("a keepSeat replay keeps the seat though nothing is left", async () => {
    mockSettleRow.mockResolvedValueOnce(settledRow({}, [100_000]));

    await replay({ keepSeat: true });

    expect(seatEnded()).toBe(false);
    expect(mockRevokeRefundedSeatAccess).not.toHaveBeenCalled();
  });

  it("an internal-rail legacy replay that returned everything ends the seat in the settle transaction", async () => {
    mockPaymentFindUnique.mockResolvedValue({
      paymentIntent: "org_wallet_1_a",
      userId: "payer-1",
    });
    mockFindDedupedRefund.mockResolvedValue({
      ...legacy,
      amountRefundedPaise: 100_000,
    });
    mockSettleRow.mockResolvedValueOnce(settledRow({}, [100_000]));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "admin refund",
      dedupeKey: "admin-refund-1",
      keepSeatIfPartial: true,
    });

    expect(mockApplyReversal).not.toHaveBeenCalled();
    expect(seatEnded()).toBe(true);
    const { nextRetryAt } = mockCommittedRetryRows[0] as { nextRetryAt: Date };
    expect(mockRevokeRefundedSeatAccess).toHaveBeenCalledWith(
      { refundId: "refund-row-1", payerUserId: "payer-1" },
      nextRetryAt,
    );
  });
});
