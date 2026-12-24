/**
 * A booking paid by UPI records UPI, whichever door confirms it, on Postgres. A ₹500 webinar seat is held
 * until 10 minutes from now; the gateway captured a UPI payment on its order. The signed webhook, the
 * client's return through verify-signature, the success page's sync poll and the reconcile pass each
 * confirm the seat and store the gateway's instrument on the Payment.
 */
import { describe, expect, it } from "vitest";
import {
  atTheDoors,
  pollWithSync,
  reconcileEveryStaleOrder,
  returnThroughVerifySignature,
} from "./harness-capture-doors.vt";
import prisma from "../../../lib/prisma";
import {
  CONFIRMED,
  deliverSigned,
  gatewayKeysForSuite,
  gatewayOrders,
  seatOutcome,
  signWebhooksWithSuiteSecret,
  webinarHold,
  type SeatHold,
} from "./harness-webhook.vt";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";
import { refundOnRowsEachTest } from "./harness-refunds.vt";

refundOnRowsEachTest();
signWebhooksWithSuiteSecret();
gatewayKeysForSuite();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

const MIN = 60_000;

/** A seat held until 10 minutes from now, its order 5 minutes old, paid by UPI a minute ago. */
async function upiHold() {
  const seat = await webinarHold({
    startsAt: new Date(Date.now() + 120 * MIN),
    expiresAt: new Date(Date.now() + 10 * MIN),
    paymentStartedAt: new Date(Date.now() - MIN),
  });
  const payment = gatewayOrders.get(seat.order.paymentIntent);
  if (!payment) throw new Error("the hold has no gateway payment");
  payment.method = "upi";
  return atTheDoors(seat, seatedOn);
}

const stored = (seat: SeatHold) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: seat.order.id },
    select: { paymentStatus: true, paymentMethod: true },
  });

describe.each([
  [
    "the signed webhook",
    (seat: SeatHold) => deliverSigned(seat.event(new Date())),
  ],
  ["verify-signature", returnThroughVerifySignature],
  ["the sync poll", pollWithSync],
  ["the reconcile pass", () => reconcileEveryStaleOrder()],
])("a UPI capture confirmed by %s", (_door, confirm) => {
  it("records UPI on the payment", async () => {
    const seat = await upiHold();

    await confirm(seat);

    expect(await seatOutcome(seat)).toEqual(CONFIRMED);
    expect(await stored(seat)).toEqual({
      paymentStatus: "SUCCEEDED",
      paymentMethod: "UPI",
    });
  });
});
