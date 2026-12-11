import { RefundStatus, type Prisma } from "@prisma/client";
import { refundMetadataSchema } from "@/schemas/refund-metadata";

import { isFreeCreditIntent } from "@/lib/payments/funding-rail";

/**
 * Refund-aware entitlement, shared across access-control paths (#689).
 *
 * `PaymentStatus` has no REFUNDED value — a refunded payment stays SUCCEEDED and
 * the money movement lives only in `Refund` rows. So a `paymentStatus: SUCCEEDED`
 * filter alone still matches a fully-refunded buyer; every access check that
 * grants entitlement off a SUCCEEDED payment must net the refunds too.
 */

type RefundLike = { amountPaise: number; status: RefundStatus };

/**
 * Paise already reversed on a payment. A refund counts once it's SUCCEEDED or
 * in-flight (PENDING); FAILED/CANCELLED never moved money. Mirrors the
 * refundable computation in `lib/payments/operations/refund.ts`.
 */
export function refundedPaise(refunds: RefundLike[]): number {
  return refunds
    .filter(
      (r) =>
        r.status === RefundStatus.SUCCEEDED ||
        r.status === RefundStatus.PENDING,
    )
    .reduce((acc, r) => acc + r.amountPaise, 0);
}

/**
 * True while a SUCCEEDED payment is still a live entitlement. A full refund
 * (refunds cover the whole amount) made the buyer whole, so access is revoked;
 * a partial refund keeps access (net-positive purchase). Chargeback-driven
 * revocation (disputes LOST/CHARGE_REFUNDED) is deferred.
 */
export function isPaymentEntitled(payment: {
  amountPaise: number;
  refunds: RefundLike[];
}): boolean {
  return refundedPaise(payment.refunds) < payment.amountPaise;
}

/** A refund that moved or is moving value back; FAILED/CANCELLED never did. */
function isLiveRefund(refund: RefundLike): boolean {
  return (
    refund.status === RefundStatus.SUCCEEDED ||
    refund.status === RefundStatus.PENDING
  );
}

/** The metadata `restoreSessionCredits` stamps on a ₹0 stage that leaves credit consumed; the last stage is marked whole. */
const refundSourceSchema = refundMetadataSchema.pick({ source: true });

/** True for an ops return of some sessions' credit: a partial, never a whole restoration. */
export function isPartialCreditReturn(metadata: unknown): boolean {
  const parsed = refundSourceSchema.safeParse(metadata);
  return parsed.success && parsed.data.source === "free-credit-partial";
}

/** A refund with the metadata that tells a partial credit return from a whole one. */
type RefundWithMetadata = RefundLike & { metadata: Prisma.JsonValue | null };

/**
 * True when the buyer was refunded out of a purchase: some payment bought the
 * booking and none of them is still entitled. Cash revokes once refunds cover
 * the amount; a credit-funded payment (amount 0) revokes on a live whole
 * credit restoration, never on a partial session-credit return. A free booking
 * (no payment, or a zero-amount non-credit row) was never bought, so it is
 * never revoked. Who funded the payment does not matter.
 */
export function isFullyRefundedPurchase(
  payments: readonly {
    amountPaise: number;
    paymentIntent: string;
    refunds: RefundWithMetadata[];
  }[],
): boolean {
  const bought = payments.filter(
    (payment) =>
      payment.amountPaise > 0 || isFreeCreditIntent(payment.paymentIntent),
  );
  return (
    bought.length > 0 &&
    bought.every((payment) =>
      payment.amountPaise > 0
        ? !isPaymentEntitled(payment)
        : payment.refunds.some(
            (refund) =>
              isLiveRefund(refund) && !isPartialCreditReturn(refund.metadata),
          ),
    )
  );
}
