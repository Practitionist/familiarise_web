/**
 * A late capture the reconcile pass decides is reached on the first tick after its evidence wait, on Postgres,
 * however many stale orders wait, also when a tick read its order before it was paid. A ₹500 hold on a 10:00 webinar ends at 10:10, its payment started at 10:01
 * and no signed capture event ever arrives, so the pass may decide it late from 10:25. The pass runs every
 * 15 minutes at the ticker's real batch limit, behind more stale orders than one batch holds, and with a new
 * batch of orders going stale before each tick.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  atTheDoors,
  charged,
  chargedOnce,
  fakeDateAt,
  tenOClock,
} from "./harness-capture-doors";
import prisma from "../../../lib/prisma";
import {
  gatewayKeysForSuite,
  gatewayRest,
  RELEASED,
  SEAT_PRICE,
  seatOutcome,
  UNDECIDED,
  webinarHold,
} from "./harness-webhook";
import { closeUnpaidSeatOrdersAfterAll, seedSeatBuyer } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds";
import { newId } from "../../../lib/ids/new-id";
import { scheduleFor } from "../../../lib/cron/schedule";
import { reconcilePaymentStatus } from "../../../scripts/payments/reconcile-payment-status";

refundOnRowsEachTest();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const ATTEMPTED_PREFIX = "order_dbtier_attempted_";
/** Orders the pass read at the gateway, one entry per read of the order itself. */
const gatewayReads: string[] = [];
/** Orders whose buyer still has the payment sheet open. */
const stillPaying = new Set<string>();

// A backlog order is still being attempted at the gateway, so the pass leaves it PENDING and moves on.
gatewayKeysForSuite((async (input: string | URL | Request) => {
  const orderId = /\/orders\/([^/]+)/.exec(String(input))?.[1];
  if (orderId && /\/orders\/[^/]+$/.test(String(input))) {
    gatewayReads.push(orderId);
  }
  if (
    orderId &&
    (orderId.startsWith(ATTEMPTED_PREFIX) || stillPaying.has(orderId))
  ) {
    return new Response(JSON.stringify({ id: orderId, status: "attempted" }), {
      status: 200,
    });
  }
  return gatewayRest(input);
}) as typeof fetch);

const schedule = scheduleFor("reconcile-payment-status");
if (!schedule || schedule.limit === null) {
  throw new Error("reconcile-payment-status has no batch limit on the ticker");
}
const LIMIT = schedule.limit;
const EVERY_MINUTES = schedule.everyMinutes;

const { at, placeNowAt } = tenOClock();
const { releasedOnce, heldUncharged } = chargedOnce(SEAT_PRICE);

/** The ticker's run: its batch limit and a start budget counted from now. */
const tick = (minutesFromTen: number) => {
  fakeDateAt(at(minutesFromTen));
  return reconcilePaymentStatus({ limit: LIMIT });
};

/**
 * `count` stale PENDING orders of ₹100 each, dated 09:30, that nobody has read yet. Their ids are minted on the
 * real clock, after the seat's, as orders checked out later are.
 */
async function staleOrders(count: number) {
  vi.useRealTimers();
  const { userId } = await seedSeatBuyer();
  for (let i = 0; i < count; i++) {
    await prisma.payment.create({
      data: {
        id: newId(),
        amountPaise: BigInt(10_000),
        originalAmountPaise: BigInt(10_000),
        paymentMethod: "CARD",
        paymentIntent: `${ATTEMPTED_PREFIX}${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "PENDING",
        userId,
        isMockPayment: true,
        createdAt: at(-30),
        legs: { create: [{ source: "CARD", amountPaise: BigInt(10_000) }] },
      },
    });
  }
}

/** The issue's seat: held until 10:10, paid from 10:01 with no signed event stored; decidable from 10:25. */
async function seatDecidableAt1025() {
  placeNowAt(11);
  const seat = await webinarHold({
    startsAt: at(0),
    expiresAt: at(10),
    paymentStartedAt: at(1),
  });
  return atTheDoors(seat, seatedOn, at(11));
}

const readsOf = (orderId: string) =>
  gatewayReads.filter((id) => id === orderId).length;

beforeEach(async () => {
  // Takes what other cases and suites left unpaid out of both of the pass's queues.
  await prisma.$executeRaw`UPDATE "Payment"
    SET "paymentStatus" = 'EXPIRED', "updatedAt" = now() - interval '5 days'
    WHERE "paymentStatus" IN ('PENDING', 'FAILED', 'EXPIRED') AND "capturedAt" IS NULL`;
});

afterEach(() => {
  vi.useRealTimers();
  gatewayReads.length = 0;
  stillPaying.clear();
});

describe("a late capture behind a backlog of stale orders", () => {
  it("is decided on the first tick after 10:25 with two batches of stale orders waiting", async () => {
    const seat = await seatDecidableAt1025();
    await staleOrders(2 * LIMIT);

    const first = await tick(11);
    expect(first.totalProcessed).toBe(LIMIT);
    expect(readsOf(seat.order.paymentIntent)).toBe(1);
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);
    expect(await charged(seat)).toEqual(heldUncharged);

    const second = await tick(11 + EVERY_MINUTES);
    expect(second.totalProcessed).toBe(LIMIT);
    expect(readsOf(seat.order.paymentIntent)).toBe(2);
    expect(await seatOutcome(seat)).toEqual(RELEASED);
    expect(await charged(seat)).toEqual(releasedOnce);

    await tick(11 + 2 * EVERY_MINUTES);
    expect(await charged(seat)).toEqual(releasedOnce);
  });

  it("is decided on the first tick after 10:25 while a new batch of orders goes stale before every tick", async () => {
    const seat = await seatDecidableAt1025();
    await staleOrders(LIMIT);

    await tick(11);
    expect(readsOf(seat.order.paymentIntent)).toBe(1);
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    await staleOrders(LIMIT);
    await tick(11 + EVERY_MINUTES);
    expect(readsOf(seat.order.paymentIntent)).toBe(2);
    expect(await seatOutcome(seat)).toEqual(RELEASED);
    expect(await charged(seat)).toEqual(releasedOnce);
  });

  it("is reached on the first tick after its hold ended when an earlier tick read the order before it was paid", async () => {
    placeNowAt(6);
    const seat = atTheDoors(
      await webinarHold({
        startsAt: at(0),
        expiresAt: at(10),
        paymentStartedAt: at(7),
      }),
      seatedOn,
      at(6),
    );
    const { paymentIntent } = seat.order;
    stillPaying.add(paymentIntent);
    await tick(6);
    expect(readsOf(paymentIntent)).toBe(1);

    stillPaying.delete(paymentIntent);
    await staleOrders(2 * LIMIT);
    await tick(6 + EVERY_MINUTES);
    expect(readsOf(paymentIntent)).toBe(2);
    expect(await seatOutcome(seat)).toEqual(UNDECIDED);

    await staleOrders(LIMIT);
    await tick(6 + 2 * EVERY_MINUTES);
    expect(await seatOutcome(seat)).toEqual(RELEASED);
    expect(await charged(seat)).toEqual(releasedOnce);
  });

  it("keeps rotating the orders it reads, so a stale order is not read twice before every other one is read once", async () => {
    await seatDecidableAt1025();
    await staleOrders(2 * LIMIT);

    await tick(11);
    await tick(11 + EVERY_MINUTES);
    const backlogReads = gatewayReads.filter((id) =>
      id.startsWith(ATTEMPTED_PREFIX),
    );
    expect(new Set(backlogReads).size).toBe(backlogReads.length);
  });
});
