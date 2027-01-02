/**
 * The one refund of a booking its member paid whole, so its own payment is ₹0: the same share of the member's charge,
 * of the shares and the GST, and of the organisation's limit goes back, on a ₹0 refund row that records how much of
 * the price it was. It runs once per key, and never on a payment above ₹0: the row is read again under its lock.
 */
import { Prisma, RefundStatus, type RefundPurpose } from "@prisma/client";

import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { usesKept } from "@/lib/payments/billing/kept-sessions";
import { returnWholeCharges } from "@/lib/payments/billing/member-charge-return";
import { CREDIT_BACK_PREFIX } from "@/lib/payments/billing/member-paid-record";
import {
  memberPartOfPrice,
  priceOfMemberPaise,
  type PaidByMember,
  readPaidByMember,
} from "@/lib/payments/billing/paid-by-member";
import { settleInvoicesCreditedFor } from "@/lib/payments/billing/org-invoice-settlement";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { newId } from "@/lib/ids/new-id";
import prisma, { type Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { goHref } from "@/lib/dashboard/go";
import { BOOKING_OVER } from "./refund-cause";
import {
  SESSION_ALREADY_REFUNDED_MESSAGE,
  sessionKeyAlreadyReturned,
} from "@/lib/booking/session-number-refunds";
import type { HandSettledOwed } from "@/schemas/refund-metadata";
import { assertWithinClearedCash } from "./cleared-member-cash";
import { takeSharesPaidByMember } from "./goodwill-cost";
import {
  findDedupedRefund,
  isDedupeKeyConflict,
  RefundValidationError,
} from "./refund";
import { goodwillOwedKey } from "./owed-refund-failure";
import {
  awaitsDisputeFigure,
  claimOwedMarker,
  clearOwedMarkerSettledBy,
  type OwedMarkerInput,
  settlesOwed,
  stampOwedOrHeld,
} from "./refund-owed";
import { paysTopUpsTx } from "./top-up-attribution";
import {
  type SeatDecision,
  type SeatPolicy,
  seatIntentOf,
  settleRefundSeatTx,
} from "./refund-seat";

export type MemberPaidRefundInput = {
  paymentId: string;
  /** Of the price for a door, of the member's own money for a person (`settlesOwedByHand` or goodwill); none is all that is left. */
  amountPaise?: number;
  reason: string;
  initiatedByUserId?: string | null;
  dedupeKey?: string;
  supportRecommendationId?: string;
  replayOnly?: boolean;
  assertInTx?: (tx: Tx) => Promise<void>;
  purpose?: RefundPurpose;
} & SeatPolicy &
  OwedMarkerInput;

export interface MemberPaidRefund {
  refundId: string;
  /** The money owed back to the member's card; 0 when they had not paid. */
  memberPaise: number;
  /** Pending until their own payment's refund got there. */
  status: "PENDING" | "SUCCEEDED";
  /** The owed refund it settled by hand. */
  settledOwed: HandSettledOwed | null;
  seat: SeatDecision | null;
  /** The key already had its refund, which this answers. */
  replayed?: true;
}

/** Null when the payment is not such a booking's, so the caller refunds it on its own rail. */
export async function refundPaidByMember(
  input: MemberPaidRefundInput,
): Promise<MemberPaidRefund | null> {
  const replay = await priorRefund(input);
  if (replay || input.replayOnly) return replay;
  try {
    return await withSerializableRetry(() =>
      prisma.$transaction((tx) => refundTx(tx, input), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      }),
    );
  } catch (error) {
    // The same key may have given everything back while this one waited for the payment.
    const isLostRace =
      isDedupeKeyConflict(error) || error instanceof RefundValidationError;
    const winner = isLostRace ? await priorRefund(input) : null;
    if (winner) return winner;
    throw error;
  }
}

/** The refund already made under this key. */
async function priorRefund({
  dedupeKey,
  ...request
}: MemberPaidRefundInput): Promise<MemberPaidRefund | null> {
  const prior = await findDedupedRefund(dedupeKey, request);
  return (
    prior && {
      refundId: prior.refundId,
      memberPaise: prior.amountRefundedPaise,
      status: prior.status ?? "SUCCEEDED",
      settledOwed: null,
      seat: null,
      replayed: true,
    }
  );
}

async function refundTx(
  tx: Tx,
  input: MemberPaidRefundInput,
): Promise<MemberPaidRefund | null> {
  const { paymentId } = input;
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
  await input.assertInTx?.(tx);
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      amountPaise: true,
      paymentIntent: true,
      paymentStatus: true,
      userId: true,
      paymentGateway: true,
    },
  });
  const by = (await readPaidByMember(tx, [payment])).get(paymentId);
  if (!by || payment.paymentStatus !== "SUCCEEDED") return null;
  const share = shareOf(input, by);
  if (share.money) await assertNothingWaits(tx, by);
  // A class session goes back once, whichever door names it.
  if (
    input.dedupeKey &&
    (await sessionKeyAlreadyReturned(tx, {
      paymentId,
      key: input.dedupeKey,
      amountPaise: share.part,
      drivesMarker: input.owedMarker?.key === input.dedupeKey,
    }))
  ) {
    throw new RefundValidationError(
      SESSION_ALREADY_REFUNDED_MESSAGE,
      "SESSION_ALREADY_REFUNDED",
    );
  }
  if (!share.money) {
    await assertWithinClearedCash(
      tx,
      input.owedMarker?.key,
      memberPartOfPrice(by, share.part).refundPaise,
    );
  }
  const settledOwed = await claimOwedMarker(tx, paymentId, input, {
    kind: "amount",
    handPaise: share.part,
    refundableBeforePaise: by.leftPaise,
  });
  const paysTopUps = await paysTopUpsTx(tx, paymentId, input, {
    handPaise: share.part,
    settled: settledOwed,
  });
  const row = await tx.refund.create({
    data: {
      paymentId,
      amountPaise: 0,
      reason: input.reason,
      status: RefundStatus.SUCCEEDED,
      cascadedAt: new Date(),
      // Random v4, not newId(): a unique placeholder for the gateway reference.
      refundId: `internal_${newId()}`,
      dedupeKey: input.dedupeKey ?? null,
      purpose: input.purpose ?? null,
      ...(input.supportRecommendationId && {
        supportRecommendation: {
          connect: { id: input.supportRecommendationId },
        },
      }),
      paymentGateway: payment.paymentGateway,
    },
    select: { id: true },
  });
  const settled =
    input.purpose === "GOODWILL"
      ? await oweGoodwill(tx, row.id, input, by)
      : await settlePaidByMember(tx, { ...input, refundId: row.id, by, share });
  // What was settled, so a repeat of the request answers the same.
  await tx.refund.update({
    where: { id: row.id },
    data: {
      metadata: {
        initiatedByUserId: input.initiatedByUserId ?? null,
        source: "member-paid",
        seatIntent: seatIntentOf(input),
        memberPaid: {
          pricePaise: share.part,
          sentPaise: settled.paise,
          ...(settled.cancelledPaise > 0 && {
            cancelledPaise: settled.cancelledPaise,
          }),
          ...(share.money && { askedPaise: share.money.paise }),
        },
        ...(settledOwed ? { settledOwed } : {}),
        ...(paysTopUps ? { paysTopUps } : {}),
      } satisfies Prisma.InputJsonObject,
    },
  });
  await clearOwedMarkerSettledBy(
    tx,
    paymentId,
    input.dedupeKey ? [input.dedupeKey] : [],
  );
  const seat = await settleRefundSeatTx(tx, row.id, {
    actorUserId: input.initiatedByUserId,
  });
  // Their own payment's refund names the money, not that the booking ended with it.
  if (seat?.bookingOver) await tellBookingOver(tx, row.id, payment.userId);
  return {
    refundId: row.id,
    memberPaise: settled.paise,
    status: settled.paise > 0 ? "PENDING" : "SUCCEEDED",
    settledOwed,
    seat,
  };
}

const tellBookingOver = (tx: Tx, refundId: string, userId: string) =>
  stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
    recipients: [userId],
    payload: {
      title: "Your booking was refunded in full",
      content: BOOKING_OVER,
      linkUrl: `${getAppUrl()}${goHref("client", "appointments")}`,
    },
    dedupeKey: `member-paid-over:${refundId}`,
    entityRef: `refund:${refundId}`,
  });

/** How much of the price goes back, and the money when a person named it. */
interface PriceShare {
  part: number;
  money?: { paise: number; of: number };
}

function shareOf(input: MemberPaidRefundInput, by: PaidByMember): PriceShare {
  const { amountPaise } = input;
  if (by.leftPaise <= 0) {
    throw new RefundValidationError(
      `Payment ${input.paymentId} has nothing left to give back`,
      "ALREADY_FULLY_REFUNDED",
    );
  }
  if (amountPaise === undefined) return { part: by.leftPaise };
  if (amountPaise <= 0) {
    throw new RefundValidationError(
      `Refund amount must be positive; got ${amountPaise}`,
      "INVALID_AMOUNT",
    );
  }
  const isGoodwill = input.purpose === "GOODWILL";
  if (!settlesOwed(input) && !isGoodwill) {
    return { part: Math.min(amountPaise, by.leftPaise) };
  }
  const of = memberMoney(by)?.refundablePaise ?? 0;
  if (amountPaise > of) {
    throw new RefundValidationError(
      `Refund amount ${amountPaise} exceeds the ${of} the member's payment still holds`,
      "AMOUNT_EXCEEDS_REFUNDABLE",
    );
  }
  return {
    // Goodwill is on top of the booking: none of its price goes back.
    part: isGoodwill ? 0 : priceOfMemberPaise(by, amountPaise),
    money: { paise: amountPaise, of },
  };
}

/** The member's own payment for the booking, once they paid it. */
const memberMoney = (by: PaidByMember) =>
  by.charges.find((charge) => charge.paid)?.paid;

/** Another part joins one still on its way; a refund of another kind, as goodwill is, has to go out first. No amount is sent by hand while the bank has not said what it took. */
async function assertNothingWaits(tx: Tx, by: PaidByMember): Promise<void> {
  const paymentId = memberMoney(by)?.paymentId;
  if (paymentId && (await awaitsDisputeFigure(tx, paymentId))) {
    throw new RefundValidationError(
      "The bank has not said yet how much it took back of this payment. Try again once it has.",
      "REFUND_IN_PROGRESS",
    );
  }
  const waiting =
    paymentId &&
    (await tx.payment.count({
      where: {
        id: paymentId,
        refundOwedKey: { not: null },
        NOT: { refundOwedKey: { startsWith: CREDIT_BACK_PREFIX } },
      },
    }));
  if (waiting) {
    throw new RefundValidationError(
      "An earlier refund to this learner is still being sent. Try again in a few minutes.",
      "REFUND_IN_PROGRESS",
    );
  }
}

/** Goodwill to the member: money back on their own payment, and nothing of the booking. */
async function oweGoodwill(
  tx: Tx,
  refundId: string,
  { amountPaise, reason }: MemberPaidRefundInput,
  by: PaidByMember,
): Promise<Settled> {
  const paymentId = memberMoney(by)?.paymentId;
  if (!paymentId || !amountPaise) return { paise: 0, cancelledPaise: 0 };
  await stampOwedOrHeld(tx, {
    paymentId,
    amountPaise,
    key: goodwillOwedKey(refundId),
    reason,
  });
  return { paise: amountPaise, cancelledPaise: 0 };
}

/** The money owed to the member, and what of a charge not paid yet is cancelled. */
interface Settled {
  paise: number;
  cancelledPaise: number;
}

/** Gives back `share` of the price on every side. */
async function settlePaidByMember(
  tx: Tx,
  args: MemberPaidRefundInput & {
    refundId: string;
    by: PaidByMember;
    share: PriceShare;
  },
): Promise<Settled> {
  const { paymentId, refundId, by, share, reason } = args;
  const { pricePaise, leftPaise, returnedPaise } = by;
  const reversedPaise = returnedPaise + share.part;
  const isWhole = share.part === leftPaise;
  const { paise, cancelledPaise } = await returnWholeCharges(
    tx,
    paymentId,
    share.money
      ? {
          part: share.money.paise,
          of: share.money.of,
          paise: share.money.paise,
        }
      : { part: share.part, of: leftPaise },
  );
  await reverseBookingUtilization(tx, {
    paymentId,
    reason,
    refundRatio: {
      refundAmountPaise: share.part,
      paymentAmountPaise: pricePaise,
      refundedBeforePaise: returnedPaise,
    },
    kept: isWhole
      ? undefined
      : await usesKept(tx, paymentId, reversedPaise, pricePaise),
    orgChargesReturned: true,
    completesRefund: isWhole,
  });
  await takeSharesPaidByMember(tx, {
    paymentId,
    refundId,
    dedupeKey: args.dedupeKey ?? null,
    paise: share.part,
    reversedPaise,
    pricePaise,
    reason,
    initiatedByUserId: args.initiatedByUserId ?? null,
  });
  await settleInvoicesCreditedFor(tx, paymentId);
  return { paise, cancelledPaise };
}
