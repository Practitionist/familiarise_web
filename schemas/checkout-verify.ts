import { z } from "zod";
import {
  BOOKING_STATE_KINDS,
  MONEY_STATE_KINDS,
} from "@/lib/dashboard/money-state";

/** The fields of GET /api/checkout/verify's 200 body that the success page reads. */
export const verifyResponseSchema = z.object({
  /** The internal Payment id; the page omits the receipt link without it. */
  paymentId: z.string().optional(),
  appointmentType: z.string(),
  /** Absent while the confirmation pipeline has not landed; the page keeps polling. */
  bookingState: z.enum(BOOKING_STATE_KINDS).optional(),
  /** A full refund on its way or done outranks the booking state. */
  moneyState: z.enum(MONEY_STATE_KINDS).optional(),
  /** Why a full refund is owed, when the page words it apart from a taken slot. */
  refundReason: z.enum(["HOLD_EXPIRED"]).optional(),
  /** What is being refunded, in paise, once a refund row records it; absent until then. */
  refundAmount: z.number().optional(),
  currency: z.string().optional(),
  /** The plan booked and its next session, sent with the calendar links. */
  title: z.string().optional(),
  startsAt: z.string().optional(),
  /** Add-to-calendar links, sent only for a confirmed booking with a session ahead. */
  calendar: z
    .object({ googleUrl: z.string().url(), icsUrl: z.string().url() })
    .optional(),
});
