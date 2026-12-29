/**
 * @vitest-environment node
 */

/**
 * #Bugfix — callers must post the APPLIED reversal, not the REQUESTED one.
 *
 * `applyCappedEarningReversal` returns `reversedPaise`, which is `<= request`:
 * it clamps to `share - refundedSharePaise`, and on a lost race it re-reads and
 * takes only the residual. Every caller used to post its ledger journal and its
 * `recordTdsReversal(...)` from its own requested figure, so after a partial
 * application the books claimed paise the earning never absorbed — which is
 * exactly what `reconcile-ledgers` raises as EARNINGS_LEDGER_DRIFT (and an
 * append-only journal cannot be repaired).
 *
 * Driven through the free_ credits rail (`reverseFreeCreditSettlement`), whose
 * `payoutId`-bearing row exercises the TDS branch at the same time. The mock
 * scaffolding and the WHERE-honouring earnings fake follow
 * `free-credit-refund.test.ts` / `earning-refund-cas.test.ts`.
 *
 * Pinned here:
 *  - a request above the remaining cap posts the APPLIED paise (journal AND TDS)
 *  - a CAS refused twice (fully-refused) posts nothing: no TDS, no payable debit
 *  - a zero-amount outcome posts nothing — and never a 0-paise posting, which
 *    the real `postLedgerTxn` THROWS on (each posting must be positive paise)
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockRefundPayment = vi.hoisted(() => vi.fn());
const mockApplyReversal = vi.hoisted(() => vi.fn());
const mockReverseCredits = vi.hoisted(() => vi.fn());
const mockReverseUtilization = vi.hoisted(() => vi.fn());
const mockPostLedgerTxn = vi.hoisted(() => vi.fn());
const mockAssertEarningTransition = vi.hoisted(() => vi.fn());
const mockRecordTdsReversal = vi.hoisted(() => vi.fn());
const mockPaymentFindUnique = vi.hoisted(() => vi.fn());
const mockFindDeduped = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null as unknown),
);

type Earn = {
  id: string;
  expertProfileId: string;
  expertSharePaise: number;
  refundedSharePaise: number;
  status: string;
  payoutId: string | null;
};

const tx: Record<string, Record<string, Mock>> = await vi.hoisted(async () => {
  const { creditRailTxBase } = await import("../fixtures/credit-rail-tx");
  return {
    ...creditRailTxBase(),
    payment: { findUniqueOrThrow: vi.fn() },
    expertEarnings: {
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
    },
    organizationEarnings: {
      update: vi.fn(),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    organizationPayout: { update: vi.fn() },
    orgAuditLog: { create: vi.fn() },
  };
});

vi.mock("../../lib/payments/payouts/payment-hold", async () =>
  (
    await vi.importActual<typeof import("../fixtures/no-payout-to-stop")>(
      "../fixtures/no-payout-to-stop",
    )
  ).noPayoutToStop(),
);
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
      findUnique: async () => ({ metadata: { restoredPaise: 118_000 } }),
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

vi.mock("../../lib/payments/operations/reversal-engine", () => ({
  applyReversal: (...a: unknown[]) => mockApplyReversal(...a),
  // No org earnings in these fixtures, so the clawback never runs — stubbed
  // rather than requireActual'd to keep the module graph out of the suite.
  postPayoutClawback: vi.fn(),
}));

vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: (...a: unknown[]) => mockReverseCredits(...a),
  restoreCreditsForPaymentUpTo: vi.fn(
    async (_p: string, _t: unknown, n: number) => n,
  ),
}));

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
}));

// Captured, not executed: the balance assertion re-derives what the real
// poster would enforce, so a drift ships as a red test rather than a red
// production reconcile report.
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  mintConsumerCreditNote: vi.fn().mockResolvedValue({
    consumerCreditNoteId: null,
  }),
}));
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));

import { refundBookingPayment } from "../../lib/payments/operations/booking-refund";
import { CREDIT_FUNDED, creditStillConsumed } from "../fixtures/credit-rail-tx";

const PAYMENT_ID = "pay-free-1";

/** ₹1,000 + ₹180 GST booking, fully covered by referral credits. */
function settlement(earnings: Earn[]) {
  return {
    originalAmountPaise: 100_000,
    taxAmountPaise: 18_000,
    createdAt: new Date(),
    legs: [{ source: "REFERRAL_CREDIT", amountPaise: 118_000 }],
    earnings,
    organizationEarnings: [],
  };
}

/** ₹800 expert share, ₹300 already clawed back by an earlier reversal. */
function partlyReversedEarning(): Earn {
  return {
    id: "ce-1",
    expertProfileId: "cp-1",
    expertSharePaise: 80_000,
    refundedSharePaise: 30_000,
    status: "READY",
    payoutId: "po-1",
  };
}

/**
 * An `expertEarnings` delegate whose `updateMany` really evaluates the
 * WHERE — a mock that ignored the predicates would pass regardless of the code
 * under test. `refuseAlways` models a row a concurrent writer keeps outrunning.
 */
function earningsDelegate(rows: Earn[], refuseAlways = false) {
  const updateMany = vi.fn(
    async ({
      where,
      data,
    }: {
      where: {
        id: string;
        status?: { in: string[] };
        refundedSharePaise?: number;
      };
      data: Partial<Earn>;
    }) => {
      if (refuseAlways) return { count: 0 };
      const r = rows.find((e) => e.id === where.id);
      if (!r) return { count: 0 };
      if (where.status?.in && !where.status.in.includes(r.status))
        return { count: 0 };
      if (
        where.refundedSharePaise !== undefined &&
        where.refundedSharePaise !== r.refundedSharePaise
      ) {
        return { count: 0 };
      }
      Object.assign(r, data);
      return { count: 1 };
    },
  );
  const findUnique = vi.fn(async ({ where }: { where: { id: string } }) => {
    const r = rows.find((e) => e.id === where.id);
    return r
      ? { status: r.status, refundedSharePaise: r.refundedSharePaise }
      : null;
  });
  return { updateMany, findUnique };
}

function sum(
  postings: Array<{ direction: string; amountPaise: number }>,
  d: string,
) {
  return postings
    .filter((p) => p.direction === d)
    .reduce((s, p) => s + p.amountPaise, 0);
}

type PostingArg = {
  account: { kind: string };
  direction: string;
  amountPaise: number;
};

function lastPosting(): PostingArg[] {
  const calls = mockPostLedgerTxn.mock.calls;
  return calls[calls.length - 1]?.[1]?.postings ?? [];
}

function postingFor(kind: string) {
  return lastPosting().find(
    (p) => p.account.kind === kind && p.direction === "DEBIT",
  );
}

/** The real `postLedgerTxn` rejects any posting that is not positive paise. */
function expectNoZeroAmountPosting() {
  for (const call of mockPostLedgerTxn.mock.calls) {
    for (const p of call[1].postings) {
      expect(Number.isInteger(p.amountPaise)).toBe(true);
      expect(p.amountPaise).toBeGreaterThan(0);
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  tx.refund.findFirst.mockResolvedValue(null);
  tx.refund.create.mockResolvedValue({ id: "refund-row-1" });
  mockReverseCredits.mockResolvedValue(118_000);
  mockReverseUtilization.mockResolvedValue(undefined);
  mockPaymentFindUnique
    .mockResolvedValueOnce({ paymentIntent: "free_1730000000_abc" })
    .mockResolvedValueOnce({
      id: PAYMENT_ID,
      currency: "INR",
      paymentStatus: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
      ...CREDIT_FUNDED,
    });
  creditStillConsumed(tx.referralCreditUsage);
});

describe("reversal posting — the APPLIED amount, never the request", () => {
  it("caps the journal and the TDS filing at what the CAS actually applied", async () => {
    const rows = [partlyReversedEarning()];
    const delegate = earningsDelegate(rows);
    tx.expertEarnings.updateMany = delegate.updateMany;
    tx.expertEarnings.findUnique = delegate.findUnique;
    tx.payment.findUniqueOrThrow.mockResolvedValue(settlement(rows));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // The request is the whole ₹800 share, but only ₹500 was still reversible:
    // 30,000 already clawed back. The column advanced by the APPLIED figure...
    expect(delegate.updateMany).toHaveBeenCalledTimes(1);
    expect(rows[0].refundedSharePaise).toBe(80_000);
    expect(rows[0].status).toBe("REFUNDED");

    // ...and the TDS reversal is filed for that same APPLIED figure. 80,000 here
    // would net withholding back out for paise the earning never gave up.
    expect(mockRecordTdsReversal).toHaveBeenCalledTimes(1);
    expect(mockRecordTdsReversal).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        payoutId: "po-1",
        earning: { id: "ce-1", reversedSharePaise: 50_000 },
      }),
    );

    // The payable is debited by the applied figure too — this is the posting
    // reconcile-ledgers reads against ExpertEarnings.
    expect(postingFor("EXPERT_PAYABLE")).toMatchObject({
      direction: "DEBIT",
      amountPaise: 50_000,
    });
    // Still balanced: funding 118,000 − applied 50,000 − GST 18,000 leaves the
    // platform its fee slice, so no leg is lost and nothing is over-debited.
    expect(sum(lastPosting(), "DEBIT")).toBe(sum(lastPosting(), "CREDIT"));
    expect(postingFor("PLATFORM_FEE")).toMatchObject({ amountPaise: 50_000 });
    expectNoZeroAmountPosting();
  });

  it("posts nothing at all when the CAS is refused twice", async () => {
    const rows = [partlyReversedEarning()];
    // The row keeps showing room, but the conditional write never matches.
    const delegate = earningsDelegate(rows, true);
    tx.expertEarnings.updateMany = delegate.updateMany;
    tx.expertEarnings.findUnique = delegate.findUnique;
    tx.payment.findUniqueOrThrow.mockResolvedValue(settlement(rows));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // Both attempts ran, neither won — a reported no-op, never a claimed write.
    expect(delegate.updateMany).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("refused twice"));
    // Nothing was clawed back, so nothing may be claimed to have been: no TDS
    // netting and no payable debit (a pre-fix cascade filed both anyway).
    expect(mockRecordTdsReversal).not.toHaveBeenCalled();
    expect(postingFor("EXPERT_PAYABLE")).toBeUndefined();
    expect(rows[0].refundedSharePaise).toBe(30_000);
    expect(rows[0].status).toBe("READY");
    // The funding return is still journalled — the credits really came back —
    // so the txn balances with the whole amount as the fee residual.
    expect(sum(lastPosting(), "DEBIT")).toBe(sum(lastPosting(), "CREDIT"));
    expect(postingFor("PLATFORM_FEE")).toMatchObject({ amountPaise: 100_000 });
    expectNoZeroAmountPosting();
    warn.mockRestore();
  });

  it("posts nothing when the cap leaves zero paise — and never a 0-paise posting", async () => {
    const rows: Earn[] = [
      {
        ...partlyReversedEarning(),
        refundedSharePaise: 80_000,
        status: "REFUNDED",
      },
    ];
    const delegate = earningsDelegate(rows);
    tx.expertEarnings.updateMany = delegate.updateMany;
    tx.expertEarnings.findUnique = delegate.findUnique;
    tx.payment.findUniqueOrThrow.mockResolvedValue(settlement(rows));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // Already at its share: the helper short-circuits on the cap, so it never
    // issues the conditional write at all.
    expect(delegate.updateMany).not.toHaveBeenCalled();
    expect(mockRecordTdsReversal).not.toHaveBeenCalled();
    expect(postingFor("EXPERT_PAYABLE")).toBeUndefined();
    // A zero-amount `postLedgerTxn` would THROW ("each posting must be a
    // positive integer paise"), so "post nothing" has to mean an absent posting.
    expectNoZeroAmountPosting();
  });

  it("still posts the full request when nothing caps it — the normal path is unchanged", async () => {
    const rows: Earn[] = [
      { ...partlyReversedEarning(), refundedSharePaise: 0 },
    ];
    const delegate = earningsDelegate(rows);
    tx.expertEarnings.updateMany = delegate.updateMany;
    tx.expertEarnings.findUnique = delegate.findUnique;
    tx.payment.findUniqueOrThrow.mockResolvedValue(settlement(rows));

    await refundBookingPayment({
      paymentId: PAYMENT_ID,
      reason: "cancellation",
    });

    // Applied == request, so the figures the pre-fix code used were correct
    // here. This guards against the fix silently shrinking a normal reversal.
    expect(rows[0].refundedSharePaise).toBe(80_000);
    expect(postingFor("EXPERT_PAYABLE")).toMatchObject({
      amountPaise: 80_000,
    });
    expect(mockRecordTdsReversal).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        earning: expect.objectContaining({ reversedSharePaise: 80_000 }),
      }),
    );
    expect(sum(lastPosting(), "DEBIT")).toBe(sum(lastPosting(), "CREDIT"));
    expectNoZeroAmountPosting();
  });
});
