/**
 * @jest-environment node
 */

/**
 * A RazorpayX payout webhook records RazorpayX's own status on the payout row it
 * names: an organisation payout by our id, an expert payout by its RazorpayX id.
 * A failed write never stops the local handling of the event.
 */

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    organizationPayout: {
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
  },
}));
jest.mock("../../lib/payments/payouts/gateway-payout-status", () => ({
  __esModule: true,
  recordGatewayPayoutStatus: jest.fn().mockResolvedValue(true),
}));
jest.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  handlePayoutWebhook: jest.fn().mockResolvedValue(null),
  markConsultantPayoutReversed: jest.fn().mockResolvedValue({ wasNoOp: true }),
  markOrgPayoutCompleted: jest.fn().mockResolvedValue({ wasNoOp: false }),
  markOrgPayoutFailed: jest.fn().mockResolvedValue({ wasNoOp: false }),
  markOrgPayoutReversed: jest.fn().mockResolvedValue({ wasNoOp: false }),
}));
jest.mock("../../lib/payments/core/razorpay", () => ({ razorpayClient: null }));
jest.mock("../../lib/novu", () => ({
  notifyRefundProcessed: jest.fn(),
  notifyDisputeCreated: jest.fn(),
  notifyDisputeResolved: jest.fn(),
}));
jest.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoicePaid: jest.fn(),
  notifyOrgWalletTopupConfirmed: jest.fn(),
}));
jest.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: jest.fn(),
}));
jest.mock("../../lib/api/organizations/wallet", () => ({
  confirmTopUp: jest.fn(),
  walletCredit: jest.fn(),
}));
jest.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: jest.fn(),
}));
jest.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: jest.fn(),
  handlePaymentFailure: jest.fn(),
}));

import prisma from "@/lib/prisma";
import {
  handlePayoutWebhook,
  markOrgPayoutCompleted,
} from "@/lib/payments/payouts";
import { recordGatewayPayoutStatus } from "@/lib/payments/payouts/gateway-payout-status";
import { handleRazorpayPayoutWebhook } from "@/app/api/webhooks/utils";

const findOrgPayout = (
  prisma as unknown as { organizationPayout: { findUnique: jest.Mock } }
).organizationPayout.findUnique;
const record = recordGatewayPayoutStatus as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

it("an organisation payout's queued event records QUEUED on that payout, and its handling is unchanged", async () => {
  findOrgPayout.mockResolvedValue({
    id: "op_1",
    status: "PROCESSING",
    organizationId: "org_1",
  });

  await handleRazorpayPayoutWebhook("payout.queued", {
    id: "pout_org",
    status: "queued",
  });

  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0].slice(1)).toEqual([
    { rail: "org", id: "op_1" },
    "queued",
  ]);
  expect(markOrgPayoutCompleted).not.toHaveBeenCalled();
});

it("an expert payout's event is handled first, then its status is stored on the row the handler bound", async () => {
  findOrgPayout.mockResolvedValue(null);
  (handlePayoutWebhook as jest.Mock).mockResolvedValueOnce("po_9");

  await handleRazorpayPayoutWebhook("payout.initiated", {
    id: "pout_exp",
    status: "processing",
  });

  expect(handlePayoutWebhook).toHaveBeenCalledWith(
    "RAZORPAY",
    "pout_exp",
    "PROCESSING",
    undefined,
    undefined,
    undefined,
    undefined,
  );
  expect(record.mock.calls.map((c) => c.slice(1))).toEqual([
    [{ rail: "expert", id: "po_9" }, "processing"],
  ]);
  expect(
    (handlePayoutWebhook as jest.Mock).mock.invocationCallOrder[0],
  ).toBeLessThan(record.mock.invocationCallOrder[0]);
});

it("an expert payout event the handler matches to no payout of ours stores nothing", async () => {
  findOrgPayout.mockResolvedValue(null);
  (handlePayoutWebhook as jest.Mock).mockResolvedValueOnce(null);

  await handleRazorpayPayoutWebhook("payout.rejected", {
    id: "pout_other",
    status: "rejected",
  });

  expect(record).not.toHaveBeenCalled();
});

it("a failed status write does not fail the delivery or skip the payout's handling", async () => {
  findOrgPayout.mockResolvedValue({
    id: "op_1",
    status: "PROCESSING",
    organizationId: "org_1",
  });
  record.mockRejectedValueOnce(new Error("connection reset"));

  await expect(
    handleRazorpayPayoutWebhook("payout.processed", {
      id: "pout_org",
      status: "processed",
    }),
  ).resolves.toBeUndefined();
  expect(markOrgPayoutCompleted).toHaveBeenCalledWith("op_1");
});
