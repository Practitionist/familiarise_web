/**
 * @vitest-environment node
 */

// A wallet top-up whose gateway order gets no answer in time is refused with a retry,
// and its row is given up, so the same key can start again.

import { beforeEach, expect, it, vi } from "vitest";
const walletTopUp = vi.hoisted(() => ({
  findUnique: vi.fn(async (): Promise<unknown> => null),
  updateMany: vi.fn(async () => ({ count: 1 })),
  deleteMany: vi.fn(async () => ({ count: 1 })),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    billingAccount: {
      findFirst: async () => ({ id: "ba_1", fundingSource: "WALLET" }),
    },
    walletTopUp,
    $transaction: (run: (tx: object) => unknown) => run({ walletTopUp }),
  },
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { warn: vi.fn() },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({ member: { id: "m_1" } }),
}));
vi.mock("../../lib/enterprise/funding-switch", () => ({
  holdFundingSource: async () => true,
}));
vi.mock("../../lib/api/organizations/wallet", () => ({
  initiateTopUp: vi.fn(async () => undefined),
}));
const createRazorpayOrder = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  createRazorpayOrder: (...a: unknown[]) => createRazorpayOrder(...a),
}));

import * as Sentry from "@sentry/nextjs";
import { NextRequest } from "next/server";
import { POST } from "../../app/api/organizations/[orgId]/billing-account/wallet/top-ups/route";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
import {
  expectOrderTimeoutAnswer,
  orderTimedOut,
} from "../fixtures/order-timeout";

runAsRegisteredPlatform();

const KEY = "0196f0a0-0000-4000-8000-000000000001";
const topUp = () =>
  POST(
    new NextRequest("https://x.test/api/top-ups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountPaise: 150_000, clientIdempotencyKey: KEY }),
    }),
    { params: Promise.resolve({ orgId: "org_1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  createRazorpayOrder.mockRejectedValueOnce(orderTimedOut());
});

it("a new top-up removes the row it made", async () => {
  await expectOrderTimeoutAnswer(await topUp());

  expect(walletTopUp.deleteMany).toHaveBeenCalledWith({
    where: expect.objectContaining({
      clientIdempotencyKey: KEY,
      gatewayOrderId: null,
    }),
  });
  // The order's own creation reported the timeout.
  expect(Sentry.captureException).not.toHaveBeenCalled();
});

it("a retried top-up hands its claim back and keeps the row", async () => {
  walletTopUp.findUnique.mockResolvedValueOnce({
    id: "tu_1",
    clientIdempotencyKey: KEY,
    gatewayOrderId: null,
    orderMintClaimId: null,
    amountPaise: 150_000,
    status: "PENDING",
    billingAccount: { ownerOrgId: "org_1" },
  });

  await expectOrderTimeoutAnswer(await topUp());

  expect(walletTopUp.deleteMany).not.toHaveBeenCalled();
  expect(walletTopUp.updateMany).toHaveBeenLastCalledWith({
    where: expect.objectContaining({
      clientIdempotencyKey: KEY,
      gatewayOrderId: null,
    }),
    data: { orderMintClaimId: null, orderMintClaimedAt: null },
  });
});
