/**
 * A payment with no booking linked is refunded in full, once, and never booked, on real Postgres and through every
 * door that can meet one: the capture (two deliveries at once included), the reconcile pass, the auto-refund retry,
 * the orphaned-payment sweep and staff's recover door. The learner reads why in the refund's own notices.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { futureAt, HOUR_MS, seedHost, seedOneToOne } from "./harness";
import { seedBuyer, seedConsultationPlan } from "./harness-host";
import { refundedPaise } from "./harness-refunds";
import { opsAdmin, refundDoor } from "./harness-edges";

/** The real refund door; the tier's setup stubs it. */
const { refundBookingPayment } = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

const mockCreateRefund = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/index", async () => ({
  ...(
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
  createRefund: (args: unknown) => mockCreateRefund(args),
}));
/** The rendered email's own copy, so a test reads the sentence the learner reads. */
vi.mock("../../../lib/email/render", async () => ({
  renderEmail: async (element: unknown) => {
    const text = JSON.stringify(element, (key, value) =>
      key.startsWith("_") ? undefined : value,
    );
    return { html: text, text };
  },
}));
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);

import { POST as recover } from "../../../app/api/payments/[paymentId]/recover/route";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { reconcileOrphanedPayments } from "../../../scripts/payments/reconcile-orphaned-confirmations";
import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";

const PRICE_PAISE = 180_000;
const NOTE =
  "We found no booking for this payment, so nothing was booked. If you still want the session, please book it again.";

beforeEach(() => {
  refundDoor.refundBookingPayment
    .mockReset()
    .mockImplementation(refundBookingPayment);
  mockCreateRefund.mockReset().mockImplementation(async ({ amount }) => ({
    refundId: `rfnd_${randomUUID()}`,
    amount,
    currency: "INR",
    status: "SUCCEEDED",
  }));
});

/** A ₹1,800 card order whose notes name a consultation, and no booking behind it. */
async function unlinkedOrder(
  payment: {
    paymentStatus?: "PENDING" | "SUCCEEDED";
    description?: string;
    createdAt?: Date;
  } = {},
) {
  const buyer = await seedBuyer();
  const host = await seedHost();
  const plan = await seedConsultationPlan(host, "A plan paid for long ago");
  const startsAt = futureAt(6, 10);
  const order = await prisma.payment.create({
    data: {
      amountPaise: BigInt(PRICE_PAISE),
      originalAmountPaise: BigInt(PRICE_PAISE),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: buyer.userId,
      isMockPayment: true,
      expiresAt: new Date(Date.now() + HOUR_MS),
      legs: { create: [{ source: "CARD", amountPaise: BigInt(PRICE_PAISE) }] },
      ...payment,
    },
  });
  const notes = {
    appointmentType: "CONSULTATION",
    userId: buyer.userId,
    planId: plan.id,
    startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
  };
  const capture = () =>
    handlePaymentSuccess(
      order.paymentIntent,
      notes,
      PRICE_PAISE,
      `pay_mock_${order.id}`,
    );
  return { buyer, host, order, notes, startsAt, capture };
}

/** Refund calls the gateway got for this payment; a sweep may meet other suites' rows too. */
const gatewayRefundsOf = (order: { paymentIntent: string }) =>
  mockCreateRefund.mock.calls.filter(
    ([args]) => args.paymentIntentId === order.paymentIntent,
  ).length;

const readOrder = (id: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id },
    select: {
      paymentStatus: true,
      appointmentId: true,
      description: true,
      capturedAt: true,
    },
  });

const bookingsOf = (userId: string) =>
  prisma.appointment.count({ where: { participants: { some: { userId } } } });

/** The bell and the email the payer was sent about this payment's refund. */
async function refundNotices(paymentId: string) {
  const bells = await prisma.notificationOutbox.findMany({
    where: {
      entityRef: `payment:${paymentId}`,
      workflowId: "refund-processed",
    },
    select: { payload: true },
  });
  const emails = await prisma.emailOutbox.findMany({
    where: {
      emailType: "REFUND_PROCESSED",
      entityRef: { contains: paymentId },
    },
    select: { textBody: true, htmlBody: true },
  });
  return { bells, emails };
}

/** Refunded once in full, unbooked, and the payer told why. */
async function expectReturned(
  order: { id: string; paymentIntent: string },
  userId: string,
) {
  const paymentId = order.id;
  expect(gatewayRefundsOf(order)).toBe(1);
  expect(await refundedPaise(paymentId)).toBe(PRICE_PAISE);
  expect(await bookingsOf(userId)).toBe(0);
  const { bells, emails } = await refundNotices(paymentId);
  expect(bells.map((b) => b.payload)).toEqual([
    expect.objectContaining({ note: NOTE }),
  ]);
  expect(emails).toHaveLength(1);
  expect(emails[0].htmlBody).toContain("We found no booking for this payment");
}

it("a capture is recorded and refunded in full, once, however often it is delivered", async () => {
  const { buyer, order, capture } = await unlinkedOrder();

  await Promise.all([capture(), capture()]);
  await capture();

  expect(await readOrder(order.id)).toMatchObject({
    paymentStatus: "SUCCEEDED",
    appointmentId: null,
    capturedAt: expect.any(Date),
    description: expect.stringMatching(/^Auto-refunded: .*no booking/),
  });
  await expectReturned(order, buyer.userId);
});

it("a refund the gateway refused stays owed, and the retry sweep returns it once with the same words", async () => {
  const { buyer, order, capture } = await unlinkedOrder();
  mockCreateRefund.mockRejectedValueOnce(new Error("gateway timeout"));

  await capture();
  expect((await readOrder(order.id)).description).toMatch(
    /^Auto-refund pending:/,
  );
  // reconcile-refunds has since heard the first attempt failed; the sweep's grace has passed.
  await prisma.refund.updateMany({
    where: { paymentId: order.id },
    data: { status: "FAILED" },
  });
  await prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = now() - interval '1 hour' WHERE id = ${order.id}`;
  mockCreateRefund.mockClear();
  await retryAutoRefunds({ limit: 100 });
  await retryAutoRefunds({ limit: 100 });

  await expectReturned(order, buyer.userId);
});

it("the reconcile pass refunds a capture whose webhook was lost, whatever its notes say", async () => {
  const { buyer, order } = await unlinkedOrder({
    createdAt: new Date(Date.now() - HOUR_MS),
  });
  vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_dbtier");
  vi.stubEnv("RAZORPAY_SECRET", "dbtier_secret");
  const paid = {
    id: `pay_${order.id}`,
    status: "captured",
    amount: PRICE_PAISE,
    currency: "INR",
    created_at: Math.floor(Date.now() / 1000) - 600,
  };
  const fetched = vi
    .spyOn(global, "fetch")
    .mockImplementation(async (input) => {
      const url = String(input);
      const ours = url.includes(order.paymentIntent);
      if (!ours) return Response.json({ status: "created", items: [] });
      return url.endsWith("/payments")
        ? Response.json({ items: [paid] })
        : Response.json({ id: order.paymentIntent, status: "paid", notes: {} });
    });
  try {
    const run = await reconcilePaymentStatus({ limit: 1_000 });
    expect(run.errors.filter((e) => e.includes(order.id))).toEqual([]);
  } finally {
    fetched.mockRestore();
    vi.unstubAllEnvs();
  }

  await expectReturned(order, buyer.userId);
});

it("the orphaned-payment sweep refunds, even beside an unpaid booking it might belong to", async () => {
  const { buyer, order, startsAt } = await unlinkedOrder({
    paymentStatus: "SUCCEEDED",
    createdAt: new Date(Date.now() - 2 * HOUR_MS),
  });
  const held = await seedOneToOne(
    "consultation",
    await seedHost(),
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "PENDING", isTentative: true },
  );

  await reconcileOrphanedPayments();
  await reconcileOrphanedPayments();

  expect(gatewayRefundsOf(order)).toBe(1);
  expect(await refundedPaise(order.id)).toBe(PRICE_PAISE);
  expect((await readOrder(order.id)).appointmentId).toBeNull();
  const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: held.occurrenceId },
    select: { isTentative: true },
  });
  expect(session.isTentative).toBe(true);
});

async function pressRecover(paymentId: string, confirm?: string) {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
  const res = await recover(
    new NextRequest(`http://localhost/api/payments/${paymentId}/recover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "paid long ago, no booking", confirm }),
    }),
    { params: Promise.resolve({ paymentId }) },
  );
  return { status: res.status, body: await res.json() };
}

it("staff's recover door refunds it in full, once, and leaves one line in the ops log", async () => {
  const { buyer, order } = await unlinkedOrder({
    paymentStatus: "SUCCEEDED",
    description: "REQUIRES_MANUAL_RECOVERY: parked long ago.",
  });

  const [first, second] = await Promise.all([
    pressRecover(order.id, "REFUND"),
    pressRecover(order.id, "REFUND"),
  ]);
  const later = await pressRecover(order.id, "REFUND");

  expect([first.status, second.status]).toContain(200);
  expect(later).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_RETURNED" },
  });
  await expectReturned(order, buyer.userId);
  const logged = await prisma.opsActionLog.findMany({
    where: { targetId: order.id, action: "payment.recover" },
    select: { surface: true, after: true },
  });
  expect(logged).toContainEqual({
    surface: "payments.manage",
    after: expect.objectContaining({ status: "SUCCEEDED" }),
  });
});

it("the recover door sends nothing for a payment that has its booking, or that is not a booking's", async () => {
  const startsAt = futureAt(6, 10);
  const buyer = await seedBuyer();
  const booked = await seedOneToOne(
    "consultation",
    await seedHost(),
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "PENDING", isTentative: true, payment: { status: "SUCCEEDED" } },
  );
  const side = await unlinkedOrder({ paymentStatus: "SUCCEEDED" });
  await prisma.payment.update({
    where: { id: side.order.id },
    data: { parentPaymentId: booked.payment!.id },
  });

  expect(await pressRecover(booked.payment!.id, "REFUND")).toMatchObject({
    status: 409,
    body: { code: "PAYMENT_HAS_BOOKING" },
  });
  expect(await pressRecover(side.order.id, "REFUND")).toMatchObject({
    status: 409,
    body: { code: "NOT_A_BOOKING_PAYMENT" },
  });
  expect(mockCreateRefund).not.toHaveBeenCalled();
});
