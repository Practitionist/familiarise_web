/**
 * Our team lets a member off an extra charge they have not paid. Nobody is asked for it again: the platform bears its
 * part of the price, a base it had put back on the organisation comes off it, and money that still arrives is returned.
 */
import {
  releaseOverageHeldParentEarnings,
  restoredBaseWasRefunded,
} from "@/lib/payments/billing/overage-base-carve";
import {
  transitionOverage,
  WAIVED,
  WAIVED_AFTER_REFUND,
} from "@/lib/payments/billing/overage-transitions";
import { tellNothingToPay } from "@/lib/payments/billing/member-charge-return";
import { takeWaivedBaseOff } from "@/lib/payments/webhooks/overage-handlers";
import type { Tx } from "@/lib/prisma";

/** False when the charge was paid, closed or changed since it was read. */
export async function waiveMemberCharge(
  tx: Tx,
  charge: { id: string; marginalPaise: number },
): Promise<boolean> {
  const { payment, chargeStatus } = await tx.overageEvent.findUniqueOrThrow({
    where: { id: charge.id },
    select: {
      chargeStatus: true,
      payment: {
        select: {
          id: true,
          organizationId: true,
          paymentIntent: true,
          parentPaymentId: true,
        },
      },
    },
  });
  if (!payment?.parentPaymentId) return false;
  const isBaseBack = chargeStatus === "FAILED";
  // Refunds may have returned the base to the organisation already, so none of it is left to take off.
  const isUsedUp =
    isBaseBack &&
    (await restoredBaseWasRefunded(tx, { overageEventId: charge.id }));
  const moved = await transitionOverage(
    tx,
    {
      id: charge.id,
      overageBehavior: "CHARGE_MEMBER",
      marginalPaise: charge.marginalPaise,
    },
    "REVERSED",
    {
      reversedAt: new Date(),
      chargeFailureReason: isUsedUp ? WAIVED_AFTER_REFUND : WAIVED,
    },
    { fromIn: [isBaseBack ? "FAILED" : "PENDING"] },
  );
  if (moved === 0) return false;
  if (isBaseBack && !isUsedUp) await takeWaivedBaseOff(tx, payment);
  await releaseOverageHeldParentEarnings(tx, payment.parentPaymentId);
  await tellNothingToPay(tx, { ...charge, paymentId: payment.id }, "WAIVED");
  return true;
}
