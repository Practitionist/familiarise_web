/**
 * A seat held on an unfinished payment is not a registration: the plan pages
 * read it as the viewer's own open order, and the explore cards leave it out.
 * The pay page opens that order only while its seat can still be delivered.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedOrg } from "../stream/harness-chat";
import {
  HOUR_MS,
  futureAt,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import {
  closeUnpaidSeatOrdersAfterAll,
  seedHeldSeat,
  seedWebinar,
} from "./harness-seats";

const viewer = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: viewer.id } } }),
}));

import { GET as eventSeats } from "../../../app/api/participants/event-seats/route";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { ownSeatPaymentId, viewerSeats } from "../../../lib/data/viewer-seats";
import {
  assertSeatRemintable,
  findPriorSeatPayment,
} from "../../../lib/payments/checkout/seats";
import { resolvePayPage } from "../../../lib/payments/pay-page";

const MIN = 60_000;
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MIN);
const payPageOrders = closeUnpaidSeatOrdersAfterAll();

async function cardsOf(userId: string) {
  viewer.id = userId;
  return (await (await eventSeats()).json()).data;
}

it.each([
  ["a running hold is unfinished", "PENDING", 9, "unfinished"],
  ["a hold that has ended is neither", "PENDING", -1, "neither"],
  ["a paid seat is registered", "SUCCEEDED", null, "registered"],
] as const)(
  "%s",
  async (_name, status, minutes, reads) => {
    const webinar = await seedWebinar();
    const expiresAt =
      minutes === null ? null : new Date(Date.now() + minutes * MIN);
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status,
      expiresAt,
    });

    expect(await viewerSeats(buyer.userId, [webinar.appointmentId])).toEqual({
      refused: [],
      registered: reads === "registered" ? [webinar.appointmentId] : [],
      unfinished:
        reads === "unfinished"
          ? [
              {
                appointmentId: webinar.appointmentId,
                paymentId: payment.id,
                heldUntil: expiresAt,
                payable: true,
              },
            ]
          : [],
    });
    expect(await cardsOf(buyer.userId)).toEqual({
      webinarPlanIds: reads === "registered" ? [webinar.planId] : [],
      classPlanIds: [],
    });
  },
  30_000,
);

describe("a seat its learner no longer holds", () => {
  const PAID = { status: "SUCCEEDED", expiresAt: null } as const;
  /** What the event page reads, beside what checkout answers the same learner. */
  async function read(
    webinar: Awaited<ReturnType<typeof seedWebinar>>,
    userId: string,
  ) {
    const { refused, registered } = await viewerSeats(userId, [
      webinar.appointmentId,
    ]);
    const prior = (await findPriorSeatPayment(
      prisma,
      userId,
      webinar.appointmentId,
    ))!;
    let checkout: string | null = null;
    try {
      assertSeatRemintable(prior, "WEBINAR");
    } catch (error) {
      checkout = (error as Error).message;
    }
    expect(registered).toEqual([]);
    expect(refused.map((seat) => seat.reason)).toEqual(
      checkout === null ? [] : [checkout],
    );
    return checkout;
  }
  const leave = (
    webinar: Awaited<ReturnType<typeof seedWebinar>>,
    userId: string,
    removed: boolean,
  ) =>
    leaveEventSeat({
      kind: "webinar",
      eventId: webinar.webinarId,
      userId,
      actorUserId: removed ? webinar.host.userId : userId,
      isSelfLeave: !removed,
    });

  it("removed: the page gives checkout's own sentence", async () => {
    const webinar = await seedWebinar();
    const { buyer } = await seedHeldSeat(webinar, PAID);
    await leave(webinar, buyer.userId, true);
    expect(await read(webinar, buyer.userId)).toMatch(
      /^The organiser removed you from this event/,
    );
  }, 30_000);

  it("refunded: the same", async () => {
    const webinar = await seedWebinar();
    const { buyer, payment } = await seedHeldSeat(webinar, PAID);
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: payment.id },
      data: { status: "REFUNDED" },
    });
    await prisma.refund.create({
      data: {
        paymentId: payment.id,
        amountPaise: payment.amountPaise,
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    expect(await read(webinar, buyer.userId)).toMatch(
      /^Your earlier seat here was refunded/,
    );
  }, 30_000);

  it("a free seat they gave up can be taken again, so nothing is said", async () => {
    const webinar = await seedWebinar({ capacity: 5, price: 0 });
    const { buyer } = await seedHeldSeat(webinar, { ...PAID, pricePaise: 0 });
    await prisma.payment.updateMany({
      where: { userId: buyer.userId },
      data: { paymentIntent: `free_${randomUUID()}` },
    });
    await leave(webinar, buyer.userId, false);
    expect(await read(webinar, buyer.userId)).toBeNull();
  }, 30_000);
});

it("the event page and the pay page agree, to the end of the hold, on whether a seat can still be paid", async () => {
  for (const minutes of [4, 2]) {
    const webinar = await seedWebinar();
    payPageOrders.push(webinar.appointmentId);
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: inMinutes(minutes),
    });
    const { unfinished } = await viewerSeats(buyer.userId, [
      webinar.appointmentId,
    ]);
    const payPage = await resolvePayPage(payment.id, buyer.userId);
    expect(unfinished.map((seat) => seat.payable)).toEqual([
      payPage.kind === "open",
    ]);
    expect(payPage.kind).toBe(minutes === 4 ? "open" : "unpayable");
  }
}, 30_000);

it("a held seat taken for an organisation is still found as the buyer's own, and only theirs", async () => {
  const webinar = await seedWebinar();
  const seat = {
    status: "PENDING",
    expiresAt: new Date(Date.now() + 9 * MIN),
  } as const;
  const { buyer, payment } = await seedHeldSeat(webinar, seat);
  const { buyer: other, payment: othersOrder } = await seedHeldSeat(
    webinar,
    seat,
  );
  await prisma.payment.update({
    where: { id: payment.id },
    data: { organizationId: (await seedOrg()).id },
  });
  const event = { webinarId: webinar.webinarId };

  expect(await ownSeatPaymentId(buyer.userId, event)).toBe(payment.id);
  expect(await ownSeatPaymentId(other.userId, event)).toBe(othersOrder.id);
  expect(await ownSeatPaymentId(webinar.host.userId, event)).toBeNull();
}, 30_000);

describe("the pay page", () => {
  /** A webinar and a buyer's unpaid seat on it, held for `minutes` more. */
  async function webinarSeat(minutes: number, pricePaise?: number) {
    const webinar = await seedWebinar();
    payPageOrders.push(webinar.appointmentId);
    const { buyer, payment } = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: inMinutes(minutes),
      pricePaise,
    });
    return {
      webinarId: webinar.webinarId,
      payment,
      read: () => resolvePayPage(payment.id, buyer.userId),
      wayBack: {
        kind: "unpayable",
        doneHref: `/explore/programs/plans/webinars/${webinar.planId}`,
        doneLabel: "Go to the webinar",
      },
      planId: webinar.planId,
    };
  }

  /** The same on a class of one session, already held when `delivered` is 1. */
  async function classSeat(delivered: 0 | 1) {
    const shape = { price: 50_000, sessions: 1, delivered };
    const cls = await seedClassUnderWay(await seedHost(), shape);
    payPageOrders.push(cls.appointmentId);
    const seat = await seatClassBuyer(cls, shape, { unpaid: true });
    const expiresAt = inMinutes(15);
    await prisma.payment.update({
      where: { id: seat.paymentId },
      data: { expiresAt },
    });
    const { classPlan } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlan: { select: { id: true, title: true } } },
    });
    return {
      expiresAt,
      title: classPlan.title,
      occurrenceIds: cls.occurrenceIds,
      read: () => resolvePayPage(seat.paymentId, seat.userId),
      wayBack: {
        kind: "unpayable",
        doneHref: `/explore/programs/plans/classes/${classPlan.id}`,
        doneLabel: "Go to the class",
      },
    };
  }

  it("opens a held webinar seat as checkout does, and never once the webinar is cancelled", async () => {
    const seat = await webinarSeat(15);
    const { title } = await prisma.webinarPlan.findUniqueOrThrow({
      where: { id: seat.planId },
      select: { title: true },
    });

    expect(await seat.read()).toMatchObject({
      kind: "open",
      summary: {
        title,
        isSeat: true,
        // The hold less the time kept for a slow payment.
        payBy: new Date(seat.payment.expiresAt!.getTime() - 3 * MIN),
      },
    });

    await prisma.webinar.update({
      where: { id: seat.webinarId },
      data: { status: "CANCELLED" },
    });
    expect(await seat.read()).toEqual({
      ...seat.wayBack,
      message: expect.stringMatching(
        /^This webinar was cancelled or has ended/,
      ),
    });
  }, 30_000);

  it("opens a held class seat, and never once its only session is cancelled", async () => {
    const seat = await classSeat(0);

    expect(await seat.read()).toMatchObject({
      kind: "open",
      summary: {
        title: seat.title,
        isSeat: true,
        payBy: new Date(seat.expiresAt.getTime() - 3 * MIN),
      },
    });

    await prisma.appointmentOccurrence.updateMany({
      where: { id: { in: seat.occurrenceIds } },
      data: { completionStatus: "CANCELLED" },
    });
    expect(await seat.read()).toEqual({
      ...seat.wayBack,
      message: expect.stringMatching(/^This class was cancelled or has ended/),
    });
  }, 30_000);

  it("opens nothing on a class whose last session is over", async () => {
    const seat = await classSeat(1);

    expect(await seat.read()).toEqual({
      ...seat.wayBack,
      message: expect.stringMatching(/^This class was cancelled or has ended/),
    });
  }, 30_000);

  it.each([
    ["its hold has ended", -1],
    ["only the time kept for a slow payment is left", 2],
  ])(
    "opens nothing on a seat when %s, and never tells the buyer to pay again",
    async (_why, minutes) => {
      const seat = await webinarSeat(minutes);

      expect(await seat.read()).toEqual({
        ...seat.wayBack,
        message: expect.stringMatching(
          /^The time to pay for this seat has ended\. If you already paid, don't pay again/,
        ),
      });
    },
    30_000,
  );

  it("opens nothing on a seat that was given back while its order is still open", async () => {
    const seat = await webinarSeat(15);
    await prisma.appointmentParticipant.updateMany({
      where: { paymentId: seat.payment.id },
      data: { status: "CANCELLED" },
    });

    expect(await seat.read()).toEqual({
      ...seat.wayBack,
      message: expect.stringMatching(/^This seat is no longer held for you/),
    });
  }, 30_000);

  it("splits the total into the code's discount, GST and the credits", async () => {
    // 500 - 10% + 18% GST - 100 of credits.
    const seat = await webinarSeat(15, 43_100);
    const code = `SAVE-${randomUUID().slice(0, 8).toUpperCase()}`;
    await prisma.payment.update({
      where: { id: seat.payment.id },
      data: {
        originalAmountPaise: BigInt(50_000),
        taxAmountPaise: BigInt(8_100),
        discountCode: {
          create: {
            code,
            description: "ten percent",
            discountType: "PERCENTAGE",
            percentBps: 1000,
          },
        },
        legs: {
          create: [{ source: "REFERRAL_CREDIT", amountPaise: BigInt(10_000) }],
        },
      },
    });

    expect(await seat.read()).toMatchObject({
      kind: "open",
      summary: {
        amount: 43_100,
        originalAmount: 50_000,
        taxAmount: 8_100,
        discountCode: code,
        codeDiscount: 5_000,
        welcomeDiscount: 0,
        credits: 10_000,
      },
    });
  }, 30_000);

  // A lapsed link whose hour was taken since is in `approval-pay-window.db.test.ts`.
  it("names an approved request's plan and keeps its whole window", async () => {
    const learner = await seedLearner();
    const startsAt = futureAt(6, 10);
    const request = await seedOneToOne(
      "consultation",
      await seedHost(),
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: { status: "PENDING", expiresAt: inMinutes(15) },
      },
    );
    payPageOrders.push(request.appointmentId);

    expect(
      await resolvePayPage(request.payment!.id, learner.userId),
    ).toMatchObject({
      kind: "open",
      summary: {
        title: "Database tier consultation",
        isSeat: false,
        payBy: request.payment!.expiresAt,
      },
    });
  }, 30_000);
});
