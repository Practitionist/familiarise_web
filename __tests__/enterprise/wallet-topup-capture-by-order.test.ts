/**
 * @vitest-environment node
 */

/**
 * A capture finds its wallet top-up by the order id stamped on the row, an
 * exact unique lookup: no notes text is read, and an order id that merely
 * shares a prefix with a minted one matches nothing.
 */

import { expect, it, vi } from "vitest";
import type { PrismaLike } from "../../lib/prisma";
import { resolveCaptureRail } from "../../lib/payments/webhooks/capture-rail";

const ORDER = "order_TopUpOrder0001";

const topUp = {
  clientIdempotencyKey: "we_1",
  gatewayOrderId: ORDER,
  amountPaise: 50_000,
  // A note that names a different order: the lookup must never read it.
  notes: "Top-up initiated by membership m1; razorpay_order=order_Other",
  billingAccountId: "ba-1",
  billingAccount: { ownerOrgId: "org-1" },
};

const walletTopUpFindUnique = vi.fn(
  async ({ where }: { where: { gatewayOrderId?: string } }) =>
    where.gatewayOrderId === topUp.gatewayOrderId ? topUp : null,
);

const db = {
  digitalProductPurchase: { findUnique: vi.fn(async () => null) },
  payment: { findUnique: vi.fn(async () => null) },
  organizationInvoice: { findUnique: vi.fn(async () => null) },
  walletTopUp: { findUnique: walletTopUpFindUnique },
} as unknown as PrismaLike;

it("routes a capture to the top-up whose gatewayOrderId is the order", async () => {
  await expect(resolveCaptureRail(db, ORDER)).resolves.toEqual({
    rail: "wallet_top_up",
    notes: {
      type: "credit_purchase",
      walletEntryOrderId: "we_1",
      organizationId: "org-1",
      billingAccountId: "ba-1",
      amountPaise: "50000",
    },
  });
  expect(walletTopUpFindUnique).toHaveBeenCalledWith(
    expect.objectContaining({ where: { gatewayOrderId: ORDER } }),
  );
});

it("an order id that only shares a prefix with a minted one is unknown", async () => {
  await expect(resolveCaptureRail(db, `${ORDER}X`)).resolves.toEqual({
    rail: "unknown",
  });
});
