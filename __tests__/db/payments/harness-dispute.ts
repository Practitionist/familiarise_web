/** A delivered card booking with an open chargeback, for the dispute route suites. */
import { randomUUID } from "node:crypto";
import type { PaymentGateway } from "@prisma/client";

import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "../booking/harness";

export const DISPUTED_PAISE = 150_000;

export async function seedDisputedBooking(
  shape: { dueAt?: Date; paymentGateway?: PaymentGateway } = {},
) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = futureAt(-3, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "COMPLETED",
      isTentative: false,
      completionStatus: "COMPLETED",
      payment: { status: "SUCCEEDED", amount: DISPUTED_PAISE },
    },
  );
  const paymentId = booking.payment?.id ?? "";
  const gatewayDisputeId = `disp_dbtier_${randomUUID()}`;
  const dispute = await prisma.dispute.create({
    data: {
      paymentId,
      amountPaise: BigInt(DISPUTED_PAISE),
      reason: "goods_not_received",
      status: "NEEDS_RESPONSE",
      disputeId: gatewayDisputeId,
      paymentGateway: shape.paymentGateway ?? "RAZORPAY",
      dueAt: shape.dueAt,
    },
  });
  return {
    host,
    buyer,
    booking,
    paymentId,
    disputeId: dispute.id,
    gatewayDisputeId,
  };
}
