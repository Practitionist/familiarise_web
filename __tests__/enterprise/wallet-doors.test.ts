/**
 * @vitest-environment node
 */

/**
 * The org wallet doors: a drifted wallet is refused before any money moves,
 * an adjustment above ₹25,000 commits at once, a refund already at the
 * gateway under its dedupe key is booked rather than repeated, and an
 * adjustment's refusals answer 409.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin_1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../lib/backoffice/money-limit", () => ({
  assertMoneyOpsBudget: vi.fn(),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    billingAccount: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      updateMany: vi.fn(),
    },
    walletTopUp: {
      findMany: vi.fn(),
      // Nothing of the top-up went back before.
      findUniqueOrThrow: vi.fn(async () => ({ id: "t1", returnedPaise: 0 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    ledgerTransaction: { findFirst: vi.fn(async () => null) },
    // No open dispute holds anything in the wallet.
    dispute: { findMany: vi.fn(async () => []) },
    ledgerEntry: {
      findFirst: vi.fn(),
      findMany: vi.fn(async () => []),
      groupBy: vi.fn(async () => []),
    },
    user: { count: vi.fn() },
    opsActionLog: {
      create: vi.fn(async function () {
        return { id: "log" };
      }),
    },
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn((fn: (tx: unknown) => unknown): unknown => fn(db)),
  };
  return { __esModule: true, default: db };
});
vi.mock("../../lib/payments/wallet-freeze", () => ({
  isWalletFrozen: vi.fn(),
  freezeWalletSpend: vi.fn(),
  unfreezeWalletSpend: vi.fn(),
}));
vi.mock("../../scripts/reconcile/reconcile-ledgers", () => ({
  walletDriftFindings: vi.fn(),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  listRazorpayRefunds: vi.fn(),
  createRazorpayRefund: vi.fn(),
}));
vi.mock("../../lib/payments/ledger/post", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/ledger/post")>(
    "../../lib/payments/ledger/post",
  )),
  postLedgerTxn: vi.fn(),
}));

import { NextRequest } from "next/server";
import { POST as unfreeze } from "../../app/api/admin/billing-accounts/[billingAccountId]/unfreeze/route";
import { POST as refundRemaining } from "../../app/api/admin/billing-accounts/[billingAccountId]/refund-remaining/route";
import { POST as adjust } from "../../app/api/admin/billing-accounts/[billingAccountId]/wallet-adjustment/route";
import {
  freezeWalletSpend,
  isWalletFrozen,
  unfreezeWalletSpend,
} from "../../lib/payments/wallet-freeze";
import { walletDriftFindings } from "../../scripts/reconcile/reconcile-ledgers";
import { largeActionAmountPaise } from "../../lib/backoffice/large-action-digest";
import { RefundError } from "../../lib/payments/core/types";
import {
  createRazorpayRefund,
  listRazorpayRefunds,
} from "../../lib/payments/core/razorpay";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
} from "../../lib/payments/ledger/post";

type MockDb = {
  billingAccount: {
    findUnique: Mock;
    findUniqueOrThrow: Mock;
    updateMany: Mock;
  };
  walletTopUp: { findMany: Mock };
  ledgerEntry: { findFirst: Mock; groupBy: Mock };
  user: { count: Mock };
  opsActionLog: { create: Mock };
};
const db = await vi.hoisted(
  async () =>
    ((await import("../../lib/prisma")) as unknown as { default: MockDb })
      .default,
);

const call = async (door: typeof unfreeze, body: object = {}) => {
  const res = await door(
    new NextRequest("https://x.test/api", {
      method: "POST",
      body: JSON.stringify({ reason: "org offboarding", ...body }),
    }),
    { params: Promise.resolve({ billingAccountId: "ba_1" }) },
  );
  return { status: res.status, json: await res.json() };
};

const drift = {
  findings: [
    {
      kind: "WALLET_BALANCE_DRIFT" as const,
      billingAccountId: "ba_1",
      expectedPaise: 5_000,
      actualPaise: 4_000,
      deltaPaise: -1_000,
    },
  ],
  accountsChecked: 1,
  inSync: [],
};
const clean = {
  findings: [],
  accountsChecked: 1,
  inSync: [
    { billingAccountId: "ba_1", organizationId: "org_1", driftFreezeId: null },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  db.billingAccount.findUnique.mockResolvedValue({
    id: "ba_1",
    ownerOrgId: "org_1",
    walletBalancePaise: 4_000,
  });
  db.user.count.mockResolvedValue(2);
  vi.mocked(isWalletFrozen, { deep: true }).mockResolvedValue(false);
  vi.mocked(walletDriftFindings, { deep: true }).mockResolvedValue(clean);
});

describe("unfreeze", () => {
  it("keeps a still-drifted wallet frozen with 409 WALLET_STILL_DRIFTED", async () => {
    vi.mocked(isWalletFrozen, { deep: true }).mockResolvedValue(true);
    vi.mocked(walletDriftFindings, { deep: true }).mockResolvedValue(drift);

    const res = await call(unfreeze);

    expect(res).toMatchObject({
      status: 409,
      json: { code: "WALLET_STILL_DRIFTED" },
    });
    expect(unfreezeWalletSpend).not.toHaveBeenCalled();
  });
});

describe("refund-remaining", () => {
  it("refuses a refund without the typed REFUND before freezing or refunding: it can refund several top-ups", async () => {
    const res = await call(refundRemaining);

    expect(res.status).toBe(400);
    expect(freezeWalletSpend).not.toHaveBeenCalled();
    expect(listRazorpayRefunds).not.toHaveBeenCalled();
  });

  it("refuses a drifted wallet with 409 WALLET_DRIFTED before freezing or refunding", async () => {
    vi.mocked(walletDriftFindings, { deep: true }).mockResolvedValue(drift);

    const res = await call(refundRemaining, { confirm: "REFUND" });

    expect(res).toMatchObject({
      status: 409,
      json: { code: "WALLET_DRIFTED" },
    });
    expect(freezeWalletSpend).not.toHaveBeenCalled();
    expect(listRazorpayRefunds).not.toHaveBeenCalled();
  });

  it("books a refund found by its dedupe key instead of repeating it, the spent part as a receivable", async () => {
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
    vi.mocked(listRazorpayRefunds, { deep: true }).mockResolvedValue([
      {
        refundId: "rfnd_1",
        amount: 10_000,
        currency: "INR",
        status: "SUCCEEDED",
        metadata: { walletRefundKey: "wallet-refund:ba_1:t1" },
      },
    ]);
    db.billingAccount.findUniqueOrThrow
      .mockResolvedValueOnce({ walletBalancePaise: 4_000 })
      .mockResolvedValueOnce({ walletBalancePaise: 4_000, ownerOrgId: "org_1" })
      .mockResolvedValueOnce({ walletBalancePaise: 0 });
    db.billingAccount.updateMany.mockResolvedValue({ count: 1 });
    vi.mocked(postLedgerTxn, { deep: true }).mockResolvedValue({
      transactionId: "txn",
      created: true,
    });
    vi.mocked(unfreezeWalletSpend, { deep: true }).mockResolvedValue(true);

    const res = await call(refundRemaining, { confirm: "REFUND" });

    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      balanceAfterPaise: 0,
      frozen: false,
      refunds: [{ topUpId: "t1", refundId: "rfnd_1", reused: true }],
    });
    expect(createRazorpayRefund).not.toHaveBeenCalled();
    expect(db.billingAccount.updateMany.mock.calls[0][0].data).toEqual({
      walletBalancePaise: { decrement: 4_000 },
    });
    expect(
      vi.mocked(postLedgerTxn, { deep: true }).mock.calls[1][1],
    ).toMatchObject({
      idempotencyKey: "topup-refund-shortfall:rfnd_1",
      postings: [
        {
          account: { kind: "ORG_RECEIVABLE", organizationId: "org_1" },
          direction: "DEBIT",
          amountPaise: 6_000,
        },
        {
          account: { kind: "WALLET", organizationId: "org_1" },
          direction: "CREDIT",
          amountPaise: 6_000,
        },
      ],
    });
  });
});

describe("what refund-remaining records for the large-action digest", () => {
  /** What Razorpay holds, by payment id; a new refund joins it as the gateway answers it. */
  let gateway: Record<string, Awaited<ReturnType<typeof listRazorpayRefunds>>>;
  let balance: number;
  let answer: "PENDING" | "SUCCEEDED" | Error;

  beforeEach(() => {
    gateway = { pay_t1: [], pay_t2: [] };
    balance = 3_000_000;
    answer = "PENDING";
    db.walletTopUp.findMany.mockResolvedValue(
      ["t1", "t2"].map((id) => ({
        id,
        billingAccountId: "ba_1",
        amountPaise: 1_500_000,
        clientIdempotencyKey: `we_${id}`,
        disputes: [],
        gatewayPaymentId: `pay_${id}`,
      })),
    );
    vi.mocked(listRazorpayRefunds, { deep: true }).mockImplementation(
      async (id) => [...gateway[id]],
    );
    vi.mocked(createRazorpayRefund, { deep: true }).mockImplementation(
      async ({ paymentIntentId, amount, metadata }) => {
        if (answer instanceof Error) throw answer;
        const refund = {
          refundId: `rfnd_${paymentIntentId}`,
          amount: amount ?? 0,
          currency: "INR",
          status: answer,
          metadata,
        };
        gateway[paymentIntentId].push(refund);
        return refund;
      },
    );
    db.billingAccount.findUniqueOrThrow.mockImplementation(async function () {
      return {
        walletBalancePaise: balance,
        ownerOrgId: "org_1",
      };
    });
    db.billingAccount.updateMany.mockImplementation(async ({ data }) => {
      balance -= data.walletBalancePaise.decrement;
      return { count: 1 };
    });
    vi.mocked(postLedgerTxn, { deep: true }).mockResolvedValue({
      transactionId: "txn",
      created: true,
    });
  });
  afterEach(() => {
    db.billingAccount.findUniqueOrThrow.mockReset();
    db.billingAccount.updateMany.mockReset();
    vi.mocked(createRazorpayRefund, { deep: true }).mockReset();
    vi.mocked(listRazorpayRefunds, { deep: true }).mockReset();
  });

  /** One press of the door: the audit row it wrote and the amount the digest reads from it. */
  const press = async () => {
    await call(refundRemaining, { confirm: "REFUND" });
    const { data } = db.opsActionLog.create.mock.lastCall![0];
    return { after: data.after, listedPaise: largeActionAmountPaise(data) };
  };

  it("counts a refund Razorpay accepted as pending, and not again when the action is repeated", async () => {
    const first = await press();
    expect(first.after).toMatchObject({
      startingBalancePaise: 3_000_000,
      balanceAfterPaise: 3_000_000,
      committedPaise: 3_000_000,
      committedPendingPaise: 3_000_000,
    });
    expect(first.listedPaise).toBe(3_000_000);

    // Still in flight, then settled with the door booking it before the webhook does.
    expect((await press()).listedPaise).toBeNull();
    for (const refunds of Object.values(gateway))
      for (const refund of refunds) refund.status = "SUCCEEDED";
    const settled = await press();
    expect(settled.after).toMatchObject({
      balanceAfterPaise: 0,
      committedPaise: 0,
    });
    expect(settled.listedPaise).toBeNull();
  });

  it("counts only its own refund beside one already in flight", async () => {
    gateway.pay_t2.push({
      refundId: "rfnd_support",
      amount: 1_500_000,
      currency: "INR",
      status: "PENDING",
      metadata: {},
    });

    const { after, listedPaise } = await press();

    expect(after).toMatchObject({
      pendingPaise: 3_000_000,
      committedPaise: 1_500_000,
    });
    expect(listedPaise).toBe(1_500_000);
  });

  it("counts a settled refund once, with nothing pending", async () => {
    answer = "SUCCEEDED";
    const { after, listedPaise } = await press();
    expect(after).toMatchObject({
      balanceAfterPaise: 0,
      committedPaise: 3_000_000,
      committedPendingPaise: 0,
    });
    expect(listedPaise).toBe(3_000_000);
  });

  it.each(["REFUND_IN_FLIGHT", "REFUND_IDEMPOTENCY_KEY_REUSED"])(
    "counts nothing when Razorpay answers %s: another request sent the refund",
    async (code) => {
      answer = new RefundError("conflict", code, "RAZORPAY");
      const { after, listedPaise } = await press();
      expect(after).toMatchObject({
        stoppedOn: { topUpId: "t1", code },
        committedPaise: 0,
      });
      expect(listedPaise).toBeNull();
    },
  );

  it("counts a refund whose answer was lost as pending, and one Razorpay refused not at all", async () => {
    answer = new RefundError("timed out", "UNKNOWN_ERROR", "RAZORPAY");
    expect((await press()).after).toMatchObject({
      stoppedOn: { topUpId: "t1", code: "UNKNOWN_ERROR" },
      committedPaise: 1_500_000,
      committedPendingPaise: 1_500_000,
    });

    answer = new RefundError("refused", "BAD_REQUEST_ERROR", "RAZORPAY");
    expect((await press()).after).toMatchObject({
      stoppedOn: { topUpId: "t1", code: "BAD_REQUEST_ERROR" },
      committedPaise: 0,
    });
  });
});

describe("wallet-adjustment", () => {
  const body = (amountPaise: number) => ({
    amountPaise,
    idempotencyKey: "11111111-2222-4333-8444-555555555555",
  });

  beforeEach(() => {
    db.billingAccount.findUniqueOrThrow.mockResolvedValue({
      ownerOrgId: "org_1",
      walletBalancePaise: 100,
    });
  });

  it("answers 409 IDEMPOTENCY_KEY_REUSED for a key already used for another amount", async () => {
    const content = {
      kind: "WALLET_ADJUSTMENT" as const,
      paymentId: null,
      invoiceId: null,
      payoutId: null,
      lines: [],
    };
    vi.mocked(postLedgerTxn, { deep: true }).mockRejectedValue(
      new LedgerReplayConflictError("walletadj:ba_1:k", content, content),
    );

    const res = await call(adjust, body(-500));

    expect(res).toMatchObject({
      status: 409,
      json: { code: "IDEMPOTENCY_KEY_REUSED" },
    });
  });

  it("commits a ₹30,000 adjustment at once with two ADMIN rows", async () => {
    vi.mocked(postLedgerTxn, { deep: true }).mockResolvedValue({
      transactionId: "txn",
      created: true,
    });
    db.billingAccount.updateMany.mockResolvedValue({ count: 1 });

    const res = await call(adjust, body(3_000_000));

    expect(db.user.count).not.toHaveBeenCalled();
    expect(res).toMatchObject({ status: 200, json: { status: "adjusted" } });
  });

  it("answers 409 WALLET_INSUFFICIENT_FUNDS for a debit the wallet cannot cover", async () => {
    vi.mocked(postLedgerTxn, { deep: true }).mockResolvedValue({
      transactionId: "txn",
      created: true,
    });
    db.billingAccount.updateMany.mockResolvedValue({ count: 0 });

    const res = await call(adjust, body(-500));

    expect(res).toMatchObject({
      status: 409,
      json: { code: "WALLET_INSUFFICIENT_FUNDS" },
    });
  });
});
