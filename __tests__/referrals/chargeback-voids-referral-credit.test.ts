/**
 * @vitest-environment node
 */

/**
 * A lost chargeback voids the referral rewards its payment vested, inside the
 * settlement's own transaction: `settleLostDispute` hands its `tx` to
 * `voidVestedReferralRewards`, never the global client.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockVoidVestedReferralRewards = vi.hoisted(() => vi.fn());
vi.mock("../../lib/referrals/credit-reversal", () => ({
  voidVestedReferralRewards: (...a: unknown[]) =>
    mockVoidVestedReferralRewards(...a),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemError: vi.fn(),
  recordSystemEvent: vi.fn(),
  recordSystemErrorSafe: vi.fn(),
  recordSystemEventSafe: vi.fn(),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  __esModule: true,
  getRazorpayClient: () => ({ payments: { fetch: async () => ({}) } }),
}));
vi.mock("../../lib/novu", () => ({
  notifyRefundProcessed: vi.fn(),
  notifyDisputeCreated: vi.fn(),
  notifyDisputeResolved: vi.fn(),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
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
}));
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: vi.fn(),
  handlePaymentFailure: vi.fn(),
}));
vi.mock("../../lib/payments/operations/reversal-engine", () => ({
  applyReversal: vi.fn(),
  expertClawbackKey: vi.fn(),
}));
vi.mock("../../lib/payments/tax/tds-service", () => ({
  recordTdsReversal: vi.fn(),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  applyRefundCascade: vi.fn(),
  mintInvoiceRefundCreditNote: vi.fn(),
  mintRefundCreditNote: vi.fn().mockResolvedValue({ creditNoteId: null }),
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  mintConsumerCreditNote: vi
    .fn()
    .mockResolvedValue({ consumerCreditNoteId: null }),
  mintConsumerInvoice: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: vi.fn() },
}));

import prisma, { type Tx } from "../../lib/prisma";
import { settleLostDispute } from "../../app/api/webhooks/utils";

// A card-funded payment with no earnings and an already-posted chargeback journal,
// so only the referral void is left to observe.
const txStub = {
  paymentLeg: { count: vi.fn().mockResolvedValue(0) },
  expertEarnings: { findMany: vi.fn().mockResolvedValue([]) },
  organizationEarnings: { findMany: vi.fn().mockResolvedValue([]) },
  payment: {
    findUnique: vi.fn().mockResolvedValue({
      id: "pay_1",
      organizationId: null,
      billingAccountId: null,
      amountPaise: 10_000,
      paymentIntent: "order_1",
      appointmentId: "appt_1",
    }),
  },
  ledgerTransaction: { findUnique: vi.fn().mockResolvedValue({ id: "lt" }) },
  // Nothing refunded and no other loss: the whole sale is left.
  refund: {
    aggregate: vi.fn().mockResolvedValue({ _sum: { amountPaise: null } }),
    findMany: vi.fn().mockResolvedValue([]),
  },
  dispute: { findMany: vi.fn().mockResolvedValue([]) },
};
const tx = txStub as unknown as Tx;

const dispute = {
  id: "dsp_row_1",
  disputeId: "disp_rzp_1",
  amountPaise: 10_000,
  paymentId: "pay_1",
  payment: { amountPaise: 10_000, parentPaymentId: null },
};

beforeEach(() => {
  mockVoidVestedReferralRewards
    .mockReset()
    .mockResolvedValue({ reversedPaise: 0, waiversRevoked: 0 });
});

it("voids the payment's vested referral rewards on the settlement tx", async () => {
  await settleLostDispute(tx, dispute, 10_000);

  expect(mockVoidVestedReferralRewards).toHaveBeenCalledTimes(1);
  const [client, input] = mockVoidVestedReferralRewards.mock.calls[0];
  expect(client).toBe(tx);
  expect(client).not.toBe(prisma);
  expect(input).toEqual({
    paymentId: "pay_1",
    disputeId: "disp_rzp_1",
    now: expect.any(Date),
  });
});

it("a failed void fails the settlement, so the tx rolls back", async () => {
  mockVoidVestedReferralRewards.mockRejectedValueOnce(
    new Error("REFERRAL_CREDIT_CHANGED: credit c1"),
  );
  await expect(settleLostDispute(tx, dispute, 10_000)).rejects.toThrow(
    "REFERRAL_CREDIT_CHANGED",
  );
});

it("a zero-paise loss settles as a release and voids nothing", async () => {
  await settleLostDispute(tx, dispute, 0);
  expect(mockVoidVestedReferralRewards).not.toHaveBeenCalled();
});
