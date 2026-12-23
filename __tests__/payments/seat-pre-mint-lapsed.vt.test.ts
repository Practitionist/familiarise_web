/**
 * @vitest-environment node
 */

// A seat whose row lapsed before its fill answers at once; the gateway's
// cancel check on the fresh order runs after the answer.

import { expect, it, vi } from "vitest";
const afterTasks: Array<() => unknown> = vi.hoisted(() => []);
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => {
    afterTasks.push(task);
    return Promise.resolve();
  },
}));
/** A gateway read that never answers. */
const cancelGatewayOrders = vi.hoisted(() =>
  vi.fn(() => new Promise(() => {})),
);
vi.mock("../../lib/booking/pending-payment-expiry", () => ({
  cancelGatewayOrders: () => cancelGatewayOrders(),
}));
vi.mock("../../lib/payments/checkout/order-reuse", () => ({
  releaseSupersededHolds: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // The fill finds no PENDING row: the seat lapsed or was cancelled meanwhile.
    $transaction: async (fn: (tx: object) => Promise<unknown>) =>
      fn({ payment: { updateMany: async () => ({ count: 0 }) } }),
  },
}));

import {
  mintPreMintedSeatOrder,
  SeatHoldLapsedError,
} from "@/lib/payments/checkout/seat-pre-mint";
import { checkoutDeadline } from "@/lib/payments/checkout/request-deadline";

it("answers the lapsed seat without waiting on the gateway's cancel check", async () => {
  const answer = mintPreMintedSeatOrder({
    preMintIntent: "pre_mint_1",
    userId: "user-1",
    gateway: "RAZORPAY",
    mint: async () => ({ id: "order_1", client_secret: null }),
    deadline: checkoutDeadline(),
  }).catch((error: unknown) => error);
  const hung = new Promise((resolve) => setTimeout(() => resolve("hung"), 200));

  expect(await Promise.race([answer, hung])).toBeInstanceOf(
    SeatHoldLapsedError,
  );
  expect(afterTasks).toHaveLength(1);
});
