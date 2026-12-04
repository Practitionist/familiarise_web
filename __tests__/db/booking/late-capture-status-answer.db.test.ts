/**
 * What the success page's status poll answers, on Postgres, for a payment that
 * lands after its hold ended: nothing yet while the capture has not landed,
 * then a refund on its way or done, with the reason "the hold expired", whether
 * the order still names a booking or is a replaced-order tombstone. Another
 * buyer's order id is refused.
 */
import { NextRequest } from "next/server";

import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";
import { sessionUser } from "./harness-edges";

jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/email", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("./harness-edges").chatRevocationMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").authHelpersMock(),
);

import { GET as statusPoll } from "../../../app/api/checkout/verify/route";
import { tombstoneAbortedGatewayOrder } from "../../../lib/payments/checkout/gateway-intent";
import {
  handlePaymentSuccess,
  settleAutoRefundMarker,
} from "../../../lib/payments/webhooks/handlers";
import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";

/** A ₹1,500 approved request whose pay window closed five minutes ago. */
async function lapsedRequest() {
  const startsAt = futureAt(4, 10);
  const consultee = await seedConsultee();
  const request = await seedOneToOne(
    "consultation",
    await seedHost(),
    consultee,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
      payment: {
        status: "PENDING",
        amount: 150_000,
        expiresAt: new Date(Date.now() - 5 * 60_000),
      },
    },
  );
  sessionUser.current = { id: consultee.userId, role: "CONSULTEE" };
  return request;
}

async function poll(orderId: string) {
  const response = await statusPoll(
    new NextRequest(
      `http://localhost/api/checkout/verify?payment_intent=${encodeURIComponent(orderId)}&sync=true`,
    ),
  );
  return { status: response.status, body: await response.json() };
}

describe("the status poll after a payment lands past its hold", () => {
  it("answers the expired row as not completed while the capture has not landed", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);

    const { status, body } = await poll(request.payment!.paymentIntent);

    expect(status).toBe(400);
    expect(body.status).toBe("EXPIRED");
  }, 30_000);

  it("answers a refund on its way, because the hold expired, once the capture lands on the booking", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    await handlePaymentSuccess(
      request.payment!.paymentIntent,
      request.captureMetadata,
      150_000,
    );

    const { status, body } = await poll(request.payment!.paymentIntent);

    expect(status).toBe(200);
    expect(body).toMatchObject({
      moneyState: "REFUND_PENDING",
      refundReason: "HOLD_EXPIRED",
      amount: 150_000,
      currency: "INR",
    });
  }, 30_000);

  it("answers the same on a replaced-order tombstone that names no booking", async () => {
    const request = await lapsedRequest();
    const orderId = `order_tomb_${request.payment!.id.slice(0, 8)}`;
    expect(
      await tombstoneAbortedGatewayOrder({
        paymentIntent: orderId,
        userId: request.captureMetadata.userId,
        amount: 150_000,
        originalAmount: 150_000,
        taxAmount: 0,
        gstRegime: "UNREGISTERED",
        currency: "INR",
        reason: "replaced by a re-mint",
      }),
    ).toBe(true);
    await handlePaymentSuccess(orderId, request.captureMetadata, 150_000);

    const { status, body } = await poll(orderId);

    expect(status).toBe(200);
    expect(body).toMatchObject({
      moneyState: "REFUND_PENDING",
      refundReason: "HOLD_EXPIRED",
    });
  }, 30_000);

  it("answers a refund on its way while its refund row is pending", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    await handlePaymentSuccess(
      request.payment!.paymentIntent,
      request.captureMetadata,
      150_000,
    );
    await prisma.refund.create({
      data: {
        paymentId: request.payment!.id,
        amountPaise: 150_000,
        status: "PENDING",
        refundId: `rfnd_${request.payment!.id.slice(0, 8)}`,
        paymentGateway: "RAZORPAY",
      },
    });

    const { body } = await poll(request.payment!.paymentIntent);

    expect(body).toMatchObject({
      moneyState: "REFUND_PENDING",
      refundReason: "HOLD_EXPIRED",
    });
  }, 30_000);

  it("answers refunded once the refund settles", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    await handlePaymentSuccess(
      request.payment!.paymentIntent,
      request.captureMetadata,
      150_000,
    );
    await settleAutoRefundMarker(request.payment!.id);

    const { body } = await poll(request.payment!.paymentIntent);

    expect(body).toMatchObject({
      moneyState: "REFUNDED",
      refundReason: "HOLD_EXPIRED",
    });
  }, 30_000);

  it("refuses another buyer's order id", async () => {
    const request = await lapsedRequest();
    sessionUser.current = {
      id: (await seedConsultee()).userId,
      role: "CONSULTEE",
    };

    const { status, body } = await poll(request.payment!.paymentIntent);

    expect(status).toBe(403);
    expect(body).not.toHaveProperty("moneyState");
  }, 30_000);
});
