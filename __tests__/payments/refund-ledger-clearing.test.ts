/**
 * @vitest-environment node
 */

// A refund of a parked capture returns only the cash from UNAPPLIED_RECEIPTS;
// a booked payment keeps the full fee/GST/earnings reversal, and a parked
// capture never accrues earnings.

import { beforeEach, expect, it, vi } from "vitest";
const mockPostLedgerTxn = vi.hoisted(() => vi.fn());

vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));
vi.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: vi.fn(),
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: vi.fn(),
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  walletCredit: vi.fn(),
}));
vi.mock("../../lib/payments/billing/overage-transitions", () => ({
  transitionOverage: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEventSafe: vi.fn(),
  recordSystemErrorSafe: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import type { Posting } from "../../lib/payments/ledger/post";
import { applyRefundCascade } from "../../lib/payments/operations/refund";
import {
  createEarningsFromPayment,
  ParkedCaptureEarningsError,
  type CreateEarningsParams,
} from "../../lib/payments/payouts/earnings-service";
import { releaseUnappliedReceipt } from "../../lib/payments/ledger/unapplied-receipts";

const AMOUNT = 118_000;
const TAX = 18_000;

function txStub(payment: Record<string, unknown>, parked: boolean) {
  return {
    refund: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    payment: {
      findUniqueOrThrow: vi.fn().mockResolvedValue(payment),
      findUnique: vi.fn().mockResolvedValue(payment),
    },
    expertEarnings: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    expertEarningsReversal: {
      create: vi.fn(async function () {
        return {};
      }),
    },
    organizationInvoice: { findUnique: vi.fn().mockResolvedValue(null) },
    creditNote: { findUnique: vi.fn().mockResolvedValue(null) },
    consumerCreditNote: { findUnique: vi.fn().mockResolvedValue(null) },
    consumerInvoice: { findUnique: vi.fn().mockResolvedValue(null) },
    overageEvent: { findMany: vi.fn().mockResolvedValue([]) },
    ledgerTransaction: {
      findUnique: vi.fn(async (args: { where: { idempotencyKey: string } }) =>
        parked && args.where.idempotencyKey === "unapplied:pay-1"
          ? { id: "txn-u" }
          : null,
      ),
    },
    ledgerEntry: { findMany: vi.fn().mockResolvedValue([]) },
  };
}

type TxStub = ReturnType<typeof txStub>;

/** A hand-rolled stub cannot satisfy the full `Tx` type; cast once at the boundary. */
const asTx = (tx: TxStub) =>
  tx as unknown as Parameters<typeof applyRefundCascade>[0];

function cardPayment(earnings: unknown[]) {
  return {
    id: "pay-1",
    appointmentId: "appt-1",
    amountPaise: AMOUNT,
    originalAmountPaise: AMOUNT - TAX,
    taxAmountPaise: TAX,
    createdAt: new Date(),
    organizationId: null,
    billingAccountId: null,
    billableToOrgInvoiceId: null,
    parentPaymentId: null,
    legs: [{ id: "leg-1", source: "CARD", amountPaise: AMOUNT }],
    earnings,
    organizationEarnings: [],
    bookingUtilization: null,
    refunds: [],
    disputes: [],
  };
}

const postings = (): Posting[] => mockPostLedgerTxn.mock.calls[0][1].postings;

beforeEach(() => {
  vi.clearAllMocks();
  mockPostLedgerTxn.mockResolvedValue({ transactionId: "t", created: true });
});

it("a partial refund of a parked capture debits UNAPPLIED_RECEIPTS and credits GATEWAY_CLEARING only", async () => {
  const tx = txStub(cardPayment([]), true);
  await applyRefundCascade(asTx(tx), {
    paymentId: "pay-1",
    refundId: "ref-1",
    amountPaise: 50_000,
    reason: "auto-refund",
  });

  expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
  expect(mockPostLedgerTxn.mock.calls[0][1]).toMatchObject({
    idempotencyKey: "refund:ref-1",
    kind: "REFUND",
  });
  expect(postings()).toEqual([
    {
      account: { kind: "UNAPPLIED_RECEIPTS" },
      direction: "DEBIT",
      amountPaise: 50_000,
    },
    {
      account: { kind: "GATEWAY_CLEARING" },
      direction: "CREDIT",
      amountPaise: 50_000,
    },
  ]);
  expect(tx.consumerInvoice.findUnique).not.toHaveBeenCalled();
});

it("a booked payment keeps the fee, GST and payable reversal and never reads the clearing key", async () => {
  const tx = txStub(
    cardPayment([
      {
        id: "earn-1",
        expertProfileId: "cp-1",
        expertSharePaise: 80_000,
        refundedSharePaise: 0,
        status: "PENDING",
        payoutId: null,
      },
    ]),
    false,
  );
  await applyRefundCascade(asTx(tx), {
    paymentId: "pay-1",
    refundId: "ref-2",
    amountPaise: AMOUNT,
    reason: "cancellation",
  });

  const kinds = postings().map((p) => `${p.direction}:${p.account.kind}`);
  expect(kinds).toEqual(
    expect.arrayContaining([
      "CREDIT:GATEWAY_CLEARING",
      "DEBIT:GST_PAYABLE",
      "DEBIT:EXPERT_PAYABLE",
      "DEBIT:PLATFORM_FEE",
    ]),
  );
  expect(kinds.some((k) => k.endsWith("UNAPPLIED_RECEIPTS"))).toBe(false);
  expect(tx.ledgerTransaction.findUnique).not.toHaveBeenCalled();
});

it("createEarningsFromPayment refuses a parked capture before writing anything", async () => {
  const tx = txStub(cardPayment([]), true);
  const payment = {
    ...cardPayment([]),
    appointmentId: null,
    userId: "user-1",
    createdAt: new Date(),
    appointment: { expertProfile: { id: "cp-1" } },
  } as unknown as CreateEarningsParams["payment"];

  await expect(
    createEarningsFromPayment({
      payment,
      appointmentType: "CONSULTATION",
      teamAt: new Date("2026-10-09T10:00:00Z"),
      tx: asTx(tx),
    }),
  ).rejects.toBeInstanceOf(ParkedCaptureEarningsError);
  expect(mockPostLedgerTxn).not.toHaveBeenCalled();
});

it("a recovery releases only what is still parked after a partial refund", async () => {
  const tx = txStub(cardPayment([]), true);
  tx.ledgerEntry.findMany.mockResolvedValue([
    { direction: "CREDIT", amountPaise: AMOUNT },
    { direction: "DEBIT", amountPaise: 30_000 },
  ]);
  await releaseUnappliedReceipt(asTx(tx), "pay-1");
  expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
  expect(mockPostLedgerTxn.mock.calls[0][1].idempotencyKey).toBe(
    "unapplied-released:pay-1",
  );
  expect(postings()).toEqual([
    {
      account: { kind: "UNAPPLIED_RECEIPTS" },
      direction: "DEBIT",
      amountPaise: AMOUNT - 30_000,
    },
    {
      account: { kind: "GATEWAY_CLEARING" },
      direction: "CREDIT",
      amountPaise: AMOUNT - 30_000,
    },
  ]);

  mockPostLedgerTxn.mockClear();
  tx.ledgerEntry.findMany.mockResolvedValue([
    { direction: "CREDIT", amountPaise: AMOUNT },
    { direction: "DEBIT", amountPaise: AMOUNT },
  ]);
  await releaseUnappliedReceipt(asTx(tx), "pay-1");
  expect(mockPostLedgerTxn).not.toHaveBeenCalled();
});
