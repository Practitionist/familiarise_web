/**
 * @jest-environment node
 */

/**
 * A capture on an order no row names, with no gateway payment id to park it
 * under, is thrown to its door unreported: the door decides whether it is news
 * (the webhook dispatch pages once per event and failure kind).
 */

jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock("@sentry/core", () => jest.requireMock("@sentry/nextjs"));

import { priorLockTimeout } from "../fixtures/capture-order-lock";

const transaction = jest.fn(async (fn: (tx: unknown) => unknown) =>
  fn({
    $executeRaw: jest.fn(async () => 1),
    $queryRaw: jest.fn(priorLockTimeout),
    payment: { findUnique: jest.fn(async () => null) },
  }),
);
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => unknown) => transaction(fn),
    payment: { findUnique: async () => null },
  },
}));
jest.mock("../../lib/payments/payouts", () => ({
  createEarningsFromPayment: jest.fn(),
}));
jest.mock("../../lib/payments/operations/refund", () => ({
  refundPayment: jest.fn(),
}));
jest.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: jest.fn(),
}));
jest.mock("../../lib/email", () => ({}));
jest.mock("../../lib/novu", () => ({}));
jest.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: jest.fn(),
}));
jest.mock("../../actions/stream/chat/event-channel.action", () => ({
  addUserToEventChannel: jest.fn(),
}));
jest.mock("../../actions/stream/chat/channel.action", () => ({
  createDirectMessageChannel: jest.fn(),
}));
jest.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: jest.fn(),
  recordSystemErrorSafe: jest.fn(),
}));
jest.mock("../../schemas/webhooks/metadata", () => ({
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: jest.fn(),
}));

import * as Sentry from "@sentry/nextjs";
import { handlePaymentSuccess } from "../../lib/payments/webhooks/handlers";

it("throws an unkeyed capture on an unknown order to its door without a Sentry event of its own", async () => {
  await expect(
    handlePaymentSuccess("order_Unknown00001", {}, 50_000, undefined, {
      currency: "INR",
    }),
  ).rejects.toThrow("Payment record not found for intent: order_Unknown00001");

  expect(Sentry.captureException).not.toHaveBeenCalled();
  expect(Sentry.captureMessage).not.toHaveBeenCalled();
});
