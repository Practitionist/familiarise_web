/**
 * The pay a payment stands behind. A member's own payment beside a booking carries no earnings: it paid for part of
 * the booking, or all of it, so the booking's pay waits for it and comes back with it.
 */
import type { Prisma } from "@prisma/client";

/** The payments whose earnings this one stands behind: itself, and the booking it was charged beside. */
export const paymentsBehindPay = (payment: {
  id: string;
  parentPaymentId: string | null;
}): string[] => [
  payment.id,
  ...(payment.parentPaymentId ? [payment.parentPaymentId] : []),
];

/** The same read from the pay: a dispute on the payment, or on a payment charged beside it. */
export const disputedPay = (dispute: Prisma.DisputeWhereInput) =>
  ({
    OR: [
      { disputes: { some: dispute } },
      { childPayments: { some: { disputes: { some: dispute } } } },
    ],
  }) satisfies Prisma.PaymentWhereInput;

/** No such dispute, and no payment beside it that `waits` for another reason. */
export const undisputedPay = (
  dispute: Prisma.DisputeWhereInput,
  waits: Prisma.PaymentWhereInput,
) =>
  ({
    disputes: { none: dispute },
    childPayments: { none: { OR: [{ disputes: { some: dispute } }, waits] } },
  }) satisfies Prisma.PaymentWhereInput;
