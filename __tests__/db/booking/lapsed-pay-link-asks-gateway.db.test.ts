/**
 * An approved booking's pay link lapses only once Razorpay says its order holds no money:
 * a payment made as the link ran out keeps the booking, and an unread order waits.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import prisma from "../../../lib/prisma";
import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";
import { futureAt, HOUR_MS, seedHost, seedLearner } from "./harness";

const cancelRazorpayOrder = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder,
}));
vi.mock("../../../lib/booking/expiry-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/expiry-notices")
  >("../../../lib/booking/expiry-notices")),
  notifyLearnerRequestExpired: vi.fn(async () => undefined),
}));

afterEach(() => cancelRazorpayOrder.mockReset());

/** An approved, unpaid consultation with a held time, whose pay link ran out a minute ago. */
async function seedLapsedLink() {
  const host = await seedHost();
  const buyer = await seedLearner();
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Database tier plan",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
    },
  });
  const consultation = await prisma.consultation.create({
    data: {
      consultationPlanId: plan.id,
      requestedById: buyer.learnerProfileId,
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
    },
  });
  const startsAt = futureAt(4, 9);
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "CONSULTATION",
      consultationId: consultation.id,
      occurrences: {
        create: {
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS),
          isTentative: true,
          expertProfileId: host.expertProfileId,
        },
      },
    },
  });
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(100_000),
      originalAmountPaise: BigInt(100_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      expiresAt: new Date(Date.now() - 60_000),
      userId: buyer.userId,
      appointmentId: appointment.id,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(100_000) }] },
    },
  });
  return {
    consultationId: consultation.id,
    appointmentId: appointment.id,
    paymentId: payment.id,
    orderId: payment.paymentIntent,
  };
}
type Link = Awaited<ReturnType<typeof seedLapsedLink>>;

/** The gateway's answer for this order; every other order in the shared database is empty. */
const answerFor = (link: Link, answer: string) =>
  cancelRazorpayOrder.mockImplementation(async (orderId: string) =>
    orderId === link.orderId ? answer : "no_live_payment",
  );

const stateOf = async (link: Link) => ({
  booking: (
    await prisma.consultation.findUniqueOrThrow({
      where: { id: link.consultationId },
    })
  ).status,
  payment: (
    await prisma.payment.findUniqueOrThrow({ where: { id: link.paymentId } })
  ).paymentStatus,
  heldTimes: await prisma.appointmentOccurrence.count({
    where: { appointmentId: link.appointmentId, deletedAt: null },
  }),
});
const OPEN = {
  booking: "APPROVED_PENDING_PAYMENT",
  payment: "PENDING",
  heldTimes: 1,
};
const LAPSED = { booking: "EXPIRED", payment: "EXPIRED", heldTimes: 0 };

describe("a pay link that ran out", () => {
  it("keeps the booking when the order holds a payment, and is not an error", async () => {
    const link = await seedLapsedLink();
    answerFor(link, "has_live_payment");

    const result = await cleanupExpiredApprovalPendingPayments();

    expect(await stateOf(link)).toEqual(OPEN);
    expect(result).toMatchObject({ success: true, errorCount: 0 });
    expect(result.skippedCount).toBeGreaterThanOrEqual(1);
  });

  it("waits when the gateway cannot be read, fails the run, and lapses on the next one", async () => {
    const link = await seedLapsedLink();
    answerFor(link, "unknown");

    const result = await cleanupExpiredApprovalPendingPayments();

    expect(await stateOf(link)).toEqual(OPEN);
    expect(result).toMatchObject({ success: false, errorCount: 1 });
    expect(result.errors).toEqual([expect.stringContaining(link.orderId)]);

    answerFor(link, "no_live_payment");
    await cleanupExpiredApprovalPendingPayments();
    expect(await stateOf(link)).toEqual(LAPSED);
  });

  it("lapses and frees the time when nothing was paid", async () => {
    const link = await seedLapsedLink();
    answerFor(link, "no_live_payment");

    const result = await cleanupExpiredApprovalPendingPayments();

    expect(await stateOf(link)).toEqual(LAPSED);
    expect(result.success).toBe(true);
    expect(cancelRazorpayOrder).toHaveBeenCalledWith(link.orderId);
  });
});
