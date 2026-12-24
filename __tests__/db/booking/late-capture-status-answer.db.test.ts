/**
 * What the success page's status poll answers, on Postgres, for a payment that
 * lands after its hold ended: nothing yet while the capture has not landed,
 * then a refund on its way or done, with the reason "the hold expired" in every
 * state, whether the order still names a booking or is a replaced-order
 * tombstone. Another buyer's order id is refused. The refund door is stubbed
 * suite-wide, so each case gives it the answer the gateway would.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";
import { refundDoor, sessionUser } from "./harness-edges";
import { LATE_CAPTURE_ANSWERS } from "../../fixtures/late-capture-status-answers";

vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).emptyOrdersMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).chatRevocationMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock(),
);
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).authHelpersMock(),
);

import { GET as statusPoll } from "../../../app/api/checkout/verify/route";
import { tombstoneAbortedGatewayOrder } from "../../../lib/payments/checkout/gateway-intent";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";

/** A ₹1,500 approved request whose pay window closed five minutes ago. */
async function lapsedRequest() {
  const startsAt = futureAt(4, 10);
  const learner = await seedLearner();
  const request = await seedOneToOne(
    "consultation",
    await seedHost(),
    learner,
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
  sessionUser.current = { id: learner.userId, role: "LEARNER" };
  return request;
}

/** The gateway took the ₹1,500 after the expiry sweep closed the order. */
async function captureLate(
  orderId: string,
  metadata: Record<string, string>,
  capturedPaise = 150_000,
) {
  await handlePaymentSuccess(
    orderId,
    metadata,
    capturedPaise,
    `pay_late_${orderId.slice(-12)}`,
  );
}

/** The refund door's answer and the Refund row it writes for the amount it is asked to return. */
function refundAnswers(paymentId: string, status: "PENDING" | "SUCCEEDED") {
  refundDoor.refundBookingPayment.mockImplementationOnce(
    async (input: { amountPaise?: number }) => {
      const amountPaise = input.amountPaise ?? 150_000;
      const refund = await prisma.refund.create({
        data: {
          paymentId,
          amountPaise,
          status,
          refundId: `rfnd_${paymentId.slice(0, 12)}`,
          paymentGateway: "RAZORPAY",
        },
      });
      return {
        refundId: refund.id,
        amountRefundedPaise: amountPaise,
        rail: "CARD",
        status,
      };
    },
  );
}

/** The gateway is down when the capture lands, so no refund is made yet. */
function refundDoorDown() {
  refundDoor.refundBookingPayment.mockRejectedValueOnce(
    new Error("gateway unavailable"),
  );
}

/** The fields of the poll's answer the success page reads. */
function pageFields(body: Record<string, unknown>) {
  const read = [
    "appointmentType",
    "status",
    "bookingState",
    "moneyState",
    "refundReason",
    "refundAmount",
    "currency",
  ] as const;
  return Object.fromEntries(
    read.filter((key) => key in body).map((key) => [key, body[key]]),
  );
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
  beforeEach(() => void refundDoor.refundBookingPayment.mockReset());

  it("answers the expired row as not completed while the capture has not landed", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);

    const { status, body } = await poll(request.payment!.paymentIntent);

    expect(status).toBe(400);
    expect(body).toMatchObject(LATE_CAPTURE_ANSWERS.expiredNotCaptured);
  }, 30_000);

  it("answers a refund on its way, because the hold expired, once the capture lands on the booking", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    refundDoorDown();
    await captureLate(request.payment!.paymentIntent, request.captureMetadata);

    const { status, body } = await poll(request.payment!.paymentIntent);

    expect(status).toBe(200);
    expect(pageFields(body)).toEqual(
      LATE_CAPTURE_ANSWERS.onBookingRefundPending,
    );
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
        reason: "replaced by a re-mint",
      }),
    ).toBe(true);
    refundDoorDown();
    await captureLate(orderId, request.captureMetadata);

    const { status, body } = await poll(orderId);

    expect(status).toBe(200);
    expect(pageFields(body)).toEqual(
      LATE_CAPTURE_ANSWERS.onTombstoneRefundPending,
    );
  }, 30_000);

  it("answers a refund on its way while the gateway still holds the refund", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    refundAnswers(request.payment!.id, "PENDING");
    await captureLate(request.payment!.paymentIntent, request.captureMetadata);

    const { body } = await poll(request.payment!.paymentIntent);

    expect(pageFields(body)).toEqual(LATE_CAPTURE_ANSWERS.onBookingRefundHeld);
  }, 30_000);

  it("names the amount the gateway took, not the order's, when the two differ", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    refundAnswers(request.payment!.id, "PENDING");
    await captureLate(
      request.payment!.paymentIntent,
      request.captureMetadata,
      120_000,
    );

    const { body } = await poll(request.payment!.paymentIntent);

    expect(refundDoor.refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amountPaise: 120_000 }),
    );
    expect(pageFields(body)).toEqual(
      LATE_CAPTURE_ANSWERS.onBookingPartCaptureHeld,
    );
  }, 30_000);

  it("answers refunded, still because the hold expired, once the gateway settles the refund", async () => {
    const request = await lapsedRequest();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);
    refundAnswers(request.payment!.id, "SUCCEEDED");
    await captureLate(request.payment!.paymentIntent, request.captureMetadata);

    const { body } = await poll(request.payment!.paymentIntent);

    expect(pageFields(body)).toEqual(LATE_CAPTURE_ANSWERS.onBookingRefunded);
  }, 30_000);

  it("refuses another buyer's order id", async () => {
    const request = await lapsedRequest();
    sessionUser.current = {
      id: (await seedLearner()).userId,
      role: "LEARNER",
    };

    const { status, body } = await poll(request.payment!.paymentIntent);

    expect(status).toBe(403);
    expect(body).not.toHaveProperty("moneyState");
  }, 30_000);
});
