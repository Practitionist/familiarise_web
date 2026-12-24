/**
 * A completed trial converts only when the subscription is paid: checkout
 * start leaves it COMPLETED (so an abandoned checkout never counts as a
 * conversion), and the capture links it, once.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import { publishEveryHour, seedBuyer } from "./harness-host";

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
vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      // Vitest refuses a read of an export the mock does not have.
      has: (_target, prop) => prop !== "then",
      // Not a thenable, so the factory result stays the module.
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});

import { handleCheckout } from "../../../lib/payments/checkout";
import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";

async function seedTrialledPlan(completedDaysAgo = 1) {
  const host = await seedHost();
  await publishEveryHour(host);
  const buyer = await seedBuyer();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Trial conversion plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
    },
  });
  const trial = await prisma.trial.create({
    data: {
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId: plan.id,
      status: "COMPLETED",
      completedAt: new Date(Date.now() - completedDaysAgo * 24 * 3_600_000),
    },
  });
  return { host, buyer, plan, trial };
}

const trialOf = (id: string) =>
  prisma.trial.findUniqueOrThrow({
    where: { id },
    select: { status: true, convertedToMentorshipId: true },
  });

type Seeded = Awaited<ReturnType<typeof seedTrialledPlan>>;

/** Starts the plan's checkout and returns the buyer's payment row. */
async function startCheckout({ buyer, plan }: Seeded) {
  await handleCheckout(
    {
      appointmentType: "MENTORSHIP",
      planId: plan.id,
      schedulingPeriodStartsAt: futureAt(2, 0).toISOString(),
      paymentGateway: "RAZORPAY",
      clientIdempotencyKey: `trial-conv-${randomUUID()}`,
      consumerStateCode: "29",
    },
    buyer.userId,
  );
  return prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId },
    select: {
      id: true,
      appointmentId: true,
      appointment: { select: { mentorshipId: true } },
    },
  });
}

/** The gateway captured the payment `daysAgo` days ago. */
const markCaptured = (paymentId: string, daysAgo = 0) =>
  prisma.payment.update({
    where: { id: paymentId },
    data: {
      paymentStatus: "SUCCEEDED",
      capturedAt: new Date(Date.now() - daysAgo * 24 * 3_600_000),
    },
  });

/** The capture's confirmation, as the webhook runs it. */
const confirmCapture = (appointmentId: string, userId: string) =>
  prisma.$transaction(
    (tx) => confirmExistingAppointment(tx, appointmentId, userId),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

it("checkout start leaves the trial COMPLETED; the capture converts it", async () => {
  const seeded = await seedTrialledPlan();
  const payment = await startCheckout(seeded);

  // Abandoned here, the trial is still a plain completed trial.
  expect(await trialOf(seeded.trial.id)).toEqual({
    status: "COMPLETED",
    convertedToMentorshipId: null,
  });

  await markCaptured(payment.id);
  await confirmCapture(payment.appointmentId!, seeded.buyer.userId);
  expect(await trialOf(seeded.trial.id)).toEqual({
    status: "CONVERTED",
    convertedToMentorshipId: payment.appointment!.mentorshipId,
  });
});

it("a plan paid more than 30 days after the trial ended is not its conversion", async () => {
  const seeded = await seedTrialledPlan(31);
  const payment = await startCheckout(seeded);
  await confirmCapture(payment.appointmentId!, seeded.buyer.userId);
  expect(await trialOf(seeded.trial.id)).toEqual({
    status: "COMPLETED",
    convertedToMentorshipId: null,
  });
});

it("is judged at the capture, not when a late reconcile confirms it", async () => {
  // Captured 29 days after the trial ended, confirmed by a sweep on day 31.
  const seeded = await seedTrialledPlan(31);
  const payment = await startCheckout(seeded);
  await markCaptured(payment.id, 2);
  await confirmCapture(payment.appointmentId!, seeded.buyer.userId);
  expect((await trialOf(seeded.trial.id)).status).toBe("CONVERTED");
});

it("a trial completed after the plan was paid is not its conversion", async () => {
  // Captured two days ago; the trial completed yesterday; a re-drive confirms today.
  const seeded = await seedTrialledPlan(1);
  const payment = await startCheckout(seeded);
  await markCaptured(payment.id, 2);
  await confirmCapture(payment.appointmentId!, seeded.buyer.userId);
  expect((await trialOf(seeded.trial.id)).status).toBe("COMPLETED");
});
