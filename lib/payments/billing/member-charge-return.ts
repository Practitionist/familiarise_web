/**
 * What a member gets back of an extra charge of theirs: money they paid is owed back on that payment, and what they
 * have not paid is no longer asked. A base their unpaid charge had moved to the organisation comes back off it.
 */
import type { OverageChargeStatus } from "@prisma/client";

import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { warnChargesStillBilled } from "@/lib/payments/billing/overage-accrual-void";
import {
  type InvoicedPart,
  releaseOverageHeldParentEarnings,
  returnRestoredBase,
} from "@/lib/payments/billing/overage-base-carve";
import { tombstonePriorIntent } from "@/lib/payments/operations/prior-intent-tombstone";
import { mintInvoiceRefundCreditNote } from "@/lib/payments/operations/refund";
import { EXTRA_NEVER_HELD_REFUND_REASON } from "@/lib/payments/operations/refund-cause";
import {
  type RefundOwedMarker,
  stampOwedOrHeld,
} from "@/lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { formatCurrencyAmount } from "@/utils/formatting";

/** The refund owed on a member's extra payment: all that is left of it, or only the `part` of sessions never held. */
export function overageCreditBackOwed(
  parentPaymentId: string,
  sidePaymentId: string,
  reason: string,
  part?: { id: string; paise: number },
): RefundOwedMarker {
  const key = `overage-credit-back:${parentPaymentId}:${sidePaymentId}`;
  return {
    paymentId: sidePaymentId,
    amountPaise: part?.paise ?? null,
    key: part ? `${key}:${part.id}` : key,
    reason,
    attempts: 0,
  };
}

/** The part of a charge whose sessions were never held; `overageEventId` is the reversed event that records it. */
export interface RemovedPart {
  overageEventId: string;
  whole: boolean;
  basePaise: number;
  surchargePaise: number;
  marginalPaise: number;
}

/** Returns to the member the removed part of a charge of theirs, as it stood before (`charge`). */
export async function returnMemberCharge(
  tx: Tx,
  parentPaymentId: string,
  charge: {
    id: string;
    basePaise: number;
    marginalPaise: number;
    chargeStatus: OverageChargeStatus;
    paymentId: string | null;
  },
  removed: RemovedPart,
): Promise<void> {
  const { paymentId } = charge;
  // One already refunded by hand has nothing left to return.
  if (!paymentId || charge.chargeStatus === "REVERSED") return;
  if (charge.chargeStatus === "CHARGED") {
    const { amountPaise, ...balance } = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
    });
    // A refund made by hand counts, so what stays with us is what the sessions still charged cost.
    const paise = Math.min(
      removed.marginalPaise,
      refundableBalancePaise(amountPaise, balance) -
        (charge.marginalPaise - removed.marginalPaise),
    );
    if (paise <= 0) return;
    await stampOwedOrHeld(
      tx,
      overageCreditBackOwed(
        parentPaymentId,
        paymentId,
        EXTRA_NEVER_HELD_REFUND_REASON,
        removed.whole ? undefined : { id: removed.overageEventId, paise },
      ),
    );
    return;
  }
  if (charge.chargeStatus === "FAILED") {
    await returnRestoredBase(tx, charge, {
      partPaise: removed.whole ? null : removed.basePaise,
      removal: removed.overageEventId,
      credit: (billed) =>
        creditInvoicedBase(tx, parentPaymentId, removed, billed),
    });
  }
  if (!removed.whole) {
    await lowerUnpaidCharge(tx, parentPaymentId, paymentId, removed);
  }
  await releaseOverageHeldParentEarnings(tx, parentPaymentId);
  await tellMember(tx, paymentId, charge, removed);
}

/** Credits a base on the issued invoice that bills it, and answers how much the note took; what it could not take is named for a person. */
async function creditInvoicedBase(
  tx: Tx,
  parentPaymentId: string,
  { overageEventId }: RemovedPart,
  { invoiceId, supplyPaymentId, paise }: InvoicedPart,
): Promise<number> {
  const { totalPaise = 0, outcome } = await mintInvoiceRefundCreditNote(tx, {
    invoiceId,
    overageEventId,
    supplyPaymentId,
    untaxedPaise: paise,
    reason: "Session past the limit, never held before its plan closed",
  });
  if (totalPaise < paise && outcome !== "FULLY_CREDITED") {
    await warnChargesStillBilled(tx, parentPaymentId, [
      { paymentId: supplyPaymentId, invoiceId, paise: paise - totalPaise },
    ]);
  }
  return totalPaise;
}

/** Takes the removed part off the payment the member still has to make. An open order asks the old amount, so it is replaced: money that arrives on it goes back whole. */
async function lowerUnpaidCharge(
  tx: Tx,
  parentPaymentId: string,
  paymentId: string,
  { overageEventId, basePaise, surchargePaise, marginalPaise }: RemovedPart,
): Promise<void> {
  const before = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      userId: true,
      paymentIntent: true,
      gatewayPaymentId: true,
      amountPaise: true,
      originalAmountPaise: true,
      taxAmountPaise: true,
      paymentGateway: true,
      gstRegime: true,
    },
  });
  const opened = before.paymentIntent.startsWith("order_");
  const sourceRef = `overage:${parentPaymentId}:${overageEventId}`;
  const pricePaise = basePaise + surchargePaise;
  const { count } = await tx.payment.updateMany({
    where: {
      id: paymentId,
      paymentIntent: before.paymentIntent,
      gatewayPaymentId: before.gatewayPaymentId,
      paymentStatus: { in: ["PENDING", "FAILED"] },
    },
    data: {
      amountPaise: { decrement: marginalPaise },
      originalAmountPaise: { decrement: pricePaise },
      taxAmountPaise: { decrement: marginalPaise - pricePaise },
      ...(opened && { paymentIntent: sourceRef, gatewayPaymentId: null }),
    },
  });
  if (count !== 1) {
    throw new Error(
      `Payment ${paymentId} changed while its charge was lowered`,
    );
  }
  if (!opened) {
    await tx.paymentLeg.update({
      where: { paymentId_source: { paymentId, source: "CARD" } },
      data: { amountPaise: { decrement: marginalPaise } },
    });
    return;
  }
  await tombstonePriorIntent(tx, before, "part of the charge was cancelled");
  await tx.paymentLeg.create({
    data: {
      paymentId,
      source: "CARD",
      amountPaise: before.amountPaise - marginalPaise,
      sourceRef,
    },
  });
}

/** Tells the member that the charge they had not paid is cancelled, or lower. */
async function tellMember(
  tx: Tx,
  paymentId: string,
  charge: { id: string; marginalPaise: number },
  removed: RemovedPart,
): Promise<void> {
  const { userId } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { userId: true },
  });
  const rupees = (paise: number) =>
    formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);
  const cancelled = rupees(removed.marginalPaise);
  const left = rupees(charge.marginalPaise - removed.marginalPaise);
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
    recipients: [userId],
    payload: {
      title: removed.whole
        ? `You no longer need to pay ${cancelled}`
        : `Your extra charge is now ${left}`,
      content: `Your mentorship is over, and a session past your programme's limit was never held. Its charge of ${cancelled} is cancelled. ${
        removed.whole ? "" : `You still owe ${left} for the session that was. `
      }If a payment for the old amount still arrives, we return it.`,
      linkUrl: `${getAppUrl()}/dashboard/overage`,
    },
    dedupeKey: `overage-never-held:${removed.overageEventId}`,
    entityRef: `overage:${charge.id}`,
  });
}
