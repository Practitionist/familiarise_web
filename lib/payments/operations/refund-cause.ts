import type {
  RequiredNoticeKind,
  RequiredOverride,
} from "@/lib/notifications/required-notices";

/**
 * Refund reasons keep the cancellation cause, which every later refund notice reads back.
 * `organisation` is the one that owns the plan, cancelling for the host's side.
 */
export type CancelSide = "expert" | "learner" | "organisation" | "staff";

const HOST_SIDE_CANCEL = /, (expert|organisation)-initiated\)$/;

/**
 * Names the sessions a platform problem took beside the whole refund that returns them, so a smaller payment can
 * be told apart. They come back in full whatever the policy says, so `refundPct` is then no policy percentage.
 */
export function cancelRefundReason(
  refundPct: number,
  side: CancelSide,
  outage?: { sessions: number; refundPaise: number },
): string {
  const share =
    outage && outage.sessions > 0
      ? `${refundPct}% of the unused sessions' price, ₹${(outage.refundPaise / 100).toFixed(2)} with ${outage.sessions} lost to a platform problem in full`
      : `${refundPct}% per booking-time policy`;
  return `cancellation (${share}, ${side}-initiated)`;
}

const OUTAGE_REFUND =
  /^cancellation \(.*, ₹(\d+\.\d{2}) with (\d+) lost to a platform problem in full, /;

/**
 * The sentence a refund's bell, receipt and cancellation email add for the
 * sessions a platform problem took, read back from its reason. Only a payment
 * of the whole refund the reason names returns them in full; a smaller one (a
 * hand refund in parts, a balance or a dispute that left less) says nothing.
 */
export function outageRefundNote(
  reason: string | null | undefined,
  paidPaise: number,
): string | undefined {
  const [, rupees, count] = OUTAGE_REFUND.exec(reason ?? "") ?? [];
  if (!rupees || paidPaise < Math.round(Number(rupees) * 100)) return undefined;
  const sessions = Number(count);
  return `It includes ${sessions} session${sessions === 1 ? "" : "s"} lost to a problem on our side, returned in full.`;
}

const LATE_STARTED_SESSION =
  /^class session (\d+) had started before the payment$/;

/** The reason of a late class payment's refund for one sold session that had started before the money was taken. */
export const lateStartedSessionReason = (ordinal: number): string =>
  `class session ${ordinal} had started before the payment`;

/** The reason of a refund of the member's charge for a session past their programme's limit that was never held. */
export const EXTRA_NEVER_HELD_REFUND_REASON =
  "extra session past the limit never held before its plan closed";

const EXTRA_NEVER_HELD_NOTE =
  "This is your extra charge for a session past your programme's limit. The session was never held, so we returned it.";

/** The reason of a refund of the same share of the member's extra charge as their booking got back. */
export const EXTRA_SHARE_REFUND_REASON =
  "extra charge past the limit refunded by its booking's share";

const EXTRA_SHARE_NOTE =
  "This is the part of your extra charge that goes with the refund of your booking.";

const NO_BOOKING_PREFIX = "no booking linked: ";

/** The reason of a refund whose payment has no booking: every door that sends one builds it here, so the payer is told why. */
export const noBookingRefundReason = (detail: string): string =>
  `${NO_BOOKING_PREFIX}${detail}`;

const NO_BOOKING_NOTE =
  "We found no booking for this payment, so nothing was booked. If you still want the session, please book it again.";

const BOOKING_OVER =
  "This booking is now over, and none of its remaining sessions will take place.";

/** What a refund's bell and receipt add: what the money is for, read back from its reason, and that the booking is over. */
export function refundNote(
  reason: string | null | undefined,
  paidPaise: number,
  /** The refund ended the booking it paid for. */
  bookingOver = false,
): string | undefined {
  if (reason?.startsWith(NO_BOOKING_PREFIX)) return NO_BOOKING_NOTE;
  if (reason === EXTRA_NEVER_HELD_REFUND_REASON) return EXTRA_NEVER_HELD_NOTE;
  if (reason === EXTRA_SHARE_REFUND_REASON) return EXTRA_SHARE_NOTE;
  const session = LATE_STARTED_SESSION.exec(reason ?? "")?.[1];
  const what = session
    ? `Session ${session} had already started when your payment went through, so we returned its share. You keep your seat for the rest of the class.`
    : outageRefundNote(reason, paidPaise);
  return bookingOver ? [what, BOOKING_OVER].filter(Boolean).join(" ") : what;
}

/** A credit-funded 1:1 cancel restores the credit in full whatever the tier. */
export function creditCancelRefundReason(
  tierRefundPct: number,
  side: CancelSide,
): string {
  return `cancellation (credit-funded booking, credit restored in full from the ${tierRefundPct}% tier, ${side}-initiated)`;
}

/** A paid trial's cancel reason; the credit-funded form names its tier. */
export function trialCancelRefundReason(
  side: CancelSide,
  quote: { tierRefundPct: number; creditRestoresInFull: boolean },
): string {
  return quote.creditRestoresInFull
    ? `trial cancellation (credit-funded trial, credit restored in full from the ${quote.tierRefundPct}% tier, ${side}-initiated)`
    : `trial cancellation (${quote.tierRefundPct}% per booking-time policy, ${side}-initiated)`;
}

export function wholeEventCancelRefundReason(
  kind: string,
  reason: string,
  byStaff = false,
): string {
  return `whole-event ${kind} cancellation${byStaff ? " by staff" : ""} (${reason})`;
}

const CLASS_ENDED_EARLY =
  /^class ended early by the host \(\d+ of \d+ sessions held\)$/;

/** The refund reason of a class its host ended before the last session. */
export const classEndedEarlyRefundReason = (count: {
  held: number;
  sold: number;
}): string =>
  `class ended early by the host (${count.held} of ${count.sold} sessions held)`;

export function seatRemovalRefundReason(
  kind: "class" | "webinar",
  eventId: string,
  organiserInitiated: boolean,
  refundPct: number,
): string {
  return `removed from ${kind} ${eventId} by the ${organiserInitiated ? "organiser" : "attendee"} (${refundPct}%)`;
}

export function rejectionRefundReason(kind: string, refundPct: number): string {
  return `${kind} request rejected by expert (${refundPct}%)`;
}

/** The refund reasons of the staff doors that end bookings: moderation and a maintenance freeze. */
export const STAFF_CANCEL_REFUND_REASON = {
  MODERATION:
    "moderation (undelivered sessions in full — platform-initiated cancellation)",
  MAINTENANCE: "Scheduled platform maintenance",
} as const;

/** The class sweep's refund reasons; the host-caused ones are required. */
export const CLASS_SESSION_REFUND_REASON = {
  HOST_CANCELLED: "HOST_SESSION_NOT_MADE_UP",
  HOST_VOIDED: "HOST_SESSION_VOIDED_NOT_MADE_UP",
  VOIDED: "SESSION_VOIDED_NOT_MADE_UP",
  OWN_CANCEL: "OWN_SESSION_CANCEL_NOT_MADE_UP",
} as const;

const SEAT_REMOVED_BY_ORGANISER =
  /^removed from (class|webinar) \S+ by the organiser /;
const REQUEST_REJECTED = / request rejected by expert \(\d+(\.\d+)?%\)$/;

/** The required notice kind a refund with this reason announces, or null when it stays optional. */
export function refundNoticeKind(
  reason: string | null | undefined,
): RequiredNoticeKind | null {
  if (!reason) return null;
  if (
    reason.startsWith("cancellation (") ||
    reason.startsWith("trial cancellation (")
  ) {
    if (HOST_SIDE_CANCEL.test(reason)) {
      return "REFUND_FROM_HOST_CANCEL";
    }
    if (reason.endsWith(", staff-initiated)")) {
      return "REFUND_FROM_STAFF_CANCEL";
    }
    return null;
  }
  if (reason.startsWith("whole-event ")) {
    return / cancellation by staff \(/.test(reason)
      ? "REFUND_FROM_STAFF_CANCEL"
      : "REFUND_FROM_HOST_CANCEL";
  }
  if (CLASS_ENDED_EARLY.test(reason)) return "REFUND_FROM_HOST_CANCEL";
  if (
    reason === STAFF_CANCEL_REFUND_REASON.MODERATION ||
    reason === STAFF_CANCEL_REFUND_REASON.MAINTENANCE
  ) {
    return "REFUND_FROM_STAFF_CANCEL";
  }
  if (SEAT_REMOVED_BY_ORGANISER.test(reason)) return "SEAT_RELEASED";
  if (REQUEST_REJECTED.test(reason)) return "REQUEST_DECLINED";
  if (
    reason === CLASS_SESSION_REFUND_REASON.HOST_CANCELLED ||
    reason === CLASS_SESSION_REFUND_REASON.HOST_VOIDED
  ) {
    return "CLASS_SESSION_REFUNDED";
  }
  return null;
}

/**
 * The reason a refund's notice is classified by: a hand refund that settles an
 * owed refund announces that refund's cause; any other refund, its own reason.
 */
export function noticeReason(
  settledOwed: { reason: string; settledPaise: number } | null | undefined,
  reason: string | null | undefined,
): string | null | undefined {
  return settledOwed &&
    (refundNoticeKind(settledOwed.reason) !== null ||
      outageRefundNote(settledOwed.reason, settledOwed.settledPaise))
    ? settledOwed.reason
    : reason;
}

/** The bell override for the payer of a refund with this reason. */
export function refundNoticeOverride(
  reason: string | null | undefined,
  payerUserId: string,
): RequiredOverride | undefined {
  const kind = refundNoticeKind(reason);
  return kind ? { kind, recipients: [payerUserId] } : undefined;
}
