/**
 * Every refund rings and emails its payer once: a second refund of the same amount on the
 * same payment has a notice of its own, and a replay of one refund adds nothing.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

// The tier stubs the refund door; this suite pins what the real one stages.
vi.mock(
  "../../../lib/payments/operations/booking-refund",
  async () =>
    await vi.importActual<
      typeof import("../../../lib/payments/operations/booking-refund")
    >("../../../lib/payments/operations/booking-refund"),
);
const mockCreateRefund = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: (params: { amount: number }) => mockCreateRefund(params),
}));

const gatewayAnswers = (status: "SUCCEEDED" | "PENDING", refundId?: string) =>
  mockCreateRefund.mockImplementationOnce(async function (params: {
    amount: number;
  }) {
    return {
      refundId: refundId ?? `rfnd_dbtier_${randomUUID()}`,
      amount: params.amount,
      currency: "INR",
      status,
    };
  });

/** A ₹500 webinar seat its buyer has paid for. */
const paidSeat = async () =>
  seedHeldSeat(await seedWebinar({ capacity: 20, price: 50_000 }), {
    status: "SUCCEEDED",
    expiresAt: null,
  });

const refund = (paymentId: string, dedupeKey: string) =>
  refundBookingPayment({
    paymentId,
    amountPaise: 10_000,
    reason: "goodwill for a late start",
    initiatedByUserId: null,
    dedupeKey,
    keepSeat: true,
  });

async function noticesOf(userId: string, paymentId: string) {
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.count({
      where: {
        workflowId: NOVU_WORKFLOWS.REFUND_PROCESSED,
        recipients: { has: userId },
      },
    }),
    prisma.emailOutbox.count({
      where: {
        emailType: "REFUND_PROCESSED",
        entityRef: `payment:${paymentId}`,
      },
    }),
  ]);
  return { bells, emails };
}

beforeEach(() => void mockCreateRefund.mockReset());

it("announces two refunds of one amount separately and a resent one once", async () => {
  const { buyer, payment } = await paidSeat();
  const second = randomUUID();
  gatewayAnswers("SUCCEEDED");
  await refund(payment.id, randomUUID());
  gatewayAnswers("SUCCEEDED");
  await refund(payment.id, second);
  expect(await noticesOf(buyer.userId, payment.id)).toEqual({
    bells: 2,
    emails: 2,
  });

  await refund(payment.id, second);
  expect(await noticesOf(buyer.userId, payment.id)).toEqual({
    bells: 2,
    emails: 2,
  });
});

it("announces a refund the gateway settles later beside an equal earlier one, once however often it is delivered", async () => {
  const { buyer, payment } = await paidSeat();
  gatewayAnswers("SUCCEEDED");
  await refund(payment.id, randomUUID());
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  gatewayAnswers("PENDING", gatewayRefundId);
  await refund(payment.id, randomUUID());
  expect((await noticesOf(buyer.userId, payment.id)).bells).toBe(1);

  const deliver = () =>
    handleRefundCreated(
      gatewayRefundId,
      payment.paymentIntent,
      10_000,
      "INR",
      "processed",
    );
  await deliver();
  await deliver();
  expect(await noticesOf(buyer.userId, payment.id)).toEqual({
    bells: 2,
    emails: 2,
  });
});
