import type { SeatSupportReason } from "@/schemas/seat-leave";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * What the participant DELETE answers an organiser's removal. `refund` is null
 * when the seat was never paid for, and `{ amountRefundedPaise: 0 }` when
 * nothing was due; `supportReason` is set when a person sizes the refund.
 */
export type RemoveParticipantResult = {
  removed: boolean;
  supportReason?: SeatSupportReason;
  refund: {
    amountRefundedPaise: number;
    refundPct: number;
    /** Null when nothing moved; only the gateway rail reaches the attendee. */
    rail?: "GATEWAY" | "INTERNAL" | "CREDITS" | null;
    /** The seat was free: nothing was paid, so nothing was refunded. */
    freeBooking?: true;
  } | null;
};

export const FREE_SEAT_LINE =
  "Their seat was free, so there is nothing to refund.";

/** Why a person sizes this removal's refund, in the organiser's words. */
export const SUPPORT_REASON_LINES: Record<SeatSupportReason, string> = {
  UNRECORDED_REFUND:
    "An earlier refund on this seat does not record what it paid for, so our support team will work out what is still owed and refund it.",
  PARTIAL_CREDIT:
    "This seat was paid with credits, and credits for part of a class can't be returned automatically, so our support team will return the credits for the sessions they haven't had.",
};

/** The toast line for a removal: what happened to the money, and where it went. */
export function removalResultDescription(
  result: RemoveParticipantResult,
): string {
  if (!result.removed) {
    return "They were already off the roster — nothing changed.";
  }
  if (result.supportReason) return SUPPORT_REASON_LINES[result.supportReason];
  if (!result.refund) {
    return "No payment was found for this seat, so nothing was refunded.";
  }
  if (result.refund.freeBooking) return FREE_SEAT_LINE;
  if (result.refund.amountRefundedPaise <= 0) {
    return `No refund was due under the cancellation policy (${result.refund.refundPct}%).`;
  }
  // INR: settlement is INR-only, and the refund summary carries no currency.
  const amount = formatCurrencyAmount(result.refund.amountRefundedPaise, "INR");
  const pct = `${result.refund.refundPct}% of the seat`;
  // Only the gateway rail reaches the attendee; an org-funded seat returns to the sponsor, a credit seat to the buyer's credits.
  if (result.refund.rail === "INTERNAL") {
    return `${amount} (${pct}) went back to the sponsoring organisation's balance; nothing was charged to them.`;
  }
  if (result.refund.rail === "CREDITS") {
    return `${amount} (${pct}) was restored to their referral credit balance.`;
  }
  return `${amount} refunded (${pct}). It reaches them in 5–7 working days.`;
}
