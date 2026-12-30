/**
 * Plan payments for the database tier.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";

/** A captured, card-only payment of `pricePaise` on the appointment. */
export function seedCardPayment(
  userId: string,
  appointmentId: string,
  pricePaise: number,
) {
  const amount = BigInt(pricePaise);
  return prisma.payment.create({
    data: {
      amountPaise: amount,
      originalAmountPaise: amount,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      appointmentId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: amount }] },
      expiresAt: null,
    },
  });
}

/** A ladder that returns nothing at any notice, so the plan's cancel owes no refund and stamps its weeks itself. */
export async function noRefundPolicy(appointmentId: string, refundBps = 0) {
  const policy = await prisma.cancellationPolicy.create({
    data: {
      organizationId: null,
      version: 900 + Math.floor(Math.random() * 2_000_000_000),
      status: "ARCHIVED",
      expertInitiatedBps: 10_000,
      tiers: { create: [{ hoursBefore: 0, refundBps }] },
    },
  });
  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { cancellationPolicyId: policy.id },
  });
}
