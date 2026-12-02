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
  expectedCreditRestoresInFull: true,
  expectedPaid: true,
});
export type SeatLeaveClick = z.infer<typeof SeatLeaveBodySchema>;

/** `GET …/cancel/preview?scope=seat` (`&mode=exit` for the class exit right): leaving the viewer's own seat. */
export const SeatLeavePreviewSchema = z.union([
  z.object({ seated: z.literal(false) }),
  z.object({
    seated: z.literal(true),
    /** The rule refuses this leave now; `message` says why. */
    refused: z.boolean(),
    message: z.string().nullable(),
    estimatedRefundPaise: z.number(),
    remainingSessions: z.number().nullable(),
    currency: z.string(),
    freeBooking: z.boolean(),
    /** A payment that carries money or credit funds the seat. */
    paid: z.boolean(),
    /** A credit-funded seat gets its credits back whole. */
    creditRestoresInFull: z.boolean(),
  }),
]);
export type SeatLeavePreview = z.infer<typeof SeatLeavePreviewSchema>;

/** What a learner's leave sends; the participant DELETE parses the body with `SeatLeaveBodySchema`. */
export function seatLeaveRequest(args: {
  kind: "webinar" | "class";
  eventId: string;
  userId: string;
  exit?: boolean;
  quote?: ShownCancelQuote;
}): { url: string; body: SeatLeaveClick } {
  const query = `userId=${encodeURIComponent(args.userId)}${args.exit ? "&mode=exit" : ""}`;
  return {
    url: `/api/participants/${args.kind}/${args.eventId}?${query}`,
    body: shownQuoteBody(args.quote),
  };
}
