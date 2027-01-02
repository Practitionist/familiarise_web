/**
 * What a member gets back of an extra charge of theirs: money they paid is owed back on that payment, and what they
 * have not paid is no longer asked. A base their unpaid charge had moved to the organisation comes back off it.
 */
import type { OverageChargeStatus, Prisma } from "@prisma/client";

import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { CREDIT_BACK_PREFIX } from "@/lib/payments/billing/member-paid-record";
import { warnChargesStillBilled } from "@/lib/payments/billing/overage-accrual-void";
import {
  type RemovedPart,
  splitCharge,
  splitChargeSelect,
} from "@/lib/payments/billing/charge-split";
import {
  type InvoicedPart,
  refundedPartPaise,
  releaseOverageHeldParentEarnings,
  returnRestoredBase,
} from "@/lib/payments/billing/overage-base-carve";
import { WRITTEN_OFF } from "@/lib/payments/billing/overage-transitions";
import { tombstonePriorIntent } from "@/lib/payments/operations/prior-intent-tombstone";
import { mintInvoiceRefundCreditNote } from "@/lib/payments/operations/refund";
import {
  EXTRA_NEVER_HELD_REFUND_REASON,
  EXTRA_SHARE_REFUND_REASON,
} from "@/lib/payments/operations/refund-cause";
import {
  type RefundOwedMarker,
  stampOwedOrHeld,
  stampRefundOwed,
} from "@/lib/payments/operations/refund-owed";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { prorate } from "@/lib/payments/utils/money";
import {
  MEMBER_BALANCE_SELECT,
  MEMBER_CHARGE_SELECT,
  memberBalance,
  memberCharge,
  type MemberPart,
  memberPartOf,
} from "@/lib/payments/billing/paid-by-member";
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
  const key = `${CREDIT_BACK_PREFIX}${parentPaymentId}:${sidePaymentId}`;
  return {
    paymentId: sidePaymentId,
    amountPaise: part?.paise ?? null,
    key: part ? `${key}:${part.id}` : key,
    reason,
    attempts: 0,
  };
}

/**
 * Owes a member's payment the refund. Two sessions given back before the first refund went out are one refund of both;
 * a refund of another kind that is still owed on it is left to go first, and a person sends the rest.
 */
export async function oweCreditBack(
  tx: Tx,
  marker: RefundOwedMarker,
): Promise<void> {
  if (await stampRefundOwed(tx, marker)) return;
  // A refund that reserves the standing one is waited for, so what it sends is never owed again.
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${marker.paymentId}::uuid FOR UPDATE`;
  const { refundOwedKey: key, refundOwedPaise: paise } =
    await tx.payment.findUniqueOrThrow({
      where: { id: marker.paymentId },
      select: { refundOwedKey: true, refundOwedPaise: true },
    });
  const unsent =
    key?.startsWith(CREDIT_BACK_PREFIX) &&
    (await tx.refund.count({ where: { dedupeKey: key } })) === 0;
  if (!key || !unsent) {
    await stampOwedOrHeld(tx, marker);
    return;
  }
  // The standing one already owes all that is left.
  if (paise === null) return;
  const { count } = await tx.payment.updateMany({
    where: { id: marker.paymentId, refundOwedKey: key, refundOwedPaise: paise },
    data: {
      refundOwedKey: marker.key,
      refundOwedPaise:
        marker.amountPaise === null ? null : Number(paise) + marker.amountPaise,
      refundOwedReason: marker.reason,
      refundOwedAttempts: 0,
      refundOwedNextAt: null,
    },
  });
  if (count !== 1) {
    throw new Error(
      `Payment ${marker.paymentId} changed while it was owed more`,
    );
  }
}

/** Why a part of the member's charge is given back: its session was never held, or their booking was refunded. */
type Cause = "NEVER_HELD" | "REFUNDED";
const WHY: Record<Cause | "WAIVED", string> = {
  NEVER_HELD: "A session past your programme's limit was given back.",
  REFUNDED: "Your booking was refunded, and your extra charge for it follows.",
  WAIVED:
    "Our team cancelled your extra charge for a session past your programme's limit.",
};
const REFUND_REASON: Record<Cause, string> = {
  NEVER_HELD: EXTRA_NEVER_HELD_REFUND_REASON,
  REFUNDED: EXTRA_SHARE_REFUND_REASON,
};

/** Returns to the member the removed part of a charge of theirs, as it stood before (`charge`), and answers the money owed back. */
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
  cause: Cause,
  opts: {
    /** No refund of the booking brings back a base its organisation bears. */
    bookingPaidNothing?: boolean;
    /** The money to return, when a person named it. */
    paise?: number;
  } = {},
): Promise<number> {
  const { paymentId } = charge;
  // One already refunded by hand has nothing left to return.
  if (!paymentId || charge.chargeStatus === "REVERSED") return 0;
  if (charge.chargeStatus === "CHARGED") {
    const { refundablePaise, goodwillPaise } = memberBalance(
      await tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: { amountPaise: true, ...MEMBER_BALANCE_SELECT },
      }),
    );
    // A refund made by hand counts, unless it is goodwill, so what stays with us is what the sessions still charged cost.
    const paise =
      opts.paise ??
      Math.min(
        removed.marginalPaise,
        refundablePaise,
        refundablePaise +
          goodwillPaise -
          (charge.marginalPaise - removed.marginalPaise),
      );
    if (paise <= 0) return 0;
    await oweCreditBack(
      tx,
      overageCreditBackOwed(
        parentPaymentId,
        paymentId,
        REFUND_REASON[cause],
        removed.whole ? undefined : { id: removed.overageEventId, paise },
      ),
    );
    return paise;
  }
  // A refund of the booking has already returned its share of a base the organisation bears.
  if (
    charge.chargeStatus === "FAILED" &&
    (cause === "NEVER_HELD" || opts.bookingPaidNothing)
  ) {
    await returnRestoredBase(tx, charge, {
      partPaise: removed.basePaise,
      removal: removed.overageEventId,
      credit: (billed) =>
        creditInvoicedBase(tx, parentPaymentId, removed, billed),
    });
  }
  if (!removed.whole) {
    await lowerUnpaidCharge(tx, parentPaymentId, paymentId, removed);
  }
  await releaseOverageHeldParentEarnings(tx, parentPaymentId);
  await tellMember(tx, paymentId, charge, { ...removed, cause });
  return 0;
}

/**
 * Gives back part of what a member pays for a booking they pay whole: `part` of `of` paise of its price, or `paise` of
 * their own money. One paid goes back to their card; one not paid is cancelled, or lower, and they are told. Answers the
 * price that went back, the money owed to them and what they no longer owe.
 */
export async function returnWholeCharges(
  tx: Tx,
  parentPaymentId: string,
  share: { part: number; of: number; paise?: number },
): Promise<{ pricePaise: number; paise: number; cancelledPaise: number }> {
  const charges = await tx.overageEvent.findMany({
    where: ownCharges(parentPaymentId),
    orderBy: { id: "asc" },
    select: splitChargeSelect,
  });
  const back = { pricePaise: 0, paise: 0, cancelledPaise: 0 };
  const shareOf = (paise: number) =>
    refundedPartPaise(paise, {
      beforePaise: share.of,
      afterPaise: share.of - share.part,
    });
  for (const charge of charges) {
    let partOf: Parameters<typeof splitCharge>[2] = shareOf;
    if (share.part >= share.of) partOf = null;
    else if (share.paise !== undefined) {
      partOf = {
        paise: prorate(charge.marginalPaise, share.part, share.of),
      };
    }
    const removed = await splitCharge(
      tx,
      charge,
      partOf,
      true,
      charge.chargeStatus === "CHARGED" ? undefined : WRITTEN_OFF,
    );
    back.pricePaise += removed.basePaise;
    if (charge.chargeStatus !== "CHARGED") {
      back.cancelledPaise += removed.marginalPaise;
    }
    back.paise += await returnMemberCharge(
      tx,
      parentPaymentId,
      charge,
      removed,
      "REFUNDED",
      { bookingPaidNothing: true, paise: share.paise },
    );
  }
  return back;
}

/**
 * A refund of part of a booking gives back the same share of each extra charge its member pays, whatever was paid of
 * it so far.
 */
export async function returnMemberShares(
  tx: Tx,
  parentPaymentId: string,
  refund: { beforePaise: number; afterPaise: number },
): Promise<void> {
  if (refund.afterPaise >= refund.beforePaise) return;
  const charges = await tx.overageEvent.findMany({
    where: ownCharges(parentPaymentId),
    orderBy: { id: "asc" },
    select: splitChargeSelect,
  });
  const shareOf = (paise: number) => refundedPartPaise(paise, refund);
  for (const charge of charges) {
    if (shareOf(charge.marginalPaise) <= 0) continue;
    const removed = await splitCharge(tx, charge, shareOf, true);
    await returnMemberCharge(tx, parentPaymentId, charge, removed, "REFUNDED");
  }
}

type ShownPart = Pick<MemberPart, "refundPaise" | "cancelledPaise">;

/**
 * What a cancel gives a member back beside its quoted refund: a mentorship's quote names it, and any other booking
 * gives back the refund's share of each charge.
 */
export async function quoteMemberPart(
  tx: Pick<Tx, "overageEvent">,
  booking: { mentorshipId: string | null; organizationId: string | null },
  payment: {
    id: string;
    refundablePaise: number;
    goodwillPaise: number;
  } | null,
  quote: { refundPaise: number; member: ShownPart },
): Promise<ShownPart> {
  if (booking.mentorshipId || !booking.organizationId || !payment) {
    return quote.member;
  }
  const beforePaise = payment.refundablePaise + payment.goodwillPaise;
  return quoteMemberShares(tx, payment.id, {
    beforePaise,
    afterPaise: beforePaise - quote.refundPaise,
  });
}

/** What {@link returnMemberShares}, or the refund of everything, would give back of the member's charges, writing nothing. */
export const quoteMemberShares = (
  tx: Pick<Tx, "overageEvent">,
  parentPaymentId: string,
  refund: BookingBalance,
): Promise<MemberPart> =>
  quoteSeatShares(tx, new Map([[parentPaymentId, refund]]));

/** A booking's balance before a refund and after it. */
interface BookingBalance {
  beforePaise: number;
  afterPaise: number;
}

/** {@link quoteMemberShares} of every booking of an event together, by the payment of each. */
export async function quoteSeatShares(
  tx: Pick<Tx, "overageEvent">,
  refunds: ReadonlyMap<string, BookingBalance>,
): Promise<MemberPart> {
  const all: MemberPart = { refundPaise: 0, cancelledPaise: 0, returns: [] };
  const paymentIds = [...refunds].flatMap(([id, refund]) =>
    refund.afterPaise < refund.beforePaise ? [id] : [],
  );
  if (paymentIds.length === 0) return all;
  const charges = await tx.overageEvent.findMany({
    relationLoadStrategy: "join",
    where: {
      ...STANDING_CHARGE,
      bookingUtilization: { paymentId: { in: paymentIds } },
    },
    select: {
      ...MEMBER_CHARGE_SELECT,
      bookingUtilization: { select: { paymentId: true } },
    },
  });
  for (const charge of charges) {
    const refund = refunds.get(charge.bookingUtilization.paymentId);
    if (!refund) continue;
    const part = memberPartOf([memberCharge(charge)], refund);
    all.refundPaise += part.refundPaise;
    all.cancelledPaise += part.cancelledPaise;
    all.returns.push(...part.returns);
  }
  return all;
}

/** Those of a booking's payments whose member paid for a session past the limit, so that a refund can give money back beside them. */
export async function paymentsWithPaidCharges(
  tx: Pick<Tx, "overageEvent">,
  payments: readonly { id: string; organizationId: string | null }[],
): Promise<ReadonlySet<string>> {
  const ids = payments.flatMap((p) => (p.organizationId ? [p.id] : []));
  if (ids.length === 0) return new Set();
  const charges = await tx.overageEvent.findMany({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: "CHARGED",
      bookingUtilization: { paymentId: { in: ids } },
    },
    select: { bookingUtilization: { select: { paymentId: true } } },
  });
  return new Set(charges.map((c) => c.bookingUtilization.paymentId));
}

const STANDING_CHARGE = {
  overageBehavior: "CHARGE_MEMBER",
  chargeStatus: { in: ["PENDING", "FAILED", "CHARGED"] },
} satisfies Prisma.OverageEventWhereInput;

/** A member's charges that still stand on a booking, paid or not. */
const ownCharges = (parentPaymentId: string) =>
  ({
    ...STANDING_CHARGE,
    bookingUtilization: { paymentId: parentPaymentId },
  }) satisfies Prisma.OverageEventWhereInput;

/** The charges a booking's member has not paid, which its refund in full cancels: read before it, told after it. */
export const unpaidMemberCharges = (tx: Tx, parentPaymentId: string) =>
  tx.overageEvent.findMany({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: ["PENDING", "FAILED"] },
      bookingUtilization: { paymentId: parentPaymentId },
    },
    select: { id: true, marginalPaise: true, paymentId: true },
  });

export async function tellChargesCancelled(
  tx: Tx,
  charges: Awaited<ReturnType<typeof unpaidMemberCharges>>,
): Promise<void> {
  for (const charge of charges) await tellNothingToPay(tx, charge, "REFUNDED");
}

/** Tells the member that a charge they had not paid is no longer asked, once. */
export async function tellNothingToPay(
  tx: Tx,
  {
    paymentId,
    ...charge
  }: Awaited<ReturnType<typeof unpaidMemberCharges>>[number],
  cause: keyof typeof WHY,
): Promise<void> {
  if (!paymentId) return;
  await tellMember(tx, paymentId, charge, {
    overageEventId: charge.id,
    marginalPaise: charge.marginalPaise,
    whole: true,
    cause,
  });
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
    reason: "Session past the limit, given back by its plan",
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
      paymentMethod: true,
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
  removed: Pick<RemovedPart, "overageEventId" | "marginalPaise" | "whole"> & {
    cause: keyof typeof WHY;
  },
): Promise<void> {
  const { userId } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { userId: true },
  });
  const rupees = (paise: number) =>
    formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);
  const cancelled = rupees(removed.marginalPaise);
  const left = rupees(charge.marginalPaise - removed.marginalPaise);
  const why =
    removed.cause === "REFUNDED" && !removed.whole
      ? "Your booking was refunded in part, and your extra charge for it follows."
      : WHY[removed.cause];
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
    recipients: [userId],
    payload: {
      title: removed.whole
        ? `You no longer need to pay ${cancelled}`
        : `Your extra charge is now ${left}`,
      content: [
        why,
        `${cancelled} of it is cancelled.`,
        removed.whole ? null : `You still owe ${left}.`,
        "If a payment for the old amount still arrives, we return it.",
      ]
        .filter(Boolean)
        .join(" "),
      linkUrl: `${getAppUrl()}/dashboard/overage`,
    },
    dedupeKey: `overage-cancelled:${removed.overageEventId}`,
    entityRef: `overage:${charge.id}`,
  });
}
