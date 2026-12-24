/**
 * A voided webinar refunds a seat booked before the session started, on real
 * Postgres: "booked" is the checkout that held the seat, written with its
 * payment row before the gateway took the money, so a payment that arrives
 * after the start inside the hold is refunded and a seat held after it is not.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { refundOnRowsEachTest } from "./harness-refunds.vt";
import { HOUR_MS, seedConsultee } from "./harness";
import { seedWebinar } from "./harness-seats";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;
const MIN_MS = 60_000;
const PRICE = 50_000;

/** A confirmed ₹500 seat whose checkout held it `heldMin` from the start, with a hold of `holdMin`, paid `paidMin` from the start. */
async function paidSeat(
  appointmentId: string,
  startsAt: Date,
  at: { heldMin: number; holdMin: number; paidMin: number },
) {
  const buyer = await seedConsultee();
  const heldAt = new Date(startsAt.getTime() + at.heldMin * MIN_MS);
  // Checkout writes the seat and its payment row in one transaction when it takes the hold.
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(PRICE),
      originalAmountPaise: BigInt(PRICE),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId,
      isMockPayment: true,
      createdAt: heldAt,
      expiresAt: new Date(heldAt.getTime() + at.holdMin * MIN_MS),
      capturedAt: new Date(startsAt.getTime() + at.paidMin * MIN_MS),
      legs: { create: [{ source: "CARD", amountPaise: BigInt(PRICE) }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
      paymentId: payment.id,
      createdAt: heldAt,
    },
  });
  return payment.id;
}

it("refunds a seat held before the start whatever the payment's arrival, and nothing to a seat held after it", async () => {
  const startsAt = new Date(Date.now() - 16 * DAY_MS);
  const webinar = await seedWebinar({ capacity: 5, startsAt, price: PRICE });
  // Held 09:55 for 10:00, paid 10:02 inside a 15-minute hold.
  const insideHold = await paidSeat(webinar.appointmentId, startsAt, {
    heldMin: -5,
    holdMin: 15,
    paidMin: 2,
  });
  // Held 09:50, hold lapsed 09:55, paid 10:20: the rows' time, the hold, decides as before.
  const afterHold = await paidSeat(webinar.appointmentId, startsAt, {
    heldMin: -10,
    holdMin: 5,
    paidMin: 20,
  });
  // Held 10:05, after the session started.
  const heldLate = await paidSeat(webinar.appointmentId, startsAt, {
    heldMin: 5,
    holdMin: 15,
    paidMin: 7,
  });
  const voidedAt = new Date(Date.now() - 15 * DAY_MS);
  const session = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId },
    select: { id: true },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: session.id },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      voidedAt,
    },
  });

  expect((await settleCancelledSessionForOne(session.id)).scanned).toBe(1);

  const refunded = async (paymentId: string) =>
    (
      await prisma.refund.findMany({
        where: { paymentId },
        select: { dedupeKey: true, amountPaise: true },
      })
    ).map((r) => [r.dedupeKey, Number(r.amountPaise)]);
  expect(await refunded(insideHold)).toEqual([
    [`occ:${session.id}:pay:${insideHold}`, PRICE],
  ]);
  expect(await refunded(afterHold)).toEqual([
    [`occ:${session.id}:pay:${afterHold}`, PRICE],
  ]);
  expect(await refunded(heldLate)).toEqual([]);
});
