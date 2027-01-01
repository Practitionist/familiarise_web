/**
 * A class seat keeps the refund ladder it was sold under, on real Postgres: the checkout stamps the seat with
 * the platform ladder, and the leave quote prices and words the seat's own ladder, not today's.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seedBuyer } from "./harness-host";
import { classCheckoutInput, seedLateJoinClass } from "./harness-class-series";
import { refundOnRowsEachTest } from "./harness-refunds";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
// The sweep reads the order at the gateway before it expires a hold: this one holds no money.
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder: vi.fn(async () => "no_live_payment"),
}));
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { quoteSeatLeave } from "../../../lib/booking/seat-leave";
import { CLASS_LEAVE_RULE } from "../../../lib/payments/operations/cancellation-policy";
import { PLATFORM_CANCELLATION_POLICY_ID } from "../../../lib/payments/operations/cancellation-policy-store";

refundOnRowsEachTest();

const HOUR = 3_600_000;
const PRICE = 100_000;

/** A ₹1,000 two-session class with one learner's paid seat, session 1 starting in 30 hours. */
async function paidSeat() {
  const cls = await seedLateJoinClass(await seedHost(), PRICE);
  const buyer = await seedBuyer();
  await handleCheckout(
    await classCheckoutInput(cls, `own-ladder-${randomUUID()}`),
    buyer.userId,
  );
  const order = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, appointmentId: cls.appointmentId },
  });
  await handlePaymentSuccess(
    order.paymentIntent,
    {
      appointmentId: "pending",
      appointmentType: "CLASS",
      userId: buyer.userId,
      planId: cls.classPlanId,
      eventId: cls.classId,
    },
    Number(order.amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );
  const startsAt = new Date(Date.now() + 30 * HOUR);
  await prisma.appointmentOccurrence.update({
    where: { id: cls.occurrenceIds[0] },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR) },
  });
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, userId: buyer.userId },
    select: { id: true, status: true, cancellationPolicyId: true },
  });
  return { cls, buyer, seat };
}

it("the checkout stamps the seat with the platform ladder, and the quote words it", async () => {
  const { cls, buyer, seat } = await paidSeat();
  expect(seat.status).toBe("CONFIRMED");
  expect(seat.cancellationPolicyId).toBe(PLATFORM_CANCELLATION_POLICY_ID);

  const quote = await quoteSeatLeave("class", cls.classId, buyer.userId);
  expect(quote).toMatchObject({
    seated: true,
    refused: false,
    // Both sessions are more than 24 hours away.
    estimatedRefundPaise: PRICE,
    leaveRule: CLASS_LEAVE_RULE,
  });
});

it("a seat sold under a ladder that wants 48 hours' notice keeps it when the platform ladder is another", async () => {
  const { cls, buyer, seat } = await paidSeat();
  const older = await prisma.cancellationPolicy.create({
    data: {
      organizationId: null,
      version: 2,
      status: "ARCHIVED",
      archivedAt: new Date(),
      tiers: {
        create: [
          { hoursBefore: 48, refundBps: 10_000 },
          { hoursBefore: 2, refundBps: 5_000 },
          { hoursBefore: 0, refundBps: 0 },
        ],
      },
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.update({
    where: { id: seat.id },
    data: { cancellationPolicyId: older.id },
  });

  const quote = await quoteSeatLeave("class", cls.classId, buyer.userId);
  expect(quote).toMatchObject({
    seated: true,
    refused: false,
    // Session 1 is 30 hours away: half under this seat's ladder; session 2 in full.
    estimatedRefundPaise: PRICE / 4 + PRICE / 2,
    leaveRule:
      "Leave any time: each remaining session is refunded in full with 48 hours' notice, half from 2 to 48 hours, and not within 2 hours.",
  });
});
