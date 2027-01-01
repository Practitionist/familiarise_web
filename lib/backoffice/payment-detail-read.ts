import type { Prisma } from "@prisma/client";

import { BOOKING_TITLE_SELECT, bookingRefOf } from "@/lib/data/booking-title";
import {
  ADMIN_DIGITAL_PRODUCT_PURCHASE_SELECT,
  ADMIN_DISPUTE_SELECT,
  ADMIN_REFUND_SELECT,
  CONSUMER_INVOICE_SUMMARY_SELECT,
  DISCOUNT_CODE_SUMMARY_SELECT,
  FUNDING_LEG_SUMMARY_SELECT,
} from "@/lib/data/payments-select";
import { asPersonRefunds } from "@/lib/payments/billing/paid-by-member";
import { isDevelopmentMockPayment } from "@/lib/payments/operations/mock";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";

const PERSON = { select: { id: true, name: true, email: true } } as const;

/**
 * Allowlist for the payment page: the payer instrument hashes, idempotency
 * keys and refund-owed notes stay on the server, as do a dispute's notes and
 * evidence and a refund's metadata and failure text.
 */
const PAYMENT_DETAIL_SELECT = {
  id: true,
  amountPaise: true,
  originalAmountPaise: true,
  taxAmountPaise: true,
  welcomeDiscountPaise: true,
  description: true,
  receiptUrl: true,
  paymentMethod: true,
  paymentIntent: true,
  gatewayPaymentId: true,
  paymentGateway: true,
  paymentStatus: true,
  isMockPayment: true,
  expiresAt: true,
  capturedAt: true,
  createdAt: true,
  user: PERSON,
  appointment: { select: BOOKING_TITLE_SELECT },
  discountCode: { select: DISCOUNT_CODE_SUMMARY_SELECT },
  refunds: {
    orderBy: { createdAt: "desc" },
    select: ADMIN_REFUND_SELECT,
  },
  disputes: {
    orderBy: { createdAt: "desc" },
    select: ADMIN_DISPUTE_SELECT,
  },
  consumerInvoice: {
    select: {
      ...CONSUMER_INVOICE_SUMMARY_SELECT,
      creditNotes: {
        orderBy: { issuedAt: "asc" },
        select: {
          id: true,
          creditNoteNumber: true,
          totalPaise: true,
          issuedAt: true,
        },
      },
    },
  },
  legs: { select: FUNDING_LEG_SUMMARY_SELECT },
  // Where the money went: each expert's share, its fee and the payout it left in.
  earnings: {
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      expertProfileId: true,
      expertSharePaise: true,
      platformFeePaise: true,
      status: true,
      expertProfile: { select: { user: PERSON } },
      payout: { select: { id: true, status: true } },
    },
  },
  digitalProductPurchase: { select: ADMIN_DIGITAL_PRODUCT_PURCHASE_SELECT },
} satisfies Prisma.PaymentSelect;

/** The payment page's whole body in one joined statement; null when no such payment. */
export async function readPaymentDetail(paymentId: string) {
  const row = await prisma.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: PAYMENT_DETAIL_SELECT,
  });
  if (!row) return null;
  const { appointment, earnings, ...payment } = row;
  const byHand = await asPersonRefunds(prisma, payment);
  return {
    ...withSettlementCurrency(payment),
    isMockPayment: isDevelopmentMockPayment(payment),
    refunds: payment.refunds.map(withSettlementCurrency),
    disputes: payment.disputes.map(withSettlementCurrency),
    appointment: appointment && {
      id: appointment.id,
      appointmentType: appointment.appointmentType,
    },
    booking: bookingRefOf(appointment),
    memberPays:
      byHand === payment
        ? null
        : {
            amountPaise: byHand.amountPaise,
            paymentIntent: byHand.paymentIntent,
            refunds: byHand.refunds,
            disputes: byHand.disputes,
            awaitsMember: byHand.awaitsMember ?? false,
          },
    earnings: earnings.map(({ expertProfile, ...earning }) => ({
      ...earning,
      expert: expertProfile.user,
    })),
  };
}
