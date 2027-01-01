import { z } from "zod";

import { unpaidChargeLine } from "@/lib/appointments/payment-display";
import {
  SeatSupportReasonSchema,
  type SeatSupportReason,
} from "@/schemas/seat-leave";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * What the participant DELETE answers a released seat, a learner's leave or
 * exit and an organiser's removal alike. `refund` is null when no payment was
 * found, and `{ amountRefundedPaise: 0 }` when nothing was due;
 * `supportReason` is set when a person sizes the refund and nothing was sent.
 */
export const SeatReleaseAnswerSchema = z.object({
  removed: z.boolean(),
  supportReason: SeatSupportReasonSchema.optional(),
  refund: z
    .object({
      amountRefundedPaise: z.number(),
      refundPct: z.number(),
      /** Null when nothing moved; only the gateway rail reaches the attendee. */
      rail: z.enum(["GATEWAY", "INTERNAL", "CREDITS"]).nullish(),
      /** The seat was free: nothing was paid, so nothing was refunded. */
      freeBooking: z.literal(true).optional(),
      /** The learner had not paid for the seat: what they no longer owe, and what they still do. */
      unpaidCharge: z
        .object({ cancelledPaise: z.number(), leftToPayPaise: z.number() })
        .optional(),
    })
    .nullable()
    .default(null),
});

export type SeatReleaseAnswer = z.infer<typeof SeatReleaseAnswerSchema>;

/** Who reads the sentence: the learner who left, or the organiser who removed them. */
export type SeatReleaseAudience = "learner" | "organiser";

/** What the learner's dialog and toast say when a person sizes the refund for the sessions given up. */
export const SUPPORT_DECIDES_SENTENCE =
  "Our support team will work out the refund for the sessions you have not had, and contact you.";

type SeatReleaseCopy = {
  notReleased: string;
  support: Record<SeatSupportReason, string>;
  noPayment: string;
  free: string;
  creditsWhole: string;
  nothingDue: (pct: number) => string;
  sponsor: (amount: string, pct: string) => string;
  credits: (amount: string, pct: string) => string;
  gateway: (amount: string, pct: string) => string;
};

const COPY: Record<SeatReleaseAudience, SeatReleaseCopy> = {
  organiser: {
    notReleased: "They were already off the roster — nothing changed.",
    support: {
      UNRECORDED_REFUND:
        "An earlier refund on this seat does not record what it paid for, so our support team will work out what is still owed and refund it.",
      PARTIAL_CREDIT:
        "This seat was paid with credits, and credits for part of a class can't be returned automatically, so our support team will return the credits for the sessions they haven't had.",
    },
    noPayment: "No payment was found for this seat, so nothing was refunded.",
    free: "Their seat was free, so there is nothing to refund.",
    creditsWhole: "Their referral credits for this seat were restored in full.",
    nothingDue: (pct) =>
      `No refund was due under the cancellation policy (${pct}%).`,
    sponsor: (amount, pct) =>
      `${amount} (${pct}) went back to the sponsoring organisation's balance; nothing was charged to them.`,
    credits: (amount, pct) =>
      `${amount} (${pct}) was restored to their referral credit balance.`,
    gateway: (amount, pct) =>
      `${amount} refunded (${pct}). It reaches them in 5–7 working days.`,
  },
  learner: {
    notReleased: "You had already left — nothing changed.",
    support: {
      UNRECORDED_REFUND: SUPPORT_DECIDES_SENTENCE,
      PARTIAL_CREDIT:
        "You paid with credits, and credits for part of a class can't be returned automatically, so our support team will return the credits for the sessions you haven't had.",
    },
    noPayment:
      "There was no payment on this seat, so there is nothing to refund.",
    free: "Your seat was free, so there is nothing to refund.",
    creditsWhole: "Your referral credits for this seat were restored in full.",
    nothingDue: () =>
      "There is nothing to refund for this seat under the cancellation policy.",
    sponsor: (amount, pct) =>
      `${amount} (${pct}) went back to your sponsoring organisation's balance.`,
    credits: (amount, pct) =>
      `${amount} (${pct}) was restored to your referral credit balance.`,
    gateway: (amount, pct) =>
      `${amount} (${pct}) is on its way back to you. It reaches you in 5–7 working days.`,
  },
};

/** The one sentence for a released seat's answer: what happened to the money, and where it went. */
export function seatReleaseSentence(
  answer: SeatReleaseAnswer,
  audience: SeatReleaseAudience,
): string {
  const copy = COPY[audience];
  if (!answer.removed) return copy.notReleased;
  if (answer.supportReason) return copy.support[answer.supportReason];
  const refund = answer.refund;
  if (!refund) return copy.noPayment;
  if (refund.freeBooking) return copy.free;
  if (refund.unpaidCharge) {
    return unpaidChargeLine(
      refund.unpaidCharge,
      audience === "learner" ? "you" : "learner",
    );
  }
  // The credits rail restores whole with a ₹0 refund row: the value that came back is credit.
  if (refund.rail === "CREDITS" && refund.amountRefundedPaise <= 0) {
    return refund.refundPct > 0
      ? copy.creditsWhole
      : copy.nothingDue(refund.refundPct);
  }
  if (refund.amountRefundedPaise <= 0) return copy.nothingDue(refund.refundPct);
  // INR: settlement is INR-only, and the refund summary carries no currency.
  const amount = formatCurrencyAmount(refund.amountRefundedPaise, "INR");
  const pct = `${refund.refundPct}% of the seat`;
  // Only the gateway rail reaches the attendee; an org-funded seat returns to the sponsor, a credit seat to the buyer's credits.
  if (refund.rail === "INTERNAL") return copy.sponsor(amount, pct);
  if (refund.rail === "CREDITS") return copy.credits(amount, pct);
  return copy.gateway(amount, pct);
}
