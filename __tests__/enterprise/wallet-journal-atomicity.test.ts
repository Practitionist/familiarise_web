/**
 * @vitest-environment node
 */

/**
 * The org wallet never moves without its journal: a stale top-up is settled
 * against the gateway before it is marked abandoned, a checkout wallet debit commits
 * only with its Dr WALLET line, an ops adjustment posts its balanced pair, and
 * refund-remaining never sends more than the balance left after in-flight refunds.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => {
  const client = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    walletTopUp: { findMany: vi.fn(), updateMany: vi.fn() },
    billingAccount: { findUniqueOrThrow: vi.fn() },
    ledgerEntry: { groupBy: vi.fn(async () => []) },
    // No open dispute holds anything in the wallet.
    dispute: { findMany: vi.fn(async () => []) },
  };
  return {
    __esModule: true,
    default: {
      ...client,
      $transaction: (fn: (tx: typeof client) => unknown) => fn(client),
    },
  };
});
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: vi.fn(
    (
      await vi.importActual<typeof import("../fixtures/lock-mocks")>(
        "../fixtures/lock-mocks",
      )
    ).runWithLease,
  ),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: vi.fn(),
  listRazorpayRefunds: vi.fn(),
  createRazorpayRefund: vi.fn(),
}));
vi.mock("../../lib/payments/ledger/post", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/ledger/post")>(
    "../../lib/payments/ledger/post",
  )),
  postLedgerTxn: vi.fn(),
}));
vi.mock("../../lib/payments/payouts", () => ({
  resolvePaymentForEarnings: vi.fn(),
  createEarningsFromPayment: vi.fn(),
}));
vi.mock("../../lib/referrals/capture", () => ({
  recordReferralCaptureInSavepoint: vi.fn(),
}));
vi.mock("../../lib/api/organizations/wallet", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/api/organizations/wallet")
  >("../../lib/api/organizations/wallet")),
  confirmTopUp: vi.fn(),
}));

import prisma, { type Tx } from "../../lib/prisma";
import {
  createRazorpayRefund,
  listRazorpayRefunds,
  readRazorpayOrderHolding,
} from "../../lib/payments/core/razorpay";
import { refundRemainingWalletBalance } from "../../lib/payments/operations/wallet-refund";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
} from "../../lib/payments/ledger/post";
import { resolvePaymentForEarnings } from "../../lib/payments/payouts";
import {
  adjustWallet,
  confirmTopUp,
  WalletAdjustmentKeyReusedError,
  WalletDebitUnjournaledError,
  WalletInsufficientFundsError,
} from "../../lib/api/organizations/wallet";
import { recordSynchronousEarnings } from "../../lib/payments/checkout/commit/ledger";
import { cleanupAbandonedOrgTopUps } from "../../scripts/cleanup/cleanup-abandoned-org-top-ups";
import type { CheckoutCommitInput } from "../../lib/payments/checkout/commit/types";

const db = prisma as unknown as {
  walletTopUp: { findMany: Mock; updateMany: Mock };
  billingAccount: { findUniqueOrThrow: Mock };
  ledgerEntry: { groupBy: Mock };
};
const holding = readRazorpayOrderHolding as Mock;

beforeEach(() => vi.clearAllMocks());

describe("org wallet journal atomicity", () => {
  it("confirms a captured stale top-up, marks an empty one FAILED, and skips one the gateway cannot answer", async () => {
    const row = (id: string) => ({
      id,
      billingAccountId: "ba_1",
      clientIdempotencyKey: `we_${id}`,
      amountPaise: 50_000,
      gatewayOrderId: `order_${id}`,
    });
    db.walletTopUp.findMany.mockResolvedValue([row("a"), row("b"), row("c")]);
    holding
      .mockResolvedValueOnce({
        kind: "captured",
        paymentId: "pay_a",
        amountPaise: 50_000,
      })
      .mockResolvedValueOnce({ kind: "empty" })
      .mockRejectedValueOnce(new Error("gateway down"));
    (confirmTopUp as Mock).mockResolvedValue({ confirmed: true });
    db.walletTopUp.updateMany.mockResolvedValue({ count: 1 });

    const r = await cleanupAbandonedOrgTopUps();

    expect(
      db.walletTopUp.findMany.mock.calls[0][0].where.gatewayOrderId,
    ).toEqual({ not: null });
    expect(confirmTopUp).toHaveBeenCalledWith(expect.anything(), {
      clientIdempotencyKey: "we_a",
      gatewayPaymentId: "pay_a",
      amountPaise: 50_000,
    });
    expect(db.walletTopUp.updateMany).toHaveBeenCalledTimes(1);
    expect(db.walletTopUp.updateMany.mock.calls[0][0]).toEqual({
      where: {
        id: "b",
        status: "PENDING",
        gatewayPaymentId: null,
        capturedAt: null,
      },
      data: { status: "FAILED" },
    });
    expect(r).toMatchObject({ confirmed: 1, reaped: 1, success: false });
  });

  it("refuses a wallet checkout whose earnings early-returned without the Dr WALLET line", async () => {
    (resolvePaymentForEarnings as Mock).mockResolvedValue(null);
    const tx = {
      paymentLeg: {
        findUnique: vi.fn().mockResolvedValue({ amountPaise: 1000 }),
      },
      ledgerEntry: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as Tx;
    const input = {
      validatedData: { appointmentType: "CONSULTATION" },
      isOrgWalletPayment: true,
    } as unknown as CheckoutCommitInput;

    await expect(
      recordSynchronousEarnings(tx, input, {
        payment: { id: "pmt_1", amountPaise: 1000, expiresAt: null },
        skipPayment: true,
      }),
    ).rejects.toBeInstanceOf(WalletDebitUnjournaledError);
  });

  it("posts an adjustment as one balanced pair and never overdraws on a debit", async () => {
    (postLedgerTxn as Mock).mockResolvedValue({
      transactionId: "t1",
      created: true,
    });
    const tx = {
      billingAccount: {
        findUniqueOrThrow: vi
          .fn()
          .mockResolvedValue({ ownerOrgId: "org_1", walletBalancePaise: 0 }),
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 0 }),
      },
    } as unknown as Tx;

    await expect(
      adjustWallet(tx, {
        billingAccountId: "ba_1",
        amountPaise: -500,
        idempotencyKey: "k1",
        description: "fix",
      }),
    ).rejects.toBeInstanceOf(WalletInsufficientFundsError);
    expect((postLedgerTxn as Mock).mock.calls[0][1]).toMatchObject({
      idempotencyKey: "walletadj:ba_1:k1",
      kind: "WALLET_ADJUSTMENT",
      postings: [
        {
          account: { kind: "WALLET", organizationId: "org_1" },
          direction: "DEBIT",
          amountPaise: 500,
        },
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: 500,
        },
      ],
    });
  });

  it("credits against PLATFORM_PROMO, replays a matching key, refuses a reused one and a zero", async () => {
    const adjust = (tx: unknown, amountPaise: number) =>
      adjustWallet(tx as Tx, {
        billingAccountId: "ba_1",
        amountPaise,
        idempotencyKey: "k2",
        description: "fix",
      });
    const tx = {
      billingAccount: {
        findUniqueOrThrow: vi
          .fn()
          .mockResolvedValue({ ownerOrgId: "org_1", walletBalancePaise: 700 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      ledgerEntry: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ direction: "CREDIT", amountPaise: 700 }),
      },
    };
    const post = postLedgerTxn as Mock;
    post.mockResolvedValueOnce({ transactionId: "t2", created: true });
    await expect(adjust(tx, 700)).resolves.toMatchObject({ replayed: false });
    expect(post.mock.calls[0][1].postings[0]).toEqual({
      account: { kind: "PLATFORM_PROMO" },
      direction: "DEBIT",
      amountPaise: 700,
    });
    expect(tx.billingAccount.updateMany.mock.calls[1][0].data).toEqual({
      walletBalancePaise: { increment: 700 },
    });

    tx.billingAccount.updateMany.mockClear();
    post.mockResolvedValue({ transactionId: "t2", created: false });
    await expect(adjust(tx, 700)).resolves.toMatchObject({ replayed: true });
    expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
    post.mockRejectedValueOnce(
      new LedgerReplayConflictError(
        "walletadj:ba_1:k2",
        {
          kind: "WALLET_ADJUSTMENT",
          paymentId: null,
          invoiceId: null,
          payoutId: null,
          lines: [],
        },
        {
          kind: "WALLET_ADJUSTMENT",
          paymentId: null,
          invoiceId: null,
          payoutId: null,
          lines: [],
        },
      ),
    );
    await expect(adjust(tx, -700)).rejects.toBeInstanceOf(
      WalletAdjustmentKeyReusedError,
    );

    post.mockClear();
    await expect(adjust(tx, 0)).rejects.toThrow(/non-zero/);
    expect(post).not.toHaveBeenCalled();
  });

  it("reserves a refund in flight on an older top-up before refunding a newer one", async () => {
    db.billingAccount.findUniqueOrThrow.mockResolvedValue({
      walletBalancePaise: 10_000,
    });
    const topUp = (id: string) => ({
      id,
      billingAccountId: "ba_1",
      amountPaise: 10_000,
      clientIdempotencyKey: `we_${id}`,
      disputes: [],
      gatewayPaymentId: `pay_${id}`,
    });
    db.walletTopUp.findMany.mockResolvedValue([topUp("new"), topUp("old")]);
    (listRazorpayRefunds as Mock).mockImplementation(async (id: string) =>
      id === "pay_old"
        ? [{ refundId: "rfnd_dash", amount: 10_000, status: "PENDING" }]
        : [],
    );

    const r = await refundRemainingWalletBalance({
      billingAccountId: "ba_1",
      reason: "offboarding",
    });

    expect(createRazorpayRefund).not.toHaveBeenCalled();
    expect(r).toMatchObject({ pendingPaise: 10_000, stoppedOn: null });

    (listRazorpayRefunds as Mock).mockRejectedValueOnce(new Error("down"));
    const stopped = await refundRemainingWalletBalance({
      billingAccountId: "ba_1",
      reason: "offboarding",
    });
    expect(stopped.stoppedOn).toMatchObject({ topUpId: "new" });
    expect(createRazorpayRefund).not.toHaveBeenCalled();
  });

  it("returns only top-up money and leaves operator-granted credit in the wallet", async () => {
    db.billingAccount.findUniqueOrThrow.mockResolvedValue({
      walletBalancePaise: 10_000,
      ownerOrgId: "org_1",
    });
    const granted = [
      { direction: "CREDIT", _sum: { amountPaise: BigInt(6_000) } },
    ];
    db.ledgerEntry.groupBy
      .mockResolvedValueOnce(granted)
      .mockResolvedValueOnce(granted);
    db.walletTopUp.findMany.mockResolvedValue([
      {
        id: "t1",
        billingAccountId: "ba_1",
        amountPaise: 10_000,
        clientIdempotencyKey: "we_t1",
        disputes: [],
        gatewayPaymentId: "pay_t1",
      },
    ]);
    (listRazorpayRefunds as Mock).mockResolvedValue([]);
    (createRazorpayRefund as Mock).mockResolvedValue({
      refundId: "rfnd_1",
      amount: 4_000,
      currency: "INR",
      status: "PENDING",
    });

    const r = await refundRemainingWalletBalance({
      billingAccountId: "ba_1",
      reason: "offboarding",
    });

    expect(createRazorpayRefund).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 4_000 }),
    );
    expect(r).toMatchObject({ grantedCreditPaise: 6_000, pendingPaise: 4_000 });

    // A grant committing after the first read raises balance and grant together: none of it leaves.
    (createRazorpayRefund as Mock).mockClear();
    db.billingAccount.findUniqueOrThrow
      .mockResolvedValueOnce({
        walletBalancePaise: 10_000,
        ownerOrgId: "org_1",
      })
      .mockResolvedValueOnce({
        walletBalancePaise: 16_000,
        ownerOrgId: "org_1",
      });
    db.ledgerEntry.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(granted);
    db.walletTopUp.findMany.mockResolvedValue([
      {
        id: "t2",
        billingAccountId: "ba_1",
        amountPaise: 20_000,
        clientIdempotencyKey: "we_t2",
        disputes: [],
        gatewayPaymentId: "pay_t2",
      },
    ]);
    await refundRemainingWalletBalance({
      billingAccountId: "ba_1",
      reason: "offboarding",
    });
    expect(createRazorpayRefund).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 10_000 }),
    );
  });
});

describe("bounded top-up recovery polling", () => {
  it("rotates live provider orders instead of revisiting the first batch forever", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: `topup_${String(i).padStart(2, "0")}`,
      billingAccountId: "ba_1",
      clientIdempotencyKey: `we_${i}`,
      amountPaise: 1000,
      gatewayOrderId: `order_${i}`,
      lastReconciledAt: null as Date | null,
    }));
    db.walletTopUp.findMany.mockImplementation(async (q: { take: number }) =>
      [...rows]
        .sort(
          (a, b) =>
            (a.lastReconciledAt?.getTime() ?? 0) -
              (b.lastReconciledAt?.getTime() ?? 0) || (a.id < b.id ? -1 : 1),
        )
        .slice(0, q.take),
    );
    const stamp = prisma.$executeRaw as Mock;
    stamp.mockImplementation(async (_sql: TemplateStringsArray, id: string) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.lastReconciledAt = new Date();
      return 1;
    });
    holding.mockReset().mockResolvedValue({ kind: "live" });
    for (let i = 0; i < 3; i++) await cleanupAbandonedOrgTopUps({ limit: 10 });
    expect(new Set(holding.mock.calls.map(([id]) => id)).size).toBe(25);
    expect(db.walletTopUp.updateMany).not.toHaveBeenCalled();
    stamp.mockResolvedValue(1);
  });
});
