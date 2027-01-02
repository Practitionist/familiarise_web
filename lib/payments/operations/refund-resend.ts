/**
 * Sends a reserved refund again once the gateway provably never took it: the same request under the same
 * `X-Refund-Idempotency` key, so the gateway holds one refund however often it is sent.
 */
import { Prisma, RefundStatus, PaymentStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { createRefund } from "@/lib/payments";
import { readRazorpayOrderHolding } from "@/lib/payments/core/razorpay";
import {
  isDefinitiveRefundRefusal,
  RefundError,
  type RefundResult,
} from "@/lib/payments/core/types";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { refundMetadataSchema } from "@/schemas/refund-metadata";
import { reservedRefundRequest } from "./refund-request";

export type ReservedRefund = {
  id: string;
  refundId: string;
  amountPaise: number;
  reason: string | null;
  metadata: Prisma.JsonValue;
  lastReconciledAt: Date | null;
  payment: {
    id: string;
    paymentIntent: string;
    gatewayPaymentId: string | null;
  };
};

export type ResendOutcome =
  | { kind: "sent"; refund: RefundResult }
  /** Nothing was sent, or the gateway is still working on an earlier request. */
  | { kind: "waits" }
  /** The gateway refused the request; the row stays PENDING because a refusal can also mean the key was seen before. */
  | { kind: "refused"; reason: string };

/**
 * Claims the row for one send by CAS on its status, placeholder id and polling stamp. A live dispute, or a balance
 * the bank has taken since, refuses it as the refund door would.
 */
function claimResend(
  refund: ReservedRefund,
  reservedAfter: Date,
): Promise<boolean> {
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const payment = await tx.payment.findUnique({
          where: { id: refund.payment.id },
          select: {
            amountPaise: true,
            paymentStatus: true,
            disputes: REFUNDABLE_BALANCE_SELECT.disputes,
            refunds: {
              where: { id: { not: refund.id } },
              select: REFUNDABLE_BALANCE_SELECT.refunds.select,
            },
          },
        });
        if (
          payment?.paymentStatus !== PaymentStatus.SUCCEEDED ||
          payment.disputes.some(
            (d) => !DISPUTE_INACTIVE_FOR_GATING.includes(d.status),
          ) ||
          refundableBalancePaise(payment.amountPaise, payment) <
            refund.amountPaise
        ) {
          return false;
        }
        const claim = await tx.refund.updateMany({
          where: {
            id: refund.id,
            status: RefundStatus.PENDING,
            refundId: refund.refundId,
            createdAt: { gt: reservedAfter },
            lastReconciledAt: refund.lastReconciledAt,
          },
          data: { lastReconciledAt: new Date() },
        });
        return claim.count === 1;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

/**
 * The caller has read the capture's complete refund listing and found neither this reservation nor an unclaimed
 * refund of its amount, and has seen the capture under these keys. Throws when the gateway's answer is ambiguous.
 */
export async function resendReservedRefund(
  refund: ReservedRefund,
  { reservedAfter }: { reservedAfter: Date },
): Promise<ResendOutcome> {
  const { paymentIntent, gatewayPaymentId } = refund.payment;
  if (!gatewayPaymentId) return { kind: "waits" };
  // A resend goes to the stored capture, and only while its order still lists it as captured in INR.
  if (paymentIntent !== gatewayPaymentId) {
    const holding = await readRazorpayOrderHolding(
      paymentIntent,
      undefined,
      gatewayPaymentId,
    );
    if (holding.kind !== "captured" || holding.paymentId !== gatewayPaymentId) {
      return { kind: "waits" };
    }
  }
  if (!(await claimResend(refund, reservedAfter))) return { kind: "waits" };
  const stored = refundMetadataSchema
    .pick({ gatewayReceipt: true, speedRequested: true })
    .safeParse(refund.metadata ?? {});
  try {
    return {
      kind: "sent",
      refund: await createRefund({
        paymentIntentId: gatewayPaymentId,
        ...reservedRefundRequest({
          ...refund,
          gatewayReceipt: stored.data?.gatewayReceipt,
          speedRequested: stored.data?.speedRequested ?? undefined,
        }),
        failureReportedByCaller: true,
      }),
    };
  } catch (error) {
    if (!(error instanceof RefundError)) throw error;
    if (error.code === "REFUND_IN_FLIGHT") return { kind: "waits" };
    if (
      isDefinitiveRefundRefusal(error) ||
      error.code === "REFUND_IDEMPOTENCY_KEY_REUSED"
    ) {
      return { kind: "refused", reason: error.message };
    }
    throw error;
  }
}
