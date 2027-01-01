/**
 * @vitest-environment node
 */

// The row a re-mint leaves on the replaced order records how that order was to be paid.
import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import type { PaymentMethod } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { tombstonePriorIntent } from "@/lib/payments/operations/prior-intent-tombstone";

const txFor = () => {
  const create = vi.fn(async () => ({ id: "tomb-1" }));
  const tx = {
    payment: { create },
    paymentLeg: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => ({})),
    },
    referralCreditUsage: { updateMany: vi.fn(async () => ({ count: 0 })) },
  } as unknown as Tx;
  return { tx, create };
};

const prior = (paymentMethod: PaymentMethod, amountPaise: number) => ({
  id: "pay-1",
  userId: "u-1",
  paymentIntent: amountPaise > 0 ? "order_1" : "free_1",
  gatewayPaymentId: null,
  amountPaise,
  originalAmountPaise: 49_900,
  taxAmountPaise: 0,
  paymentGateway: "RAZORPAY" as const,
  paymentMethod,
  gstRegime: null,
});

it.each([
  ["a free registration", "NONE", 0],
  ["a UPI order", "UPI", 49_900],
] as const)(
  "the tombstone of %s keeps its method, never a card",
  async (_name, method, amountPaise) => {
    const { tx, create } = txFor();
    await tombstonePriorIntent(tx, prior(method, amountPaise), "re-minted");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentMethod: method,
          paymentStatus: "EXPIRED",
        }),
      }),
    );
  },
);
