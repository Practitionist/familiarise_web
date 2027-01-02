import { z } from "zod";

/** What the reserving request asked of the booking seat, recorded on its refund row. */
export const seatIntentSchema = z.object({
  keepSeat: z.boolean(),
  keepSeatIfPartial: z.boolean(),
});
export type SeatIntent = z.infer<typeof seatIntentSchema>;

/** What an operator's hand refund did to the owed refund. */
export const handSettledOwedSchema = z.object({
  key: z.string(),
  reason: z.string(),
  /** The owed amount as stamped; null is the full remaining balance. */
  owedPaise: z.number().nullable(),
  settledPaise: z.number(),
  /** Zero when the marker was cleared; otherwise what the marker still owes and retries. */
  stillOwedPaise: z.number(),
  /** The operator-facing summary. */
  note: z.string(),
});
export type HandSettledOwed = z.infer<typeof handSettledOwedSchema>;

/** A held top-up a hand refund paid: its correlation ref and the paise it carried. */
export const paidTopUpSchema = z.object({
  ref: z.string().min(1),
  paise: z.number().int().positive(),
});
export type PaidTopUp = z.infer<typeof paidTopUpSchema>;

/** The part of one class session's price a hand refund paid: the session's own refund key, which stays free for the rest. */
export const paidSessionPartSchema = z.object({
  key: z.string().min(1),
  paise: z.number().int().positive(),
});
export type PaidSessionPart = z.infer<typeof paidSessionPartSchema>;

/**
 * Every fact a `Refund.metadata` value carries. Each reader picks the keys it
 * reads, so a malformed key never hides another; unknown keys (gateway notes)
 * pass through. The seat decision is the `Refund.endsSeat` column, never a key.
 */
export const refundMetadataSchema = z
  .object({
    /** Who asked for the refund; null is the expert, ops or a sweep. */
    initiatedByUserId: z.string().nullable(),
    source: z.string(),
    /** How many sessions an ops credit return gave back. */
    sessions: z.number().int().positive(),
    /** The reservation row id the gateway refund carries in its notes. */
    reservationId: z.string(),
    /** The `receipt` its gateway request carries, so a resend is the same request. */
    gatewayReceipt: z.string(),
    /** The speed its gateway request asks for, when not normal; the gateway's own event writes it too. */
    speedRequested: z.enum(["normal", "optimum"]).nullable(),
    /** No later try can work, so the first failure goes to a person. */
    refusedForGood: z.boolean(),
    /** The gateway's own word for a pending refund, while it is a status nobody has mapped. */
    unknownStatus: z.string().nullable(),
    /** The bank's own reference (ARN, RRN or UTR), as the gateway gave it or as staff recorded their transfer. */
    bankReference: z.string(),
    /** The day staff made the transfer a `bank_` refund records. */
    sentOn: z.string(),
    seatIntent: seatIntentSchema,
    settledOwed: handSettledOwedSchema,
    settledOwedRestored: z.boolean(),
    settledOwedRestoredPaise: z.number(),
    settledOwedRestoredKey: z.string(),
    settledOwedResettled: z.boolean(),
    paysTopUps: z.array(paidTopUpSchema),
    paysSession: paidSessionPartSchema,
    /** Session credit a ₹0 credit return restored, in paise. */
    restoredPaise: z.number(),
    /** On a booking its member paid whole: how much of the session's price this ₹0 refund gave back, and the member's money a person named. */
    memberPaid: z.object({
      pricePaise: z.number().int().nonnegative(),
      /** What went back to the member's own payment for it. */
      sentPaise: z.number().int().nonnegative(),
      /** What of a charge not paid yet it cancelled. */
      cancelledPaise: z.number().int().nonnegative().optional(),
      askedPaise: z.number().int().positive().optional(),
    }),
    /** The gateway refund's whole amount when only the part the sale could still bear was booked on this row. */
    gatewayAmountPaise: z.number().int().positive(),
  })
  .partial()
  .passthrough();
export type RefundMetadata = z.infer<typeof refundMetadataSchema>;

const jsonObjectSchema = z.record(z.string(), z.unknown());

/** A stored metadata value as an object to merge into; anything that is not an object is empty. */
export function refundMetadataObject(value: unknown): Record<string, unknown> {
  const parsed = jsonObjectSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}
