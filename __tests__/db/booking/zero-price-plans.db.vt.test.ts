/**
 * A plan priced at ₹0 can be bought: the order takes the no-gateway rail, the
 * booking is confirmed at birth, and because no money moves there is no
 * booking journal, no tax invoice and no reconciler finding.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import "./harness-cancel-route.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
} from "./harness-host";
import {
  classCheckoutInput,
  seedClassUnderWay,
} from "./harness-class-series.vt";
import { sessionUser } from "./harness-session.vt";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async function () {
    return {
      id: `order_${randomUUID()}`,
      client_secret: null,
    };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: vi.fn(async () => true),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks.vt")>(
      "../../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));
vi.mock("../../../lib/observability/report", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/observability/report")
  >("../../../lib/observability/report");
  return {
    ...actual,
    reportSentryError: vi.fn(actual.reportSentryError),
  };
});

import { handleCheckout } from "../../../lib/payments/checkout";
import { POST as checkout } from "../../../app/api/checkout/route";
import { reportSentryError } from "../../../lib/observability/report";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";

const reported = vi.mocked(reportSentryError, { deep: true });

const OLD_GSTIN = process.env.PLATFORM_GSTIN;
// A configured supplier, so "no invoice" means the ₹0 guard and not a missing GSTIN.
beforeAll(() => {
  process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
});
afterAll(() => {
  if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = OLD_GSTIN;
});
beforeEach(() => vi.clearAllMocks());

/** A ₹0 subscription plan of the host's. */
const seedFreeSubscriptionPlan = (consultantProfileId: string, title: string) =>
  prisma.mentorshipPlan.create({
    data: {
      title,
      pricePaise: BigInt(0),
      expertProfileId: consultantProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
    },
  });

/** A subscription checkout body starting the plan's window `days` out. */
const subscriptionCheckout = (planId: string, days: number) => ({
  appointmentType: "MENTORSHIP" as const,
  planId,
  schedulingPeriodStartsAt: futureAt(days, 0).toISOString(),
  paymentGateway: "RAZORPAY" as const,
  clientIdempotencyKey: `free-sub-${randomUUID()}`,
  consumerStateCode: "29",
});

/** Conversion is about the expert relationship, so a ₹0 plan after a trial still converts it. */
const TRIAL_AFTER_FREE_PURCHASE = (subscriptionId: string | null) => ({
  status: "CONVERTED",
  convertedToMentorshipId: subscriptionId,
});

/** The buyer's one payment, after asserting it settled at ₹0 with nothing journalled or invoiced. */
async function expectFreeSettledPayment(userId: string) {
  const gateway = (await import("../../../lib/payments/index")) as unknown as {
    createPaymentIntent: Mock;
  };
  expect(gateway.createPaymentIntent).not.toHaveBeenCalled();
  const payment = await prisma.payment.findFirstOrThrow({ where: { userId } });
  expect(payment.paymentStatus).toBe("SUCCEEDED");
  expect(Number(payment.amountPaise)).toBe(0);
  expect(payment.appointmentId).not.toBeNull();
  expect(
    await prisma.ledgerTransaction.count({ where: { paymentId: payment.id } }),
  ).toBe(0);
  expect(
    await prisma.consumerInvoice.count({ where: { paymentId: payment.id } }),
  ).toBe(0);
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: payment.id },
  });
  for (const row of earnings) {
    expect(Number(row.grossAmountPaise)).toBe(0);
    expect(Number(row.platformFeePaise)).toBe(0);
    expect(Number(row.expertSharePaise)).toBe(0);
  }
  expect(reported).not.toHaveBeenCalled();
  return payment;
}

it("a ₹0 subscription is bought end to end through the checkout route", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedFreeSubscriptionPlan(
    host.expertProfileId,
    "Free subscription",
  );
  const buyer = await seedBuyer();
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };

  const res = await checkout(
    new NextRequest("http://localhost/api/checkout", {
      method: "POST",
      body: JSON.stringify(subscriptionCheckout(plan.id, 1)),
      headers: { "Content-Type": "application/json" },
    }),
  );

  expect(res.status).toBe(200);
  const payment = await expectFreeSettledPayment(buyer.userId);
  const appointment = await prisma.appointment.findUniqueOrThrow({
    where: { id: payment.appointmentId! },
    select: { mentorshipId: true },
  });
  expect(appointment.mentorshipId).not.toBeNull();
  const subscription = await prisma.mentorship.findUniqueOrThrow({
    where: { id: appointment.mentorshipId! },
  });
  expect(subscription.mentorshipPlanId).toBe(plan.id);

  // A fresh scope, so the run audits now instead of reusing today's verdict.
  const audit = await runReconcileLedgers({
    scope: `zero-price-${randomUUID()}`,
  });
  expect(audit.reused).toBeUndefined();
  expect(audit.findings.filter((f) => f.paymentId === payment.id)).toEqual([]);
});

it("a ₹0 consultation books on the no-gateway rail", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Free consultation",
      pricePaise: BigInt(0),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
  });
  const buyer = await seedBuyer();

  await handleCheckout(
    consultationCheckout(plan.id, futureAt(6, 10), `free-cons-${randomUUID()}`),
    buyer.userId,
  );

  const payment = await expectFreeSettledPayment(buyer.userId);
  const appointment = await prisma.appointment.findUniqueOrThrow({
    where: { id: payment.appointmentId! },
    select: { consultation: { select: { consultationPlanId: true } } },
  });
  expect(appointment.consultation?.consultationPlanId).toBe(plan.id);
});

it("a ₹0 class seat is bought on the no-gateway rail", async () => {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  const cls = await seedClassUnderWay(host, {
    price: 0,
    sessions: 2,
    delivered: 0,
  });
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { classPlanId: true },
  });
  const buyer = await seedBuyer();

  await handleCheckout(
    await classCheckoutInput(
      { classPlanId, classId: cls.classId },
      `free-class-${randomUUID()}`,
    ),
    buyer.userId,
  );

  const payment = await expectFreeSettledPayment(buyer.userId);
  expect(payment.appointmentId).toBe(cls.appointmentId);
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: cls.appointmentId, userId: buyer.userId },
  });
  expect(seat.paymentId).toBe(payment.id);
});

it("a completed trial bought at ₹0 is confirmed without a fault", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const buyer = await seedBuyer();
  const plan = await seedFreeSubscriptionPlan(
    host.expertProfileId,
    "Free plan after a trial",
  );
  const trial = await prisma.trial.create({
    data: {
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: plan.id,
      status: "COMPLETED",
      completedAt: new Date(Date.now() - 24 * 3_600_000),
    },
  });

  await handleCheckout(subscriptionCheckout(plan.id, 2), buyer.userId);

  const payment = await expectFreeSettledPayment(buyer.userId);
  const { mentorshipId: subscriptionId } =
    await prisma.appointment.findUniqueOrThrow({
      where: { id: payment.appointmentId! },
      select: { mentorshipId: true },
    });
  expect(
    await prisma.trial.findUniqueOrThrow({
      where: { id: trial.id },
      select: { status: true, convertedToMentorshipId: true },
    }),
  ).toEqual(TRIAL_AFTER_FREE_PURCHASE(subscriptionId));
});

it("a charged payment whose earnings carry no gross still needs its journal", async () => {
  const host = await seedHost();
  const buyer = await seedBuyer();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(9_000),
      originalAmountPaise: BigInt(0),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(9_000) }] },
    },
  });
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(0),
      platformFeePaise: BigInt(0),
      expertSharePaise: BigInt(0),
    },
  });

  const audit = await runReconcileLedgers({
    scope: `zero-price-${randomUUID()}`,
  });
  expect(
    audit.findings.filter((f) => f.paymentId === payment.id).map((f) => f.kind),
  ).toEqual(["EARNINGS_WITHOUT_BOOKING_TXN"]);
});
