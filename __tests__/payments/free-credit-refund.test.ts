/**
 * @vitest-environment node
 */

/**
 * #1161 — the free_ (fully-credit-funded) cancellation rail.
 *
 * A booking paid entirely with referral credits carries a synthetic `free_`
 * intent and `Payment.amount === 0`: no gateway was ever involved, yet before
 * this rail existed the cancel path either died on UNKNOWN_GATEWAY or was
 * filtered out on `amount > 0`, so the buyer's credits were gone forever.
 *
 * Pinned here:
 *  - the rail never touches gateway routing (`refundPayment`)
 *  - it restores every consumed credit via reverseCreditsForPayment
 *  - it releases BookingUtilization (#1003 convention; no-op for personal
 *    bookings, which is all a free_ payment can be)
 *  - it mirrors the booking-time PLATFORM_PROMO journal: payables debited,
 *    earnings netted to REFUNDED, txn balanced to the paise
 *  - a second cancellation is a full no-op (the zero-amount Refund row is the
 *    claim) — credits are not double-restored
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockRefundPayment = vi.hoisted(() => vi.fn());
const mockApplyReversal = vi.hoisted(() => vi.fn());
const mockReverseCredits = vi.hoisted(() => vi.fn());
const mockReverseUtilization = vi.hoisted(() => vi.fn());
const mockPostLedgerTxn = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ transactionId: "txn", created: true }),
);
const mockAssertEarningTransition = vi.hoisted(() => vi.fn());
const mockRecordTdsReversal = vi.hoisted(() => vi.fn());
const mockPaymentFindUnique = vi.hoisted(() => vi.fn());
const mockFindDeduped = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null as unknown),
);
const mockStampTranches = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 0),
);
vi.mock("../../lib/payments/payouts/payment-hold", async () =>
  (
    await vi.importActual<typeof import("../fixtures/no-payout-to-stop")>(
      "../fixtures/no-payout-to-stop",
    )
  ).noPayoutToStop(),
);
vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/booking/mentorship-cycle", () => ({
  stampTranchesOnCancel: (...a: unknown[]) => mockStampTranches(...a),
}));

const tx = await vi.hoisted(async () => {
  const { creditRailTxBase } = await import("../fixtures/credit-rail-tx");
  return {
    ...creditRailTxBase(),
    payment: {
      findUniqueOrThrow: vi.fn(),
      // No owed-refund marker on the payment: the operator's return settles nothing.
      findUnique: vi.fn(async function () {
        return { refundOwedKey: null };
      }),
    },
    expertEarnings: {
      update: vi.fn(),
      findMany: vi.fn(async (..._a: unknown[]) => []),
      // W1c — `reverseFreeCreditSettlement` now writes through a CAS
      // `updateMany` (status-in-WHERE + `refundedSharePaise` pinned to the
      // pre-read) instead of a plain `update`. Without this the free-credit
      // rail throws `updateMany is not a function` on every run.
      // Typed with the CAS argument so `mock.calls` is inspectable — a
      // zero-parameter `vi.fn` types `calls` as `[][]` and the assertions
      // against the write silently stop type-checking.
      updateMany: vi.fn(async function (..._a: unknown[]) {
        return { count: 1 };
      }),
    },
    organizationEarnings: {
      update: vi.fn(),
      updateMany: vi.fn(async function (..._a: unknown[]) {
        return { count: 1 };
      }),
    },
    organizationPayout: {
      update: vi.fn(),
    },
    orgAuditLog: {
      create: vi.fn(),
    },
  };
});

vi.mock(
  "../../lib/payments/ledger/refund-reversal-basis",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/no-refund-reversal-basis")
    >("../fixtures/no-refund-reversal-basis"),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findUnique: (...a: unknown[]) => mockPaymentFindUnique(...a),
    },
    refund: {
      findUnique: async () => ({ metadata: { restoredPaise: 59_000 } }),
    },
    $transaction: (fn: (txClient: unknown) => unknown) => fn(tx),
  },
}));

vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => unknown) => fn(),
}));

vi.mock("../../lib/payments/operations/refund", () => ({
  refundPayment: (...a: unknown[]) => mockRefundPayment(...a),
  findDedupedRefund: (...a: unknown[]) => mockFindDeduped(...a),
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

// The real clawback writers, so their posting is observable; only the dispatcher is mocked.
vi.mock("../../lib/payments/operations/reversal-engine", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/operations/reversal-engine")
  >("../../lib/payments/operations/reversal-engine")),
  applyReversal: (...a: unknown[]) => mockApplyReversal(...a),
}));

const mockRestoreUpTo = vi.hoisted(() =>
  vi.fn(async (_p: string, _t: unknown, n: number, _r: string) => n),
);
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: (...a: unknown[]) => mockReverseCredits(...a),
  restoreCreditsForPaymentUpTo: (...a: [string, unknown, number, string]) =>
    mockRestoreUpTo(...a),
}));

// #1589 N-P0-01 — the credits rail now stages the payer's notice in the tx;
// the notice plumbing is boundary-mocked, the settlement is what is under test.
vi.mock("../../lib/novu", () => ({
  notifyRefundProcessed: vi.fn().mockResolvedValue(null),
  attemptTrigger: vi.fn(),
}));
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { REQUEST: 1 },
  MONEY_EMAIL_TYPES: { REFUND_PROCESSED: "REFUND_PROCESSED" },
  stageRefundProcessedEmail: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../lib/email/send-to-recipients", () => ({
  attemptStaged: vi.fn(),
}));

vi.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: (...a: unknown[]) => mockReverseUtilization(...a),
}));

vi.mock("../../lib/payments/payouts/earning-status", () => ({
  assertEarningStatusTransitionLegal: (...a: unknown[]) =>
    mockAssertEarningTransition(...a),
}));

vi.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: (...a: unknown[]) => mockRecordTdsReversal(...a),
  // No org TDS withheld in these fixtures, so the clawback is the whole share.
  recordOrgTdsReversal: vi.fn().mockResolvedValue(null),
}));

// Captured, not executed: the balance assertion below re-derives what the
// ledger would enforce, so a drift ships as a red test instead of a red
// production reconcile report.
const mockMintConsumerCreditNote = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  mintConsumerCreditNote: (...a: unknown[]) => mockMintConsumerCreditNote(...a),
}));
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));

import {
  refundBookingPayment,
  restoreSessionCredits,
} from "../../lib/payments/operations/booking-refund";
import { CREDIT_FUNDED, creditStillConsumed } from "../fixtures/credit-rail-tx";

const PAYMENT_ID = "pay-free-1";

/** ₹1,000 + ₹180 GST booking, fully covered by referral credits. */
function freeCreditSettlement() {
  return {
    originalAmountPaise: 100_000,
    taxAmountPaise: 18_000,
    createdAt: new Date(),
    legs: [{ source: "REFERRAL_CREDIT", amountPaise: 118_000 }],
    earnings: [
      {
        id: "ce-1",
        expertProfileId: "cp-1",
        expertSharePaise: 80_000,
        refundedSharePaise: 0,
        status: "PENDING",
        payoutId: null,
      },
    ],
    organizationEarnings: [],
  };
}

function sum(
  postings: Array<{ direction: string; amountPaise: number }>,
  d: string,
) {
  return postings
    .filter((p) => p.direction === d)
    .reduce((s, p) => s + p.amountPaise, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  tx.refund.findFirst.mockResolvedValue(null);
  tx.refund.create.mockResolvedValue({ id: "refund-row-1" });
  // W1c — the earnings reversal now lands through the CAS `updateMany`;
  // a `{count: 1}` return is what makes the helper report it won.
  tx.expertEarnings.updateMany.mockResolvedValue({ count: 1 });
  tx.organizationEarnings.update.mockResolvedValue({});
  tx.payment.findUniqueOrThrow.mockResolvedValue(freeCreditSettlement());
  mockReverseCredits.mockResolvedValue(118_000);
  mockReverseUtilization.mockResolvedValue(undefined);
  creditStillConsumed(tx.referralCreditUsage);
});

describe("refundBookingPayment — free_ credit rail (#1161)", () => {
  it("restores credits, reverses utilization, nets earnings and posts the mirrored journal — never touching the gateway", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
      });

    const result = await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
      initiatedByUserId: "user-1",
    });

    // The whole point of the rail: no gateway call, ever.
    expect(mockRefundPayment).not.toHaveBeenCalled();
    expect(mockApplyReversal).not.toHaveBeenCalled();

    expect(result).toEqual({
      refundId: "refund-row-1",
      amountRefundedPaise: 0,
      rail: "CREDITS",
    });
    // No amounts passed → full restoration of every usage row.
    expect(mockReverseCredits).toHaveBeenCalledWith(
      PAYMENT_ID,
      tx,
      undefined,
      undefined,
      "refund-row-1",
    );
    // The consumer invoice is reversed for the whole credit-funded value.
    expect(mockMintConsumerCreditNote).toHaveBeenCalledWith(tx, {
      paymentId: PAYMENT_ID,
      refundId: "refund-row-1",
      amountPaise: 118_000,
      reason: "cancellation",
    });
    expect(mockReverseUtilization).toHaveBeenCalledWith(tx, {
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });
    expect(tx.refund.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentId: PAYMENT_ID,
          amountPaise: 0,
          status: "SUCCEEDED",
          endsSeat: true,
          refundId: expect.stringMatching(/^credits_/),
        }),
      }),
    );

    // The payable's source row nets first, so payout math follows the ledger.
    // W1c — CAS-in-WHERE: the WHERE now pins the source status AND the
    // pre-read `refundedSharePaise`, so a concurrent reversal cannot both
    // win, and the value written is absolute rather than an `increment`.
    expect(tx.expertEarnings.updateMany).toHaveBeenCalledWith({
      where: {
        id: "ce-1",
        status: "PENDING",
        refundedSharePaise: 0,
      },
      data: { refundedSharePaise: 80_000, status: "REFUNDED" },
    });
    // Its reversal row names the credit return's own Refund row.
    expect(
      tx.expertEarningsReversal.create.mock.calls.map(
        (call) => (call[0] as { data: Record<string, unknown> }).data,
      ),
    ).toEqual([
      expect.objectContaining({
        expertEarningsId: "ce-1",
        amountPaise: 80_000,
        refundedTotalPaise: 80_000,
        fromStatus: "PENDING",
        cause: "CREDIT_RETURN",
        refundId: "refund-row-1",
      }),
    ]);
    expect(mockAssertEarningTransition).toHaveBeenCalledWith(
      "ce-1",
      "PENDING",
      "REFUNDED",
    );

    // Mirror of the booking-time journal: PLATFORM_PROMO back to credit;
    // payables, GST and the fee plug debited. Balanced to the paise.
    expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
    const posting = mockPostLedgerTxn.mock.calls[0][1];
    expect(posting).toEqual(
      expect.objectContaining({
        kind: "REFUND",
        paymentId: PAYMENT_ID,
        idempotencyKey: "refund:refund-row-1",
      }),
    );
    expect(sum(posting.postings, "DEBIT")).toBe(
      sum(posting.postings, "CREDIT"),
    );
    expect(posting.postings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account: { kind: "PLATFORM_PROMO" },
          direction: "CREDIT",
          amountPaise: 118_000,
        }),
        expect.objectContaining({
          account: { kind: "EXPERT_PAYABLE", expertProfileId: "cp-1" },
          direction: "DEBIT",
          amountPaise: 80_000,
        }),
        expect.objectContaining({
          account: { kind: "GST_PAYABLE" },
          direction: "DEBIT",
          amountPaise: 18_000,
        }),
        // Residual: funding − shares − GST = the platform's fee slice.
        expect.objectContaining({
          account: { kind: "PLATFORM_FEE" },
          direction: "DEBIT",
          amountPaise: 20_000,
        }),
      ]),
    );
  });

  it("past the CGST s.34(2) cutoff posts no GST_PAYABLE debit — the platform bears the tax", async () => {
    tx.payment.findUniqueOrThrow.mockResolvedValue({
      ...freeCreditSettlement(),
      createdAt: new Date("2024-05-01T00:00:00Z"),
    });
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
      });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
      initiatedByUserId: "user-1",
    });

    const posting = mockPostLedgerTxn.mock.calls[0][1];
    expect(
      posting.postings.some(
        (p: { account: { kind: string } }) => p.account.kind === "GST_PAYABLE",
      ),
    ).toBe(false);
    expect(posting.postings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account: { kind: "PLATFORM_FEE" },
          direction: "DEBIT",
          amountPaise: 38_000,
        }),
      ]),
    );
  });

  it("is a no-op on a second cancellation — the zero-amount Refund row is the idempotency claim", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
      });
    tx.refund.findFirst.mockResolvedValue({ id: "refund-row-already" });

    await expect(
      refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancellation" }),
    ).rejects.toMatchObject({ code: "ALREADY_FULLY_REFUNDED" });

    // Nothing restored twice, nothing posted twice.
    expect(mockReverseCredits).not.toHaveBeenCalled();
    expect(mockReverseUtilization).not.toHaveBeenCalled();
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
    expect(tx.refund.create).not.toHaveBeenCalled();
  });

  const creditPayment = (over: Record<string, unknown>) =>
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
        ...over,
      });

  it("refuses a price-free seat: no ₹0 refund row and the seat stays live", async () => {
    creditPayment({ originalAmountPaise: 0 });

    await expect(
      refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancellation" }),
    ).rejects.toMatchObject({ code: "PRICE_FREE_PAYMENT" });
    expect(tx.refund.create).not.toHaveBeenCalled();
    expect(tx.appointmentParticipant.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a credit booking whose credit already all came back, but reverses a 100% discount that spent none", async () => {
    creditPayment({});
    tx.referralCreditUsage.aggregate.mockResolvedValueOnce({
      _sum: { amountPaise: 0 },
      _count: { _all: 1 },
    });
    await expect(
      refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancellation" }),
    ).rejects.toMatchObject({ code: "ALREADY_FULLY_REFUNDED" });
    expect(tx.refund.create).not.toHaveBeenCalled();

    creditPayment({});
    tx.referralCreditUsage.aggregate.mockResolvedValueOnce({
      _sum: { amountPaise: null },
      _count: { _all: 0 },
    });
    await expect(
      refundBookingPayment({ paymentId: PAYMENT_ID, reason: "cancellation" }),
    ).resolves.toMatchObject({ rail: "CREDITS" });
    expect(tx.refund.create).toHaveBeenCalledTimes(1);
    // The discount spent no credit, but its booking journal still reverses and the seat ends.
    expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
    expect(tx.appointmentParticipant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "REFUNDED" }),
      }),
    );
  });

  it("refuses to keep the seat: returning a credit booking ends it", async () => {
    creditPayment({});

    await expect(
      refundBookingPayment({
        paymentId: PAYMENT_ID,
        reason: "support refund",
        keepSeat: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });
    expect(tx.refund.create).not.toHaveBeenCalled();
    expect(tx.appointmentParticipant.updateMany).not.toHaveBeenCalled();
    // The refusal came before the rail read the payment a second time.
    mockPaymentFindUnique.mockReset();
  });

  it("skips the ledger settlement when no earnings rows exist — there is no journal to invert", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
      });
    tx.payment.findUniqueOrThrow.mockResolvedValue({
      ...freeCreditSettlement(),
      earnings: [],
      organizationEarnings: [],
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // Credits and utilization still restore — only the counter-posting waits
    // for a mirrored original.
    expect(mockReverseCredits).toHaveBeenCalled();
    expect(mockReverseUtilization).toHaveBeenCalled();
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
  });

  it("lets PLATFORM_FEE absorb a negative residual instead of dropping the posting", async () => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
      });
    // A discount code shrank the credit funding below the shares + GST.
    tx.payment.findUniqueOrThrow.mockResolvedValue({
      ...freeCreditSettlement(),
      legs: [{ source: "REFERRAL_CREDIT", amountPaise: 106_200 }],
      earnings: [
        {
          id: "ce-1",
          expertProfileId: "cp-1",
          expertSharePaise: 90_000,
          refundedSharePaise: 0,
          status: "PENDING",
          payoutId: null,
        },
      ],
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    const posting = mockPostLedgerTxn.mock.calls[0][1];
    expect(sum(posting.postings, "DEBIT")).toBe(
      sum(posting.postings, "CREDIT"),
    );
    // 106,200 − 90,000 − 18,000 = −1,800 → credited back through the fee.
    expect(posting.postings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: 1_800,
        }),
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// #1218-triage — the org-clawback and TDS branches of
// reverseFreeCreditSettlement were never exercised (all fixtures had empty
// organizationEarnings and payoutId: null).
// ---------------------------------------------------------------------------
describe("free_ credit rail — org clawback + TDS reversal branches", () => {
  beforeEach(() => {
    mockPaymentFindUnique
      .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
      .mockResolvedValueOnce({
        id: PAYMENT_ID,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        ...CREDIT_FUNDED,
      });
  });

  it("nets PAID-out expert earnings and reverses their TDS", async () => {
    tx.payment.findUniqueOrThrow.mockResolvedValue({
      ...freeCreditSettlement(),
      earnings: [
        {
          id: "ce-paid",
          expertProfileId: "cp-1",
          expertSharePaise: 80_000,
          refundedSharePaise: 0,
          status: "PAID",
          payoutId: "payout-9",
        },
      ],
    });

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // The paid share nets to REFUNDED…
    const earningUpdate = tx.expertEarnings.updateMany.mock.calls.find(
      (args: unknown[]) =>
        (args[0] as { where?: { id?: string } })?.where?.id === "ce-paid",
    );
    // Absolute-set semantics on this rail (not {increment}) — the whole point
    // of the CAS: two writers can only compose to min(share, a + b).
    expect(earningUpdate).toBeDefined();
    expect(
      (earningUpdate![0] as { data: Record<string, unknown> }).data,
    ).toMatchObject({
      status: "REFUNDED",
      refundedSharePaise: 80_000,
    });
    // …and the withholding against its payout is reversed.
    expect(mockRecordTdsReversal).toHaveBeenCalledWith(
      expect.anything(), // tx client
      expect.objectContaining({
        payoutId: "payout-9",
        earning: expect.objectContaining({ id: "ce-paid" }),
      }),
    );
    // Journal still balances with the paid-share debit included.
    const postings = mockPostLedgerTxn.mock.calls[0][1].postings;
    expect(sum(postings, "DEBIT")).toBe(sum(postings, "CREDIT"));
  });

  it("claws back a COMPLETED org payout and writes the audit row", async () => {
    tx.payment.findUniqueOrThrow.mockResolvedValue({
      ...freeCreditSettlement(),
      organizationEarnings: [
        {
          id: "oe-1",
          organizationId: "org-1",
          orgSharePaise: 20_000,
          refundedAmountPaise: 0,
          status: "PAID",
          orgPayoutId: "opayout-7",
          orgPayout: { status: "COMPLETED", clawbackInitiatedAt: null },
        },
      ],
      // No expert side — org-collaborator-only settlement.
      earnings: [],
    });
    // The org rail writes through the shared CAS primitive, which uses
    // `updateMany` with the status set AND the prior amount repeated in the
    // WHERE — a plain `update({ where: { id } })` would let two concurrent
    // writers both land. Capture the whole call so the predicate is asserted,
    // not just the write.
    const orgEarningUpdates: Array<{
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }> = [];
    // The stub's `updateMany` is declared over `..._a: unknown[]`, so the
    // implementation has to take that shape and narrow inside — a typed
    // destructured parameter is contravariantly incompatible.
    tx.organizationEarnings.updateMany.mockImplementation(
      async (...args: unknown[]) => {
        const { where, data } = (args[0] ?? {}) as {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        };
        orgEarningUpdates.push({ where, data });
        return { count: 1 };
      },
    );

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // Org share flips to REFUNDED with the full proration.
    expect(orgEarningUpdates[0]?.data).toMatchObject({
      status: "REFUNDED",
      refundedAmountPaise: 20_000, // absolute set, not an increment
    });
    // …and only for a row that is still a refundable source carrying the
    // amount we read. Without the pinned amount in the WHERE a concurrent
    // refund would let this write double-apply on top of it.
    expect(orgEarningUpdates[0]?.where).toMatchObject({
      id: "oe-1",
      refundedAmountPaise: 0,
      status: "PAID",
    });
    // Clawback recorded on the COMPLETED payout — exactly once stamped.
    const clawback = (
      tx.organizationPayout.update.mock.calls as [
        { data?: { clawbackAmountPaise?: unknown } },
      ][]
    ).find(
      ([arg]: [{ data?: { clawbackAmountPaise?: unknown } }]) =>
        !!arg.data?.clawbackAmountPaise,
    );
    expect(clawback?.[0].data?.clawbackAmountPaise).toEqual({
      increment: 20_000,
    });
    expect(tx.orgAuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ category: "PAYOUT" }),
      }),
    );
    // And the journal balances with the ORG_PAYABLE debit present.
    const postings =
      mockPostLedgerTxn.mock.calls[mockPostLedgerTxn.mock.calls.length - 1][1]
        .postings;
    expect(
      postings.some(
        (p: { account: { kind: string }; direction: string }) =>
          p.account.kind === "ORG_PAYABLE" && p.direction === "DEBIT",
      ),
    ).toBe(true);
    expect(sum(postings, "DEBIT")).toBe(sum(postings, "CREDIT"));
    // #1582 C-P1-02c — the counter and the clawback journal are one write:
    // exactly one balanced `clawback:<refund>:<payout>:<share>` posting in the tx.
    const clawbackPosts = (
      mockPostLedgerTxn.mock.calls as [
        unknown,
        { idempotencyKey: string; postings: Parameters<typeof sum>[0] },
      ][]
    ).filter(([, arg]) => arg.idempotencyKey.startsWith("clawback:"));
    expect(clawbackPosts).toHaveLength(1);
    expect(clawbackPosts[0][1].idempotencyKey).toBe(
      "clawback:refund-row-1:opayout-7:oe-1",
    );
    expect(sum(clawbackPosts[0][1].postings, "DEBIT")).toBe(20_000);
    expect(sum(clawbackPosts[0][1].postings, "CREDIT")).toBe(20_000);
  });
});

// #1771 K-5 — a live seat gets back its two host-cancelled, unmade sessions pro
// rata (half the earning, half the journal, seat kept); a future live one is refused.
it("returns only missed, unmade sessions to a live credit seat", async () => {
  const start = (d: number) => new Date(Date.now() + d * 86_400_000);
  const seatPayment = {
    id: PAYMENT_ID,
    userId: "user-1",
    organizationId: null,
    currency: "INR",
    paymentStatus: "SUCCEEDED",
    paymentGateway: "RAZORPAY",
    paymentIntent: "free_1730000000_abc",
    createdAt: start(-30),
    appointmentId: "appt-1",
    appointment: { classId: "cls-1" },
  };
  mockPaymentFindUnique
    .mockResolvedValueOnce(seatPayment)
    .mockResolvedValueOnce(seatPayment);
  tx.referralCreditUsage.findMany.mockResolvedValue([
    { amountPaise: 118_000, originalAmountPaise: 118_000 },
  ]);
  tx.appointmentParticipant.findFirst.mockResolvedValue({
    createdAt: start(-30),
    status: "CONFIRMED",
    sessionsSold: [1, 2, 3, 4],
  });
  tx.appointment.findUnique.mockResolvedValue({
    class: { classPlan: { totalSessions: 4 } },
  });
  tx.appointmentOccurrence.findMany.mockResolvedValue(
    [1, 2, 3, 4].map((o) => ({
      id: `occ-${o}`,
      ordinal: o,
      startsAt: start(o),
      endsAt: start(o + 0.04),
      completionStatus: o <= 2 ? "CANCELLED" : "SCHEDULED",
      movedAt: null,
      hostCancelledAt: o <= 2 ? start(-1) : null,
      seatsSettledAt: null,
    })),
  );

  const r = await restoreSessionCredits({
    paymentId: PAYMENT_ID,
    sessions: 2,
    reason: "host missed two sessions",
    initiatedByUserId: "admin-1",
    dedupeKey: "ops:abc",
  });

  expect(r).toMatchObject({ rail: "CREDITS", restoredPaise: 59_000 });
  expect(mockRestoreUpTo).toHaveBeenCalledWith(
    PAYMENT_ID,
    tx,
    59_000,
    "refund-row-1",
  );
  // W1c — CAS-in-WHERE, same shape as the assertion above.
  //
  // The `data` carries NO `status`, where the old write restated `"PENDING"` —
  // the row's own current value, so that write was a no-op. The helper only sets
  // `status` when the reversal actually exhausts the share, which is the whole
  // point of making the write absolute rather than incremental: a transition
  // that did not happen is not written. The row is left PENDING either way.
  expect(tx.expertEarnings.updateMany).toHaveBeenCalledWith({
    where: {
      id: "ce-1",
      status: "PENDING",
      refundedSharePaise: 0,
    },
    data: { refundedSharePaise: 40_000 },
  });
  const posting = mockPostLedgerTxn.mock.calls[0][1];
  expect(sum(posting.postings, "CREDIT")).toBe(59_000);
  expect(sum(posting.postings, "DEBIT")).toBe(59_000);
  expect(tx.appointmentParticipant.updateMany).not.toHaveBeenCalled();
  // A class seat's earnings hold on their own sessions, not plan tranches.
  expect(mockStampTranches).not.toHaveBeenCalled();

  await expect(
    restoreSessionCredits({
      paymentId: PAYMENT_ID,
      sessions: 3,
      reason: "and one still ahead",
      initiatedByUserId: "admin-1",
      dedupeKey: "ops:def",
    }),
  ).rejects.toMatchObject({ code: "AMOUNT_EXCEEDS_REFUNDABLE" });
});

// A cancelled credit-funded mentorship gets back only its undelivered
// sessions, at the credit over the plan's sessions; a live plan gets nothing.
it("returns the undelivered sessions of a cancelled credit-funded mentorship", async () => {
  const subPayment = {
    id: PAYMENT_ID,
    userId: "user-1",
    organizationId: null,
    currency: "INR",
    paymentStatus: "SUCCEEDED",
    paymentGateway: "RAZORPAY",
    paymentIntent: "free_1730000000_sub",
    createdAt: new Date(Date.now() - 60 * 86_400_000),
    appointmentId: "appt-sub",
    appointment: { classId: null, mentorshipId: "sub-1" },
  };
  mockPaymentFindUnique
    .mockResolvedValueOnce(subPayment)
    .mockResolvedValueOnce(subPayment);
  tx.referralCreditUsage.findMany.mockResolvedValue([
    { amountPaise: 120_000, originalAmountPaise: 120_000 },
  ]);
  tx.appointment.findUnique.mockResolvedValue({
    mentorship: {
      status: "CANCELLED",
      sessionsTotal: 12,
      mentorshipPlan: { totalSessions: 12 },
    },
  });
  tx.appointmentOccurrence.count.mockResolvedValue(10);

  const r = await restoreSessionCredits({
    paymentId: PAYMENT_ID,
    sessions: 2,
    reason: "cancelled after ten sessions",
    initiatedByUserId: "admin-1",
    dedupeKey: "ops:sub",
  });

  expect(r).toMatchObject({ rail: "CREDITS", restoredPaise: 20_000 });
  expect(mockRestoreUpTo).toHaveBeenCalledWith(
    PAYMENT_ID,
    tx,
    20_000,
    "refund-row-1",
  );
  // The ended plan's tranches waited unheld for this return; they hold now.
  expect(mockStampTranches).toHaveBeenCalledWith(tx, {
    paymentId: PAYMENT_ID,
    now: expect.any(Date),
  });

  await expect(
    restoreSessionCredits({
      paymentId: PAYMENT_ID,
      sessions: 3,
      reason: "one more than undelivered",
      initiatedByUserId: "admin-1",
      dedupeKey: "ops:sub-2",
    }),
  ).rejects.toMatchObject({ code: "AMOUNT_EXCEEDS_REFUNDABLE" });
});

// #1771 PR round — a keyed replay answers the first return's amount and
// restores nothing a second time.
it("replays a credit return without restoring twice", async () => {
  mockPaymentFindUnique.mockResolvedValueOnce({
    id: PAYMENT_ID,
    paymentStatus: "SUCCEEDED",
    paymentIntent: "free_1730000000_abc",
    appointmentId: "appt-1",
    appointment: { classId: "cls-1" },
  });
  mockFindDeduped.mockResolvedValueOnce({
    refundId: "refund-first",
    amountRefundedPaise: 0,
  });
  const r = await restoreSessionCredits({
    paymentId: PAYMENT_ID,
    sessions: 2,
    reason: "host missed two sessions",
    initiatedByUserId: "admin-1",
    dedupeKey: "ops:abc",
  });
  expect(r).toMatchObject({ refundId: "refund-first", restoredPaise: 59_000 });
  expect(tx.refund.create).not.toHaveBeenCalled();
  expect(mockRestoreUpTo).not.toHaveBeenCalled();
});
