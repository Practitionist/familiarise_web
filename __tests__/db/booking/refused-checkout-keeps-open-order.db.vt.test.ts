/**
 * Two tabs, on real Postgres: a second checkout for the same item, priced differently by a code, would
 * replace the buyer's open order. When that checkout is refused, the open order still stands and can be paid.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost, type SeededHost } from "./harness";
import { publishEveryHour, seedBuyer } from "./harness-host";
import { expectOpenOrderPayable } from "./harness-open-order";
import {
  closeUnpaidSeatOrdersAfterAll,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { ownPlansAtCheckout } from "../../../lib/payments/checkout/subscription-demand";

/** A 10% code, so the second tab's total differs from the open order's. */
async function tenPercentOff() {
  const { code } = await prisma.discountCode.create({
    data: {
      code: `OFF-${randomUUID().slice(0, 8).toUpperCase()}`,
      description: "ten percent",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      maxUses: 10,
    },
  });
  return code;
}

const seatedOn = closeUnpaidSeatOrdersAfterAll();
const DAY_MS = 86_400_000;

const refusalOf = (checkout: Promise<unknown>) =>
  checkout.catch((error: unknown) => error);

const orderBy = (intent: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { paymentIntent: intent },
    select: { paymentStatus: true, appointmentId: true },
  });

/** A verified, published host's one-month plan of four weekly sessions. */
async function seedMentorshipPlan() {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Two-tab mentorship",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
    },
  });
  return { host, planId: plan.id };
}

const mentorshipCheckout = (planId: string) => ({
  appointmentType: "MENTORSHIP" as const,
  planId,
  paymentGateway: "RAZORPAY" as const,
  clientIdempotencyKey: `mentorship-${randomUUID()}`,
  consumerStateCode: "29",
});

const limitClients = (host: SeededHost, maxActivePlanClients: number) =>
  prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { maxActivePlanClients },
  });

describe("a webinar", () => {
  it("that has started refuses the second tab and leaves the open order payable", async () => {
    const webinar = await seedWebinar({ capacity: 5 });
    seatedOn.push(webinar.appointmentId);
    const buyer = await seedSeatBuyer();
    const opened = await handleCheckout(
      seatCheckoutInput(webinar, `first-${randomUUID()}`),
      buyer.userId,
    );
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: webinar.appointmentId },
      data: { startsAt: new Date(Date.now() - 1_000) },
    });

    const refusal = await refusalOf(
      handleCheckout(
        {
          ...seatCheckoutInput(webinar, `coded-${randomUUID()}`),
          discountCode: await tenPercentOff(),
        },
        buyer.userId,
      ),
    );

    expect(refusal).toMatchObject({ code: "WEBINAR_STARTED" });
    await expectOpenOrderPayable({
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      orderId: opened.paymentIntent.id,
      metadata: {
        appointmentType: "WEBINAR",
        planId: webinar.planId,
        eventId: webinar.webinarId,
      },
    });
  });

  it("still on sale replaces the open order at the new price", async () => {
    const webinar = await seedWebinar({ capacity: 5 });
    seatedOn.push(webinar.appointmentId);
    const buyer = await seedSeatBuyer();
    const opened = await handleCheckout(
      seatCheckoutInput(webinar, `first-${randomUUID()}`),
      buyer.userId,
    );

    const replaced = await handleCheckout(
      {
        ...seatCheckoutInput(webinar, `coded-${randomUUID()}`),
        discountCode: await tenPercentOff(),
      },
      buyer.userId,
    );

    expect(replaced).not.toHaveProperty("reused");
    expect(replaced.paymentIntent.id).not.toBe(opened.paymentIntent.id);
    expect((await orderBy(replaced.paymentIntent.id)).paymentStatus).toBe(
      "PENDING",
    );
  });
});

describe("a mentorship", () => {
  it("the page's read of the buyer's own plan says what checkout answers: an open hold resumes, a paid plan is refused", async () => {
    const { planId } = await seedMentorshipPlan();
    const buyer = await seedBuyer();
    const page = () =>
      ownPlansAtCheckout(prisma, { userId: buyer.userId, planId });
    const opened = await handleCheckout(
      mentorshipCheckout(planId),
      buyer.userId,
    );

    const onHold = await page();
    expect(onHold.subscriptionIds).toHaveLength(1);
    expect(onHold.alreadyHeld).toBeNull();
    const again = await handleCheckout(
      mentorshipCheckout(planId),
      buyer.userId,
    );
    expect(again.paymentIntent.id).toBe(opened.paymentIntent.id);

    await prisma.payment.updateMany({
      where: { paymentIntent: opened.paymentIntent.id },
      data: { paymentStatus: "SUCCEEDED" },
    });
    const paid = await page();
    expect(paid.subscriptionIds).toEqual(onHold.subscriptionIds);
    const refusal = await refusalOf(
      handleCheckout(mentorshipCheckout(planId), buyer.userId),
    );
    expect(refusal).toMatchObject({
      code: "SUBSCRIPTION_ALREADY_ACTIVE",
      message: paid.alreadyHeld,
    });

    // Another buyer sees none of it.
    const other = await seedBuyer();
    await expect(
      ownPlansAtCheckout(prisma, { userId: other.userId, planId }),
    ).resolves.toEqual({ subscriptionIds: [], alreadyHeld: null });
  });

  it("whose expert is full without this buyer refuses the second tab and keeps the open order", async () => {
    const { host, planId } = await seedMentorshipPlan();
    const buyer = await seedBuyer();
    const other = await seedBuyer();
    const opened = await handleCheckout(
      mentorshipCheckout(planId),
      buyer.userId,
    );
    await handleCheckout(mentorshipCheckout(planId), other.userId);
    await limitClients(host, 1);

    const refusal = await refusalOf(
      handleCheckout(
        { ...mentorshipCheckout(planId), discountCode: await tenPercentOff() },
        buyer.userId,
      ),
    );

    expect(refusal).toMatchObject({ code: "PLAN_CLIENTS_FULL" });
    const { appointmentId } = await orderBy(opened.paymentIntent.id);
    await expectOpenOrderPayable({
      appointmentId: appointmentId!,
      userId: buyer.userId,
      orderId: opened.paymentIntent.id,
      metadata: { appointmentType: "MENTORSHIP", planId },
    });
  });

  it("the buyer holds again, once an earlier spent plan got a session back, refuses the second tab and keeps the open order", async () => {
    const { host, planId } = await seedMentorshipPlan();
    const buyer = await seedBuyer();
    const startedAt = new Date(Date.now() - 21 * DAY_MS);
    await prisma.appointment.create({
      data: {
        appointmentType: "MENTORSHIP",
        mentorship: {
          create: {
            mentorshipPlanId: planId,
            status: "APPROVED",
            requestedById: buyer.learnerProfileId,
            bookingSource: "DIRECT_CHECKOUT",
            schedulingPeriodStartsAt: startedAt,
            schedulingPeriodEndsAt: new Date(startedAt.getTime() + 7 * DAY_MS),
            sessionsTotal: 4,
          },
        },
        occurrences: {
          create: [0, 1, 2, 3].map((week) => {
            const startsAt = new Date(startedAt.getTime() + week * 6 * DAY_MS);
            return {
              ordinal: week + 1,
              startsAt,
              endsAt: new Date(startsAt.getTime() + 3_600_000),
              isTentative: false,
              expertProfileId: host.expertProfileId,
              completionStatus: "COMPLETED" as const,
            };
          }),
        },
      },
    });
    const opened = await handleCheckout(
      mentorshipCheckout(planId),
      buyer.userId,
    );
    await prisma.appointmentOccurrence.updateMany({
      where: {
        ordinal: 4,
        appointment: {
          mentorship: {
            requestedById: buyer.learnerProfileId,
            status: "APPROVED",
          },
        },
      },
      data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
    });

    const refusal = await refusalOf(
      handleCheckout(
        { ...mentorshipCheckout(planId), discountCode: await tenPercentOff() },
        buyer.userId,
      ),
    );

    expect(refusal).toMatchObject({ code: "SUBSCRIPTION_ALREADY_ACTIVE" });
    expect((await orderBy(opened.paymentIntent.id)).paymentStatus).toBe(
      "PENDING",
    );
  });

  it("never counts the order it replaces: the last client place, and a renewal, sell at the new price", async () => {
    const { host, planId } = await seedMentorshipPlan();
    await limitClients(host, 1);
    const buyer = await seedBuyer();
    const endedAt = new Date(Date.now() - DAY_MS);
    const ended = await prisma.mentorship.create({
      data: {
        mentorshipPlanId: planId,
        status: "COMPLETED",
        requestedById: buyer.learnerProfileId,
        bookingSource: "DIRECT_CHECKOUT",
        schedulingPeriodStartsAt: new Date(endedAt.getTime() - 28 * DAY_MS),
        schedulingPeriodEndsAt: endedAt,
        planEndsAt: endedAt,
      },
    });
    // A start two days out, so both attempts name the same first cycle.
    const renewal = {
      ...mentorshipCheckout(planId),
      renewsSubscriptionId: ended.id,
      schedulingPeriodStartsAt: new Date(Date.now() + 2 * DAY_MS).toISOString(),
    };
    const opened = await handleCheckout(renewal, buyer.userId);

    const replaced = await handleCheckout(
      {
        ...renewal,
        clientIdempotencyKey: `renewal-${randomUUID()}`,
        discountCode: await tenPercentOff(),
      },
      buyer.userId,
    );

    expect(replaced).not.toHaveProperty("reused");
    expect((await orderBy(opened.paymentIntent.id)).paymentStatus).toBe(
      "EXPIRED",
    );
    expect((await orderBy(replaced.paymentIntent.id)).paymentStatus).toBe(
      "PENDING",
    );
  });
});

describe("the welcome discount", () => {
  afterEach(() => prisma.referralProgramConfig.deleteMany());

  it("held by the buyer's order for another item refuses the second tab and keeps the open order", async () => {
    await prisma.referralProgramConfig.create({
      data: { monthlyBudgetPaise: BigInt(10_000_000) },
    });
    const referrer = await seedBuyer();
    const buyer = await seedBuyer();
    const { id: referralCodeId } = await prisma.referralCode.create({
      data: {
        userId: referrer.userId,
        code: `REF${randomUUID().slice(0, 8).toUpperCase()}`,
      },
    });
    await prisma.referral.create({
      data: { referralCodeId, referredUserId: buyer.userId },
    });
    const webinar = await seedWebinar({ capacity: 5, price: 100_000 });
    const elsewhere = await seedWebinar({
      capacity: 5,
      price: 100_000,
      startsAt: new Date(webinar.startsAt.getTime() + DAY_MS),
    });
    seatedOn.push(webinar.appointmentId, elsewhere.appointmentId);
    // A code takes the welcome discount's place here, so the other item's order carries it.
    const opened = await handleCheckout(
      {
        ...seatCheckoutInput(webinar, `coded-${randomUUID()}`),
        discountCode: await tenPercentOff(),
      },
      buyer.userId,
    );
    await handleCheckout(
      seatCheckoutInput(elsewhere, `welcome-${randomUUID()}`),
      buyer.userId,
    );

    const refusal = await refusalOf(
      handleCheckout(
        seatCheckoutInput(webinar, `uncoded-${randomUUID()}`),
        buyer.userId,
      ),
    );

    expect(refusal).toMatchObject({ code: "WELCOME_DISCOUNT_IN_USE" });
    await expectOpenOrderPayable({
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      orderId: opened.paymentIntent.id,
      metadata: {
        appointmentType: "WEBINAR",
        planId: webinar.planId,
        eventId: webinar.webinarId,
      },
    });
  });
});
