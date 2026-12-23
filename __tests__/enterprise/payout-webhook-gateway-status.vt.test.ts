/**
 * @vitest-environment node
 */

/**
 * A RazorpayX payout webhook records RazorpayX's own status on the payout row it
 * names: an organisation payout by our id, an expert payout by its RazorpayX id.
 * A failed write never stops the local handling of the event.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    organizationPayout: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
  },
}));
vi.mock("../../lib/payments/payouts/gateway-payout-status", () => ({
  __esModule: true,
  recordGatewayPayoutStatus: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  handlePayoutWebhook: vi.fn().mockResolvedValue(null),
  markConsultantPayoutReversed: vi.fn().mockResolvedValue({ wasNoOp: true }),
  markOrgPayoutCompleted: vi.fn().mockResolvedValue({ wasNoOp: false }),
  markOrgPayoutFailed: vi.fn().mockResolvedValue({ wasNoOp: false }),
  markOrgPayoutReversed: vi.fn().mockResolvedValue({ wasNoOp: false }),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({ razorpayClient: null }));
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
}));
vi.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: vi.fn(),
}));
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: vi.fn(),
  handlePaymentFailure: vi.fn(),
}));

import prisma from "@/lib/prisma";
import {
  handlePayoutWebhook,
  markOrgPayoutCompleted,
} from "@/lib/payments/payouts";
import { recordGatewayPayoutStatus } from "@/lib/payments/payouts/gateway-payout-status";
import { handleRazorpayPayoutWebhook } from "@/app/api/webhooks/utils";

const findOrgPayout = (
  prisma as unknown as { organizationPayout: { findUnique: Mock } }
).organizationPayout.findUnique;
const record = recordGatewayPayoutStatus as Mock;

beforeEach(() => {
  vi.clearAllMocks();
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
  (handlePayoutWebhook as Mock).mockResolvedValueOnce("po_9");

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
    (handlePayoutWebhook as Mock).mock.invocationCallOrder[0],
  ).toBeLessThan(record.mock.invocationCallOrder[0]);
});

it("an expert payout event the handler matches to no payout of ours stores nothing", async () => {
  findOrgPayout.mockResolvedValue(null);
  (handlePayoutWebhook as Mock).mockResolvedValueOnce(null);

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
