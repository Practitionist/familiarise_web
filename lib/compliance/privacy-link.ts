/** The links privacy mail carries. No server import, so the pages behind them share it with the routes. */
import { z } from "zod";

export const privacyLinkBodySchema = z.object({
  token: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\w-]+$/),
});

/** The kinds of fact an admin may check for a person who lost their mailbox; only the kind is recorded. */
export const IDENTITY_FACTS = {
  "last-booking-date": "Date of their last booking",
  "booked-with": "Who they booked with",
  "booked-title": "Title of something they booked",
  "last-payment-date": "Date of their last payment",
  "last-payment-amount": "Amount of their last payment",
  "invoice-number": "Number of an invoice",
} as const;
export type IdentityFact = keyof typeof IDENTITY_FACTS;
