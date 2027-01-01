/**
 * #1527 Q5 — one charge, as its payer reads it: amount and rail, the refund
 * timeline with arrival times, the receipt, the tax invoice and any credit
 * notes, and the booking it paid for.
 *
 * Payer check: the row must belong to the user who owns this learner
 * profile (and be a top-level charge, not a co-pay line). Anything else reads
 * as "not found" — never "not yours", which would confirm the id exists. The
 * page binds the profile to the session first (requirePersonalProfileAccess).
 */

import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  deriveBookingPresentation,
  type MoneyState,
} from "@/lib/dashboard/money-state";
import {
  isSponsoredPayment,
  payerSentence,
  paymentFunding,
  receiptHref,
} from "@/lib/appointments/payment-display";
import { getPlatformSupplier } from "@/lib/pdf/supplier";
import { toPlain } from "@/lib/data/serialize";
import { BUYER_REFUND_DETAIL_SELECT } from "@/lib/data/payments-select";
import {
  paymentRowSelect,
  toRow,
  type LearnerPaymentRow,
} from "@/lib/data/learner-payments";
import {
  SUPPLY_DATE_SELECT,
  taxSaleKind,
} from "@/lib/payments/billing/supply-date";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export interface PaymentTimelineStep {
  at: Date | null;
  label: string;
  tone: "success" | "info" | "critical";
}

type BuyerRefundRow = Prisma.RefundGetPayload<{
  select: typeof BUYER_REFUND_DETAIL_SELECT;
}>;

export type RefundDetail = Pick<
  BuyerRefundRow,
  "id" | "status" | "createdAt" | "updatedAt"
> & {
  amountPaise: number;
  /** Buyer-facing copy for a FAILED refund; the gateway's raw reason stays server-side. */
  failureNotice: string | null;
  /** The gateway's refund id, shown so support can find the refund. */
  gatewayRefundId: BuyerRefundRow["refundId"];
};

export interface LearnerPaymentDetail {
  row: LearnerPaymentRow;
  moneyState: MoneyState;
  /** Sponsored money shows no amount unless the member paid a co-pay (locked 2026-09-13). */
  showAmount: boolean;
  /** "Paid by <org>" or "Paid by you". */
  payer: string;
  refundTimeline: PaymentTimelineStep[];
  refunds: RefundDetail[];
  /** False while PLATFORM_GSTIN is unset: the PDF routes answer 503 then. */
  taxDocumentsAvailable: boolean;
  /** Priced while the platform was not GST-registered: no GST, never a tax invoice. */
  gstUnregistered: boolean;
  /** Paid before the platform took real money: a receipt marked as a test, never a tax invoice. */
  testPayment: boolean;
  receiptHref: string | null;
  invoicePdfHref: string | null;
  creditNotes: { id: string; number: string; issuedAt: Date; href: string }[];
  coPays: { id: string; amountPaise: number; currency: string }[];
  /** Referral credit this charge still holds; an expired hold can keep it. */
  creditHeldPaise: number;
  /** False only when no gateway order was ever minted, so no capture can land. */
  gatewayOrderMinted: boolean;
}

export const REFUND_FAILED_NOTICE =
  "This refund didn't go through. Our team has been alerted and will retry or contact you.";

const TIMELINE_TONE = {
  "refund-completed": "success",
  "refund-failed": "critical",
  "refund-processing": "info",
  "refund-requested": "info",
} as const;

export async function readLearnerPaymentDetail(args: {
  paymentId: string;
  learnerId: string;
  /** The profile owner's user id — the payer the row must belong to. */
  userId: string;
  /** The reader's profile zone; the money line's hold time reads in it. */
  viewerZone: string;
}): Promise<LearnerPaymentDetail | null> {
  const { paymentId, learnerId, userId, viewerZone } = args;
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      userId,
      user: { learnerProfile: { id: learnerId } },
      parentPaymentId: null,
      deletedAt: null,
    },
    relationLoadStrategy: "join",
    select: {
      ...paymentRowSelect(userId),
      ...SUPPLY_DATE_SELECT,
      creditUsages: { select: { amountPaise: true } },
    },
  });
  if (!payment) return null;

  const [refunds, creditNotes] = await Promise.all([
    // Reached only after the payer-bound payment read above succeeded.
    prisma.refund.findMany({
      where: { paymentId, deletedAt: null },
      select: BUYER_REFUND_DETAIL_SELECT,
      orderBy: { createdAt: "asc" },
    }),
    payment.consumerInvoice
      ? prisma.consumerCreditNote.findMany({
          where: { consumerInvoiceId: payment.consumerInvoice.id },
          select: { id: true, creditNoteNumber: true, issuedAt: true },
          orderBy: { issuedAt: "asc" },
        })
      : Promise.resolve([]),
  ]);

  const row = toRow(payment);
  const presentation = deriveBookingPresentation(
    { ...row.presentation, refunds, occurrences: [] },
    "LEARNER",
    { viewerZone },
  );
  // A CHARGE_ORG overage child is the organisation's charge, never the member's share.
  const coPays = payment.childPayments
    .filter((c) => !isSponsoredPayment(c))
    .map((c) => ({
      id: c.id,
      amountPaise: Number(c.amountPaise),
      currency: SETTLEMENT_CURRENCY,
    }));

  return toPlain({
    row,
    moneyState: presentation.moneyState,
    showAmount:
      presentation.moneyState.state !== "SPONSORED" || coPays.length > 0,
    payer: payerSentence(
      paymentFunding(payment),
      payment.organization?.name ?? null,
    ),
    refunds: refunds.map((r) => ({
      id: r.id,
      amountPaise: Number(r.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      status: r.status,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      failureNotice: r.status === "FAILED" ? REFUND_FAILED_NOTICE : null,
      gatewayRefundId: r.refundId,
    })),
    taxDocumentsAvailable: getPlatformSupplier() !== null,
    gstUnregistered: payment.gstRegime === "UNREGISTERED",
    testPayment: (await taxSaleKind(prisma, payment)) === "TEST",
    refundTimeline: presentation.timeline
      .filter((step) => step.kind)
      .map((step) => ({
        at: step.at,
        label: step.label,
        tone: TIMELINE_TONE[step.kind!],
      })),
    // The tax invoice IS the receipt when one was issued (#1365).
    receiptHref: payment.consumerInvoice
      ? null
      : receiptHref(row.presentation.payments[0]),
    invoicePdfHref: payment.consumerInvoice
      ? `/api/payments/${payment.id}/invoice/pdf`
      : null,
    creditNotes: creditNotes.map((note) => ({
      id: note.id,
      number: note.creditNoteNumber,
      issuedAt: note.issuedAt,
      href: `/api/payments/${payment.id}/credit-note/${note.id}/pdf`,
    })),
    coPays,
    creditHeldPaise: payment.creditUsages.reduce(
      (sum, usage) => sum + Number(usage.amountPaise),
      0,
    ),
    gatewayOrderMinted:
      row.presentation.payments[0].gatewayOrderMinted !== false,
  });
}
