/**
 * @vitest-environment node
 */

/**
 * #677 — a lost chargeback on a B2C (non-org) booking must post the REFUND
 * ledger leg, exactly as the org path does via applyOrgChargeback. Before this
 * fix the B2C path flipped earnings to REFUNDED but posted nothing, so the
 * booking journal kept its CASH-in + payable and the reconcile cron flagged
 * REVERSED_EARNING_WITHOUT_REFUND_TXN ("the cash left but the payable was never
 * cleared in the journal").
 *
 * Unit-tests applyB2cChargebackReversal directly: we seed the original
 * `booking:<paymentId>` journal in an in-memory tx stub, mock postLedgerTxn, and
 * assert the reversal it builds is the (proportional) inverse and always balances.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const postLedgerTxn = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    transactionId: "t1",
    created: true,
  }),
);
const recordSystemError = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);

vi.mock("../../lib/payments/ledger/post", () => ({
  __esModule: true,
  postLedgerTxn: (...a: unknown[]) => postLedgerTxn(...a),
  ledgerBalancePaise: vi.fn(),
  ledgerBalanceFromJournalPaise: vi.fn(),
  ledgerAccountId: vi.fn(),
  LedgerImbalanceError: class extends Error {},
}));
vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemEvent = vi.fn().mockResolvedValue(undefined);
  return {
    __esModule: true,
    recordSystemError: (...a: unknown[]) => recordSystemError(...a),
    recordSystemEvent,
    recordSystemErrorSafe: (...a: unknown[]) => recordSystemError(...a),
    recordSystemEventSafe: recordSystemEvent,
  };
});

// Stubs for the rest of utils.ts's import graph so the module loads (mirrors
// dispute-refund-correctness.test.ts — these paths have side-effectful graphs).
vi.mock("../../lib/payments/core/razorpay", () => ({ razorpayClient: {} }));
vi.mock("../../lib/novu", () => ({
  notifyRefundProcessed: vi.fn(),
  notifyDisputeCreated: vi.fn(),
  notifyDisputeResolved: vi.fn(),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoicePaid: vi.fn(),
  notifyOrgWalletTopupConfirmed: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn(),
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: vi.fn(),
  walletCredit: vi.fn(),
  walletDebit: vi.fn(),
  WalletInsufficientFundsError: class extends Error {},
}));
vi.mock("../../lib/payments/payouts", () => ({
  handlePayoutWebhook: vi.fn(),
  markOrgPayoutCompleted: vi.fn(),
  markOrgPayoutFailed: vi.fn(),
  markOrgPayoutReversed: vi.fn(),
  markConsultantPayoutReversed: vi.fn(),
}));
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: vi.fn(),
  handlePaymentFailure: vi.fn(),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  applyRefundCascade: vi.fn(),
  mintInvoiceRefundCreditNote: vi.fn(),
  mintRefundCreditNote: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { applyB2cChargebackReversal } from "../../app/api/webhooks/utils";

type Entry = {
  direction: "DEBIT" | "CREDIT";
  amountPaise: bigint;
  account: {
    kind: string;
    organizationId: string | null;
    expertProfileId: string | null;
  };
};

function dr(
  kind: string,
  amt: number,
  scope: Record<string, string> = {},
): Entry {
  return {
    direction: "DEBIT",
    amountPaise: BigInt(amt),
    account: {
      kind,
      organizationId: scope.organizationId ?? null,
      expertProfileId: scope.expertProfileId ?? null,
    },
  };
}
function cr(
  kind: string,
  amt: number,
  scope: Record<string, string> = {},
): Entry {
  return { ...dr(kind, amt, scope), direction: "CREDIT" };
}

function makeTx(opts: {
  bookingEntries: Entry[] | null;
  priorRefundSum?: bigint | null;
  chargebackExists?: boolean;
  supplyDate?: Date;
}) {
  return {
    payment: {
      findUnique: vi.fn(async function () {
        return {
          createdAt: opts.supplyDate ?? new Date(),
        };
      }),
    },
    ledgerTransaction: {
      findUnique: vi.fn(
        async ({ where }: { where: { idempotencyKey: string } }) => {
          if (where.idempotencyKey.startsWith("chargeback:")) {
            return opts.chargebackExists ? { id: "cb_existing" } : null;
          }
          if (where.idempotencyKey.startsWith("booking:")) {
            return opts.bookingEntries
              ? { id: "booking_txn", entries: opts.bookingEntries }
              : null;
          }
          return null;
        },
      ),
    },
    refund: {
      aggregate: vi.fn(async function () {
        return {
          _sum: { amountPaise: opts.priorRefundSum ?? null },
        };
      }),
    },
  };
}

type PostArg = {
  idempotencyKey: string;
  kind: string;
  paymentId: string;
  postings: Array<{
    account: { kind: string; expertProfileId?: string | null };
    direction: "DEBIT" | "CREDIT";
    amountPaise: number;
  }>;
};

const sumBy = (arg: PostArg, kind: string, dir: "DEBIT" | "CREDIT") =>
  arg.postings
    .filter((p) => p.account.kind === kind && p.direction === dir)
    .reduce((s, p) => s + p.amountPaise, 0);
const balanced = (arg: PostArg) => {
  const d = arg.postings
    .filter((p) => p.direction === "DEBIT")
    .reduce((s, p) => s + p.amountPaise, 0);
  const c = arg.postings
    .filter((p) => p.direction === "CREDIT")
    .reduce((s, p) => s + p.amountPaise, 0);
  return { d, c };
};

describe("#677 — applyB2cChargebackReversal (B2C lost-chargeback ledger leg)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("posts the exact inverse of the booking journal for a full chargeback", async () => {
    const tx = makeTx({
      bookingEntries: [
        dr("GATEWAY_CLEARING", 12000),
        cr("EXPERT_PAYABLE", 9000, { expertProfileId: "c1" }),
        cr("PLATFORM_FEE", 1800),
        cr("GST_PAYABLE", 1200),
      ],
    });

    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay1",
      disputeId: "disp1",
      amountPaise: 12000,
      reversedBeforePaise: 0,
      sharesBeforePaise: 0,
      sharesAfterPaise: 12000,
      paymentAmountPaise: 12000,
    });

    expect(postLedgerTxn).toHaveBeenCalledTimes(1);
    const arg = postLedgerTxn.mock.calls[0][1] as PostArg;
    expect(arg.idempotencyKey).toBe("chargeback:disp1");
    expect(arg.kind).toBe("REFUND");
    expect(arg.paymentId).toBe("pay1");

    // Exact negation of the booking: Cr GATEWAY_CLEARING; Dr each value leg.
    expect(sumBy(arg, "GATEWAY_CLEARING", "CREDIT")).toBe(12000);
    expect(sumBy(arg, "EXPERT_PAYABLE", "DEBIT")).toBe(9000);
    expect(sumBy(arg, "PLATFORM_FEE", "DEBIT")).toBe(1800);
    expect(sumBy(arg, "GST_PAYABLE", "DEBIT")).toBe(1200);
    // Consultant scope preserved.
    expect(
      arg.postings.find((p) => p.account.kind === "EXPERT_PAYABLE")?.account
        .expertProfileId,
    ).toBe("c1");

    const { d, c } = balanced(arg);
    expect(d).toBe(c);
    expect(c).toBe(12000);
  });

  it("preserves multi-funding legs (referral credit) on a full chargeback", async () => {
    // Booking funded by card (GATEWAY_CLEARING) + referral credit (PLATFORM_PROMO contra-debit).
    const tx = makeTx({
      bookingEntries: [
        dr("GATEWAY_CLEARING", 8000),
        dr("PLATFORM_PROMO", 2000),
        cr("EXPERT_PAYABLE", 8000, { expertProfileId: "c1" }),
        cr("PLATFORM_FEE", 1000),
        cr("GST_PAYABLE", 1000),
      ],
    });

    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay_mix",
      disputeId: "disp_mix",
      amountPaise: 10000,
      reversedBeforePaise: 0,
      sharesBeforePaise: 0,
      sharesAfterPaise: 10000,
      paymentAmountPaise: 10000,
    });

    const arg = postLedgerTxn.mock.calls[0][1] as PostArg;
    // Only the card portion returns to GATEWAY_CLEARING; the promo portion reverses to PROMO.
    expect(sumBy(arg, "GATEWAY_CLEARING", "CREDIT")).toBe(8000);
    expect(sumBy(arg, "PLATFORM_PROMO", "CREDIT")).toBe(2000);
    const { d, c } = balanced(arg);
    expect(d).toBe(c);
  });

  it("scales proportionally and stays balanced for a partial chargeback", async () => {
    const tx = makeTx({
      bookingEntries: [
        dr("GATEWAY_CLEARING", 10000),
        cr("EXPERT_PAYABLE", 7500, { expertProfileId: "c1" }),
        cr("PLATFORM_FEE", 1500),
        cr("GST_PAYABLE", 1000),
      ],
    });

    // 3333 / 10000 — deliberately produces flooring residual.
    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay2",
      disputeId: "disp2",
      amountPaise: 3333,
      reversedBeforePaise: 0,
      sharesBeforePaise: 0,
      sharesAfterPaise: 3333,
      paymentAmountPaise: 10000,
    });

    const arg = postLedgerTxn.mock.calls[0][1] as PostArg;
    const { d, c } = balanced(arg);
    expect(d).toBe(c); // PLATFORM_FEE residual keeps it balanced despite floors
    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThanOrEqual(3333);
  });

  it("reverses the amount its caller sized, whatever was refunded before", async () => {
    const tx = makeTx({
      bookingEntries: [
        dr("GATEWAY_CLEARING", 5000),
        cr("EXPERT_PAYABLE", 4000, { expertProfileId: "c1" }),
        cr("PLATFORM_FEE", 1000),
      ],
      priorRefundSum: BigInt(4000),
    });

    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay3",
      disputeId: "disp3",
      amountPaise: 1000,
      reversedBeforePaise: 4000,
      sharesBeforePaise: 4000,
      sharesAfterPaise: 5000,
      paymentAmountPaise: 5000,
    });

    const arg = postLedgerTxn.mock.calls[0][1] as PostArg;
    expect(sumBy(arg, "GATEWAY_CLEARING", "CREDIT")).toBe(1000);
    expect(sumBy(arg, "EXPERT_PAYABLE", "DEBIT")).toBe(800);
  });

  it("leaves GST_PAYABLE alone past the s.34(2) cutoff; PLATFORM_FEE absorbs it", async () => {
    const tx = makeTx({
      bookingEntries: [
        dr("GATEWAY_CLEARING", 11800),
        cr("EXPERT_PAYABLE", 9000, { expertProfileId: "c1" }),
        cr("PLATFORM_FEE", 1000),
        cr("GST_PAYABLE", 1800),
      ],
      supplyDate: new Date("2024-05-01T00:00:00Z"),
    });

    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay_old",
      disputeId: "disp_old",
      amountPaise: 11800,
      reversedBeforePaise: 0,
      sharesBeforePaise: 0,
      sharesAfterPaise: 11800,
      paymentAmountPaise: 11800,
    });

    const arg = postLedgerTxn.mock.calls[0][1] as PostArg;
    expect(sumBy(arg, "GST_PAYABLE", "DEBIT")).toBe(0);
    expect(sumBy(arg, "PLATFORM_FEE", "DEBIT")).toBe(2800);
    const { d, c } = balanced(arg);
    expect(d).toBe(c);
  });

  it("is idempotent when the chargeback txn already exists", async () => {
    const tx = makeTx({
      bookingEntries: [dr("GATEWAY_CLEARING", 1000), cr("PLATFORM_FEE", 1000)],
      chargebackExists: true,
    });

    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay4",
      disputeId: "disp4",
      amountPaise: 1000,
      reversedBeforePaise: 0,
      sharesBeforePaise: 0,
      sharesAfterPaise: 1000,
      paymentAmountPaise: 1000,
    });

    expect(postLedgerTxn).not.toHaveBeenCalled();
  });

  it("pages and skips when there is no booking journal to mirror", async () => {
    const tx = makeTx({ bookingEntries: null });

    await applyB2cChargebackReversal(tx as never, {
      paymentId: "pay5",
      disputeId: "disp5",
      amountPaise: 1000,
      reversedBeforePaise: 0,
      sharesBeforePaise: 0,
      sharesAfterPaise: 1000,
      paymentAmountPaise: 1000,
    });

    expect(postLedgerTxn).not.toHaveBeenCalled();
    expect(recordSystemError).toHaveBeenCalledTimes(1);
  });
});
