import { z } from "zod";
import {
  shownQuoteBody,
  type ShownCancelQuote,
} from "@/lib/appointments/cancel-requote";
import { CancelAppointmentSchema } from "./appointments";

/**
 * A learner's own seat leave or class exit: the terms the dialog showed, under
 * the cancel click's field names. An empty body confirms nothing.
 */
export const SeatLeaveBodySchema = CancelAppointmentSchema.pick({
  expectedRefundPaise: true,
  expectedMemberRefundPaise: true,
  expectedMemberCancelledPaise: true,
  expectedCreditRestoresInFull: true,
  expectedPaid: true,
}).extend({
  /** The dialog said a person sizes this refund. */
  expectedSupportDecides: z.boolean().optional(),
});
export type SeatLeaveClick = z.infer<typeof SeatLeaveBodySchema>;

/** Why a person sizes a released seat's refund: an earlier refund records no purpose, or credits cannot be returned for part of a class. */
export const SeatSupportReasonSchema = z.enum([
  "UNRECORDED_REFUND",
  "PARTIAL_CREDIT",
]);
export type SeatSupportReason = z.infer<typeof SeatSupportReasonSchema>;

/** `GET …/cancel/preview?scope=seat` (`&mode=exit` for the class exit right): leaving the viewer's own seat. */
export const SeatLeavePreviewSchema = z.union([
  z.object({ seated: z.literal(false) }),
  z.object({
    seated: z.literal(true),
    /** The rule refuses this leave now; `message` says why. */
    refused: z.boolean(),
    message: z.string().nullable(),
    estimatedRefundPaise: z.number(),
    /** The learner pays the seat whole past their limit, so all that goes back is theirs. */
    paidByMember: z.boolean().optional(),
    /** Beside the refund: what the learner paid themselves past their limit and gets back, and what they no longer owe. */
    memberRefundPaise: z.number().optional(),
    memberCancelledPaise: z.number().optional(),
    remainingSessions: z.number().nullable(),
    currency: z.string(),
    freeBooking: z.boolean(),
    /** A payment that carries money or credit funds the seat. */
    paid: z.boolean(),
    /** A credit-funded seat gets its credits back whole. */
    creditRestoresInFull: z.boolean(),
    /** A refund on the payment does not record what it paid for: a person sizes this one. */
    supportDecides: z.boolean(),
    /** The ladder the class seat was sold under, in one sentence; null for a webinar. */
    leaveRule: z.string().nullable(),
  }),
]);
export type SeatLeavePreview = z.infer<typeof SeatLeavePreviewSchema>;

/** What a learner's leave sends; the participant DELETE parses the body with `SeatLeaveBodySchema`. */
export function seatLeaveRequest(args: {
  kind: "webinar" | "class";
  eventId: string;
  userId: string;
  exit?: boolean;
  quote?: ShownSeatQuote;
}): { url: string; body: SeatLeaveClick } {
  const query = `userId=${encodeURIComponent(args.userId)}${args.exit ? "&mode=exit" : ""}`;
  const decider = args.quote?.supportDecides;
  return {
    url: `/api/participants/${args.kind}/${args.eventId}?${query}`,
    body: {
      ...shownQuoteBody(args.quote),
      ...(decider === undefined ? {} : { expectedSupportDecides: decider }),
    },
  };
}

/** The seat quote a leave click binds to: the cancel quote's fields, and whether a person sizes it. */
export type ShownSeatQuote = ShownCancelQuote & { supportDecides?: boolean };

/** The share of one session the learner's dialog showed; a different one now is refused, never sent. */
export const GiveUpSessionSchema = z.object({
  amountPaise: z.number().int().nonnegative(),
  /** What of a charge they had not paid is cancelled instead; none is nothing. */
  cancelledPaise: z.number().int().nonnegative().optional(),
  credit: z.boolean(),
});
