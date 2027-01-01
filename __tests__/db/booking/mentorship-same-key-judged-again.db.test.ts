/**
 * Pay pressed again with the same key on an open mentorship order, on Postgres: the order is handed back only
 * while its start and its count still stand, and however often it is pressed there is one order and one charge.
 */
import { expect, it, vi, type Mock } from "vitest";
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import type { SeededLearner } from "./harness";
import { postCheckout } from "./harness-checkout-route";
import { seedBuyer } from "./harness-host";
import { dayStart, plan, range } from "./harness-plan-start";
import { sessionUser } from "./harness-session";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);

import { POST as checkout } from "../../../app/api/checkout/route";

const { createPaymentIntent } =
  (await import("../../../lib/payments/index")) as unknown as {
    createPaymentIntent: Mock;
  };

/** One page's Pay button: every press sends the same body and key. */
async function payButton(
  planId: string,
  over: { schedulingPeriodStartsAt: string; acceptedUnplacedSessions?: number },
) {
  const buyer: SeededLearner = await seedBuyer();
  const body = {
    appointmentType: "MENTORSHIP",
    planId,
    paymentGateway: "RAZORPAY",
    clientIdempotencyKey: `again-${randomUUID()}`,
    consumerStateCode: "29",
    ...over,
  };
  createPaymentIntent.mockClear();
  const press = async () => {
    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Buyer",
    };
    const res = await postCheckout(checkout, body);
    return { status: res.status, body: await res.json() };
  };
  const orders = () =>
    prisma.payment.findMany({
      where: { userId: buyer.userId },
      select: { paymentIntent: true, paymentStatus: true },
    });
  const accepted = () =>
    prisma.bookingStatusHistory.count({
      where: {
        actorUserId: buyer.userId,
        reason: { startsWith: "Bought after accepting" },
      },
    });
  return { press, orders, accepted };
}

it("hands the same order back while it stands, also to presses at the same moment", async () => {
  const { planId } = await plan([2, 4, ...range(8, 40)]);
  const { press, orders, accepted } = await payButton(planId, {
    schedulingPeriodStartsAt: dayStart(1),
    acceptedUnplacedSessions: 3,
  });
  const first = await press();
  expect(first.status).toBe(200);
  const orderId = first.body.paymentIntent.id;
  for (const again of await Promise.all([press(), press()])) {
    expect(again).toMatchObject({
      status: 200,
      body: { reused: true, orderId },
    });
  }
  expect(await orders()).toEqual([
    { paymentIntent: orderId, paymentStatus: "PENDING" },
  ]);
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  // The tick given at the first press still counts, and is kept once.
  expect(await accepted()).toBe(1);

  await prisma.payment.updateMany({
    where: { paymentIntent: orderId },
    data: { paymentStatus: "SUCCEEDED" },
  });
  expect(await press()).toMatchObject({
    status: 200,
    body: { skipPayment: true, outcome: "booked" },
  });
}, 60_000);

it("refuses once the expert took the hours away, makes no other order, and hands it back when they return", async () => {
  const openDays = [2, ...range(8, 14)];
  const { planId, close, open } = await plan(openDays);
  const { press, orders } = await payButton(planId, {
    schedulingPeriodStartsAt: dayStart(1),
    acceptedUnplacedSessions: 14,
  });
  const first = await press();
  expect(first.status).toBe(200);

  await close(9);
  await close(10);
  await close(11);
  expect(await press()).toMatchObject({
    status: 409,
    body: { code: "ROOM_UNCONFIRMED", fits: 5, needed: 20 },
  });
  await close(2);
  expect(await press()).toMatchObject({
    status: 409,
    body: { code: "PLAN_START_MOVED", nextStartsAt: dayStart(8) },
  });
  for (const day of openDays) await close(day);
  expect(await press()).toMatchObject({
    status: 409,
    body: { code: "EXPERT_NO_FREE_TIME" },
  });
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(await orders()).toEqual([
    { paymentIntent: first.body.paymentIntent.id, paymentStatus: "PENDING" },
  ]);

  await open(openDays);
  expect(await press()).toMatchObject({
    status: 200,
    body: { reused: true, orderId: first.body.paymentIntent.id },
  });
}, 60_000);

it("sends the buyer back to the page once the expert changed the plan, and sells nothing under the old key", async () => {
  const { planId, edit } = await plan(range(1, 40));
  const { press, orders } = await payButton(planId, {
    schedulingPeriodStartsAt: dayStart(1),
  });
  const first = await press();
  await edit({ sessionsPerWeek: 3, totalSessions: 12 });
  expect(await press()).toMatchObject({
    status: 409,
    body: {
      code: "PLAN_TERMS_CHANGED",
      error:
        "The expert changed this plan. Refresh the page to see what it includes now. You have not been charged.",
    },
  });
  expect(await orders()).toEqual([
    { paymentIntent: first.body.paymentIntent.id, paymentStatus: "PENDING" },
  ]);
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
}, 30_000);
