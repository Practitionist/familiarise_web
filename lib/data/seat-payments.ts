/**
 * Server-side reads for the roster's per-seat payment column. Separate from
 * lib/appointments/seat-payments.ts, which the detail client imports and
 * which therefore cannot touch Prisma (prisma → pg → fs breaks the build).
 */

import prisma from "@/lib/prisma";
import {
  fundingRailForIntent,
  isPriceFreePayment,
  REFUND_RETURNED_TO,
  type RefundReturnedTo,
} from "@/lib/payments/funding-rail";
import {
  paymentDisplayStatus,
  seatPaymentsByUser,
} from "@/lib/appointments/seat-payments";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export type SeatPaymentWire = {
  userId: string;
  /** The DISPLAY status — REFUNDED / PARTIALLY_REFUNDED are derived. */
  paymentStatus: string;
  /** Paise as a string — the row holds a BigInt. */
  amountPaise: string;
  currency: string;
  /** Nothing was charged and nothing was owed (`isPriceFreePayment`). */
  priceFree: boolean;
};

/** Where a removal's refund would go; null when nothing was paid or all of it is back. */
export type SeatRefundPlace = {
  userId: string;
  returnedTo: RefundReturnedTo | null;
};

/** The best Payment per seat across an event's appointments, serialised. */
export async function readSeatPayments(
  appointmentIds: string[],
  userIds: string[],
): Promise<SeatPaymentWire[]> {
  const seats = await readSeatMoney(appointmentIds, userIds);
  return seats.map((seat) => seat.payment);
}

/** Each paid seat's payment, and where its refund would go. */
export async function readSeatMoney(
  appointmentIds: string[],
  userIds: string[],
): Promise<{ payment: SeatPaymentWire; refund: SeatRefundPlace }[]> {
  if (appointmentIds.length === 0 || userIds.length === 0) return [];
  const rows = await prisma.payment.findMany({
    where: {
      appointmentId: { in: appointmentIds },
      userId: { in: userIds },
      deletedAt: null,
    },
    select: {
      userId: true,
      paymentStatus: true,
      paymentIntent: true,
      amountPaise: true,
      originalAmountPaise: true,
      createdAt: true,
      refunds: {
        where: { deletedAt: null, status: "SUCCEEDED" },
        select: { amountPaise: true },
      },
    },
  });
  return Array.from(seatPaymentsByUser(rows).values()).map((p) => {
    const paymentStatus = paymentDisplayStatus(p);
    const priceFree = isPriceFreePayment({
      paymentIntent: p.paymentIntent,
      amountPaise: Number(p.amountPaise),
      listPricePaise: Number(p.originalAmountPaise),
    });
    const refundable =
      !priceFree &&
      (paymentStatus === "SUCCEEDED" || paymentStatus === "PARTIALLY_REFUNDED");
    return {
      payment: {
        userId: p.userId,
        paymentStatus,
        amountPaise: p.amountPaise.toString(),
        currency: SETTLEMENT_CURRENCY,
        priceFree,
      },
      refund: {
        userId: p.userId,
        returnedTo: refundable
          ? REFUND_RETURNED_TO[fundingRailForIntent(p.paymentIntent)]
          : null,
      },
    };
  });
}
