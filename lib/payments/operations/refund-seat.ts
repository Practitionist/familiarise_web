/**
 * The booking seat a refund ends. The reserving request's seat intent is stored in the row's metadata, and
 * the refund decides from it once, in the transaction that settles it as SUCCEEDED, storing the `endsSeat` column.
 */

import { RefundStatus, type Prisma } from "@prisma/client";
import { z } from "zod";

import { idSchema } from "@/schemas/common/id";
import {
  refundMetadataSchema,
  type SeatIntent,
} from "@/schemas/refund-metadata";

import type { Tx } from "@/lib/prisma";
import { transitionParticipant } from "@/lib/booking/participants";
import { endExtrasOfPaidBackPlan } from "@/lib/booking/extra-session-end";
import { endPaidBackBooking } from "@/lib/booking/paid-back-booking-end";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import {
  disputeReturnedPaise,
  REFUNDABLE_BALANCE_SELECT,
} from "@/lib/payments/refundable-balance";
import { atSessionPrice } from "@/lib/payments/billing/paid-by-member";
import { persistRefundRevocationInTx } from "@/lib/stream/revocation-intents";

export type SeatPolicy = {
  /** The seat stays live whatever is returned. */
  keepSeat?: boolean;
  /** The seat stays live while any of the payment is still refundable once this refund settles. */
  keepSeatIfPartial?: boolean;
};

export function seatIntentOf(policy: SeatPolicy): SeatIntent {
  return {
    keepSeat: policy.keepSeat === true,
    keepSeatIfPartial: policy.keepSeatIfPartial === true,
  };
}

/** A row from before the intent was stored ends the seat only once nothing is left to refund. */
export function legacySeatIntent(keepSeat: boolean | undefined): SeatIntent {
  return {
    keepSeat: keepSeat === true,
    keepSeatIfPartial: true,
  };
}

/** A refund ends the seat unless it keeps it, or keeps it while settled money leaves a balance, named amount or not. */
function seatEndsLeaving(intent: SeatIntent, leftPaise: number): boolean {
  return !intent.keepSeat && !(intent.keepSeatIfPartial && leftPaise > 0);
}

const STORED_SEAT_INTENT = refundMetadataSchema
  .pick({ seatIntent: true })
  .required();

/** The reserving request's seat intent, or undefined on a row written before it was stored. */
export function storedSeatIntent(
  metadata: Prisma.JsonValue | null | undefined,
): SeatIntent | undefined {
  const parsed = STORED_SEAT_INTENT.safeParse(metadata);
  return parsed.success ? parsed.data.seatIntent : undefined;
}

const STORED_INITIATOR = z.object({ initiatedByUserId: idSchema });

/**
 * Who a seat's end is recorded against: the caller's actor when given, else the person the refund row says asked
 * for it, while that account exists (the history's actor is a foreign key, so a removed one would fail the settle).
 */
async function seatActorOf(
  tx: Tx,
  metadata: Prisma.JsonValue | null,
  given: string | null | undefined,
): Promise<string | null> {
  if (given !== undefined) return given;
  const parsed = STORED_INITIATOR.safeParse(metadata);
  if (!parsed.success) return null;
  const user = await tx.user.findUnique({
    where: { id: parsed.data.initiatedByUserId },
    select: { id: true },
  });
  return user?.id ?? null;
}

/** The history row of an event learner seat a refund ends; a 1:1 seat gets none. */
export const refundedSeat = (actorUserId: string | null | undefined) => ({
  history: { reason: "refunded" as const, actorUserId: actorUserId ?? null },
});

/** A settled refund's seat decision, and the revocation intent its transaction wrote when it ended the seat. */
export type SeatDecision = {
  endsSeat: boolean;
  revocationGeneration: Date | null;
  /** Set when ending the seat also ended its 1:1 booking, so the refund notice says so. */
  bookingOver?: true;
};

const KEEP_SEAT: SeatDecision = { endsSeat: false, revocationGeneration: null };

/**
 * Decides a SUCCEEDED refund's seat once, in the Serializable transaction that settled it, counting only SUCCEEDED
 * refunds and what the bank took through disputes; ending it stamps the seat REFUNDED, cancels a 1:1 or plan whose
 * whole price went back, and writes the payer's revocation intent there too.
 */
export async function settleRefundSeatTx(
  tx: Tx,
  refundRowId: string,
  opts: {
    actorUserId?: string | null;
    fallbackIntent?: SeatIntent;
  } = {},
): Promise<SeatDecision> {
  const row = await tx.refund.findUnique({
    where: { id: refundRowId },
    select: {
      status: true,
      paymentId: true,
      metadata: true,
      endsSeat: true,
      payment: {
        select: {
          id: true,
          paymentIntent: true,
          amountPaise: true,
          userId: true,
          appointmentId: true,
          ...REFUNDABLE_BALANCE_SELECT,
        },
      },
    },
  });
  if (!row || row.status !== RefundStatus.SUCCEEDED) return KEEP_SEAT;
  if (typeof row.endsSeat === "boolean")
    return { endsSeat: row.endsSeat, revocationGeneration: null };
  const stored = storedSeatIntent(row.metadata);
  const intent = stored ?? opts.fallbackIntent;
  // A refund no booking door asked for (a dashboard refund, a capture auto-refund) leaves the seat alone.
  if (!intent) return KEEP_SEAT;
  const [payment] = await atSessionPrice(tx, [row.payment]);
  const returnedPaise =
    payment.refunds
      .filter((r) => r.status === RefundStatus.SUCCEEDED)
      .reduce((sum, r) => sum + r.amountPaise, 0) +
    payment.disputes.reduce((sum, d) => sum + disputeReturnedPaise(d), 0);
  const endsSeat = seatEndsLeaving(intent, payment.amountPaise - returnedPaise);
  const stamped = await tx.refund.updateMany({
    where: { id: refundRowId, status: RefundStatus.SUCCEEDED },
    data: { endsSeat },
  });
  if (stamped.count !== 1) {
    throw new Error(`Refund ${refundRowId} left SUCCEEDED while settling`);
  }
  if (!endsSeat) return KEEP_SEAT;
  const actorUserId = await seatActorOf(tx, row.metadata, opts.actorUserId);
  await transitionParticipant(
    tx,
    { paymentId: row.paymentId },
    "REFUNDED",
    refundedSeat(actorUserId),
  );
  let bookingOver = false;
  if (payment.appointmentId) {
    await syncExtraSeats(tx, payment.appointmentId);
    const ending = { at: new Date(), actorUserId };
    await endExtrasOfPaidBackPlan(tx, payment.appointmentId, ending);
    // Replaying a refund from before its intent was stored settles the seat, never the booking.
    if (stored)
      bookingOver = await endPaidBackBooking(tx, payment.appointmentId, ending);
  }
  const revocationGeneration = await persistRefundRevocationInTx(tx, {
    refundId: refundRowId,
    payerUserId: payment.userId,
  });
  return {
    endsSeat,
    revocationGeneration,
    ...(bookingOver ? { bookingOver: true as const } : {}),
  };
}
