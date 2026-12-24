/**
 * A buyer cancels the checkout of a ₹500 webinar seat and the gateway then takes the money, on Postgres. Razorpay
 * has no call that closes an order, so every door that sees the capture refunds it once and books nothing, and
 * the status poll answers that refund.
 */
import { expect, it } from "vitest";
import {
  atTheDoors,
  charged,
  chargedOnce,
  pollWithSync,
  reconcileEveryStaleOrder,
  returnThroughVerifySignature,
} from "./harness-capture-doors.vt";
import prisma from "../../../lib/prisma";
import {
  deliverSigned,
  gatewayKeysForSuite,
  RELEASED,
  SEAT_PRICE,
  seatOutcome,
  signWebhooksWithSuiteSecret,
  webinarHold,
} from "./harness-webhook.vt";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds.vt";
import { futureAt } from "./harness";
import { cancelPendingCheckout } from "../../../lib/payments/operations/cancel-pending";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

/** A live hold the buyer cancelled, whose order the gateway then captured. */
async function cancelledThenPaid() {
  const seat = atTheDoors(
    await webinarHold({
      startsAt: futureAt(2, 10),
      expiresAt: new Date(Date.now() + 10 * 60_000),
      paymentStartedAt: new Date(),
    }),
    seatedOn,
  );
  expect(
    await cancelPendingCheckout({
      paymentId: seat.order.id,
      userId: seat.buyer.userId,
    }),
  ).toMatchObject({ ok: true });
  return seat;
}

const refundRows = (paymentId: string) =>
  prisma.refund.count({ where: { paymentId } });

it("refunds once and books nothing when the buyer returns from the sheet, and the poll then answers the refund", async () => {
  const seat = await cancelledThenPaid();

  expect(await returnThroughVerifySignature(seat)).toMatchObject({
    verified: true,
    pendingConfirmation: true,
  });
  expect(await charged(seat)).toEqual(chargedOnce(SEAT_PRICE).releasedOnce);
  expect(await seatOutcome(seat)).toEqual(RELEASED);

  const answer = await pollWithSync(seat);
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({
    moneyState: "REFUNDED",
    refundReason: "HOLD_EXPIRED",
    refundAmount: SEAT_PRICE,
  });
}, 60_000);

it("refunds from the poll's own gateway sync when no other door has seen the capture", async () => {
  const seat = await cancelledThenPaid();

  const answer = await pollWithSync(seat);

  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ refundReason: "HOLD_EXPIRED" });
  expect(await charged(seat)).toEqual(chargedOnce(SEAT_PRICE).releasedOnce);
}, 60_000);

it("refunds once when the buyer's return, the poll, the webhook and the reconcile pass race, and again on their repeat", async () => {
  const seat = await cancelledThenPaid();
  const everyDoor = () =>
    Promise.allSettled([
      returnThroughVerifySignature(seat),
      pollWithSync(seat),
      deliverSigned(seat.event(new Date())),
      reconcileEveryStaleOrder(),
    ]);

  await everyDoor();
  await everyDoor();

  expect(await charged(seat)).toEqual(chargedOnce(SEAT_PRICE).releasedOnce);
  expect(await refundRows(seat.order.id)).toBe(1);
  expect(await seatOutcome(seat)).toEqual(RELEASED);
}, 120_000);
