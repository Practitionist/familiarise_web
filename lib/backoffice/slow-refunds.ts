/** Refunds Razorpay took and has not finished: over 7 working days on their way, or in a status we don't know. */
import { PaymentGateway, type Prisma, RefundStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { LAUNCH_TIMEZONE } from "@/lib/scheduling/weeklyUtcOffset";
import { PLAN_TITLE_SELECT, planTitle } from "@/lib/support/case-read";
import { formatDateLabel } from "@/lib/time/display";
import { workingDaysBefore } from "@/lib/time/working-days";
import { refundMetadataSchema } from "@/schemas/refund-metadata";
import { formatCurrencyAmount } from "@/utils/formatting";

/** Razorpay promises a refund within 5 to 7 working days. */
export const SLOW_REFUND_WORKING_DAYS = 7;

export const slowRefundWhere = (now: Date) =>
  ({
    status: RefundStatus.PENDING,
    paymentGateway: PaymentGateway.RAZORPAY,
    OR: [
      { createdAt: { lte: workingDaysBefore(now, SLOW_REFUND_WORKING_DAYS) } },
      { metadata: { path: ["unknownStatus"], string_starts_with: "" } },
    ],
  }) satisfies Prisma.RefundWhereInput;

const FACTS = refundMetadataSchema.pick({
  unknownStatus: true,
  bankReference: true,
});

/** What Razorpay needs to find a refund: its payment, its own number and the bank's, when known. */
export function refundTicketDetails(refund: {
  refundId: string;
  metadata: Prisma.JsonValue;
  payment: { gatewayPaymentId: string | null; paymentIntent: string };
}): string {
  const facts = FACTS.safeParse(refund.metadata ?? {}).data;
  return [
    refund.payment.gatewayPaymentId
      ? `Payment ${refund.payment.gatewayPaymentId}`
      : `Order ${refund.payment.paymentIntent}`,
    refund.refundId.startsWith("pending_")
      ? "no refund number yet"
      : `refund ${refund.refundId}`,
    ...(facts?.bankReference ? [`bank reference ${facts.bankReference}`] : []),
  ].join(", ");
}

/** Why a slow refund is listed. */
export function slowRefundReason(refund: {
  createdAt: Date;
  metadata: Prisma.JsonValue;
}): string {
  const word = FACTS.safeParse(refund.metadata ?? {}).data?.unknownStatus;
  return word
    ? `has a status we don’t know: Razorpay calls it “${word}”`
    : `has been on its way at Razorpay since ${formatDateLabel(refund.createdAt, { zone: LAUNCH_TIMEZONE })}, over ${SLOW_REFUND_WORKING_DAYS} working days`;
}

/** One item for a person per slow refund, until Razorpay finishes it. */
export async function readSlowRefundItems(now = new Date()) {
  const rows = await prisma.refund.findMany({
    relationLoadStrategy: "join",
    where: slowRefundWhere(now),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      refundId: true,
      amountPaise: true,
      createdAt: true,
      metadata: true,
      paymentId: true,
      payment: {
        select: {
          gatewayPaymentId: true,
          paymentIntent: true,
          user: { select: { name: true } },
          appointment: { select: PLAN_TITLE_SELECT },
        },
      },
    },
  });
  return rows.map((row) => {
    const { user, appointment } = row.payment;
    const amount = formatCurrencyAmount(Number(row.amountPaise), "INR");
    const booking = appointment ? planTitle(appointment) : "a purchase";
    return {
      id: `slow-refund:${row.id}`,
      message: `${user?.name ?? "A buyer"}’s refund of ${amount} for ${booking} ${slowRefundReason(row)}. Open a ticket with Razorpay with the numbers below. Don’t pay it by bank meanwhile, or they could be paid twice.`,
      details: refundTicketDetails(row),
      createdAt: row.createdAt,
      paymentId: row.paymentId,
      occurrenceId: null,
      unitPaise: null,
      kind: "slow-refund" as const,
      caseId: null,
      creditPlan: false,
    };
  });
}
