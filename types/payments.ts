/**
 * Shared types for Payment, Refund, Dispute, and Earnings API responses.
 * Used by admin/staff payment, refund, payout, and dispute pages.
 */

import type { AppointmentsType } from "@prisma/client";

import type { BookingRef } from "@/lib/data/booking-title";
import type { refundableBalancePaise } from "@/lib/payments/refundable-balance";
import type { RefundPurposeChoice } from "@/schemas/refund-purpose";

// ─── Payment, refund and dispute lists ─────────────────────────────
// Their rows are Zod schemas in lib/backoffice/money-list-schemas.ts, parsed by
// the screens, so no hand-written interface can drift from the payload.

// ─── B2C tax invoice ───────────────────────────────────────────────
/** Summary of the statutory consumer tax invoice attached to a payment. The
 *  PDF itself is fetched from /api/payments/[paymentId]/invoice/pdf, which
 *  authorises the caller and returns a short-lived signed URL. */
export interface PaymentConsumerInvoice {
  id: string;
  invoiceNumber: string;
  issuedAt: string;
  /** Credit notes raised against the invoice, oldest first. */
  creditNotes?: PaymentCreditNote[];
}

export interface PaymentCreditNote {
  id: string;
  creditNoteNumber: string;
  totalPaise: number;
  issuedAt: string;
}

/** One expert's share of a payment, with the payout it left in. */
export interface PaymentDetailEarning {
  id: string;
  expertProfileId: string;
  expertSharePaise: number;
  platformFeePaise: number;
  status: string;
  expert: { id: string; name: string | null; email: string };
  payout: { id: string; status: string } | null;
}

// ─── Payment Detail (admin/payments/[paymentId]) ───────────────────
export interface PaymentDetailRefund {
  id: string;
  refundId: string | null;
  /** `Refund.amountPaise`. Declaring `amount` here rendered "£NaN" on the
   *  payment detail page for every refund and dispute — see [PaymentDetailDispute]. */
  amountPaise: number;
  currency: string;
  status: string;
  reason: string | null;
  /** What an amount refunded on a plan was for; null on any other refund. */
  purpose: RefundPurposeChoice | null;
  paymentGateway: string;
  createdAt: string;
}

export interface PaymentDetailDispute {
  id: string;
  /** Non-null in the schema (`@unique`), but kept nullable here so the UI
   *  keeps its existing guards; narrowing it is a separate change. */
  disputeId: string | null;
  /** `Dispute.amountPaise` — neither money model has ever had an `amount`. */
  amountPaise: number;
  currency: string;
  status: string;
  reason: string | null;
  createdAt: string;
}

export interface PaymentDetail {
  id: string;
  amountPaise: number;
  originalAmountPaise: number;
  taxAmountPaise: number;
  /** Pre-tax referral welcome discount; null when the order had none. */
  welcomeDiscountPaise: number | null;
  /** Funding legs, so the referral-credit share can be told from the code discount. */
  legs: { source: string; amountPaise: number }[];
  currency: string;
  description: string | null;
  receiptUrl: string | null;
  paymentMethod: string;
  /** The gateway order id (`order_…`). */
  paymentIntent: string;
  /** The gateway payment id (`pay_…`); null until a capture exists. */
  gatewayPaymentId: string | null;
  paymentGateway: string;
  paymentStatus: string;
  isMockPayment?: boolean;
  expiresAt: string | null;
  capturedAt?: string | null;
  createdAt: string;
  user: {
    id: string;
    name: string | null;
    email: string;
  };
  appointment: {
    id: string;
    appointmentType: AppointmentsType;
  } | null;
  /** The booking's plan title, beside its id and kind. */
  booking: BookingRef | null;
  /** On a booking of ₹0 whose member pays its price: their own payment, which a refund by hand is taken from. */
  memberPays?:
    | (Parameters<typeof refundableBalancePaise>[1] & {
        amountPaise: number;
        paymentIntent: string;
        awaitsMember: boolean;
      })
    | null;
  discountCode: {
    code: string;
    discountType: string;
    percentBps: number | null;
    amountPaise: number | null;
  } | null;
  refunds: PaymentDetailRefund[];
  disputes: PaymentDetailDispute[];
  consumerInvoice?: PaymentConsumerInvoice | null;
  earnings?: PaymentDetailEarning[];
  /** Set on a digital product sale: the evidence shown before a refund. */
  digitalProductPurchase?: PaymentDigitalProductPurchase | null;
}

export interface PaymentDigitalProductPurchase {
  status: string;
  firstDownloadedAt: string | null;
  product: { title: string };
  _count: { downloads: number };
}

// ─── Earnings (admin/payouts) ──────────────────────────────────────
export interface Earning {
  id: string;
  expertProfile: {
    user: { name: string; email: string };
  };
  grossAmountPaise: number;
  platformFeePaise: number;
  expertSharePaise: number;
  status: string;
  holdUntilAt: string;
  createdAt: string;
}
