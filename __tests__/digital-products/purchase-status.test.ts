/**
 * @vitest-environment node
 */

/**
 * A failed purchase whose capture was refused and refunded reads as REFUNDED to
 * its buyer, on the helper and through the poll route's real select; any other
 * row reads as stored, and the gateway order id never leaves the route.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";

const mockPurchase = vi.hoisted(() => ({
  id: "dpp-1",
  productId: "dp-1",
  buyerId: "u-1",
  status: "FAILED",
  amountPaise: 59_000,
  gatewayOrderId: "order_s",
  firstDownloadedAt: null,
  createdAt: new Date("2026-12-01T10:00:00Z"),
}));
const mockOrderPayment = vi.hoisted(() => ({
  id: "pay-1",
  paymentIntent: "order_s",
  description: null as string | null,
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: "u-1" } } }),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({}));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProductPurchase: {
      findFirst: async (args: Record<string, unknown>) =>
        projectRow(mockPurchase, args),
    },
    payment: {
      findUnique: async (
        args: Record<string, unknown> & { where: { paymentIntent: string } },
      ) =>
        args.where.paymentIntent === mockOrderPayment.paymentIntent
          ? projectRow(mockOrderPayment, args)
          : null,
    },
  },
}));

import prisma from "../../lib/prisma";
import { buyerPurchaseStatus } from "../../lib/digital-products/purchase-status";
import { GET } from "../../app/api/digital-products/purchases/[purchaseId]/route";

beforeEach(() => {
  mockOrderPayment.description = null;
});

it.each([
  ["a PENDING row reads as stored", "PENDING", "Auto-refunded: x", "PENDING"],
  ["a FAILED row with no refund reads FAILED", "FAILED", null, "FAILED"],
  [
    "a FAILED row whose capture awaits its refund reads REFUNDED",
    "FAILED",
    "Auto-refund pending: SUPERSEDED capture. Digital product NOT granted.",
    "REFUNDED",
  ],
  [
    "a FAILED row whose capture was refunded reads REFUNDED",
    "FAILED",
    "Auto-refunded: SUPERSEDED capture. Digital product NOT granted.",
    "REFUNDED",
  ],
] as const)("%s", async (_label, status, description, expected) => {
  mockOrderPayment.description = description;
  await expect(
    buyerPurchaseStatus(prisma, { status, gatewayOrderId: "order_s" }),
  ).resolves.toBe(expected);
});

it("answers the buyer's poll with REFUNDED and never returns the order id", async () => {
  mockOrderPayment.description =
    "Auto-refund pending: SUPERSEDED capture. Digital product NOT granted.";
  const res = await GET(new Request("http://localhost/x"), {
    params: Promise.resolve({ purchaseId: "dpp-1" }),
  });
  const body = (await res.json()) as { data: Record<string, unknown> };
  expect(body.data).toMatchObject({
    id: "dpp-1",
    status: "REFUNDED",
    currency: "INR",
  });
  expect(body.data).not.toHaveProperty("gatewayOrderId");
});
