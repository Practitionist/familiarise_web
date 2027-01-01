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
  "last-sale-date": "Date of their last sale as an expert",
  "last-sale-amount": "Amount of their last sale as an expert",
  "last-payout-date": "Date of their last payout",
  "last-payout-amount": "Amount of their last payout",
} as const;
export type IdentityFact = keyof typeof IDENTITY_FACTS;

/** As above, where only what no organisation is part of counts. */
export const OWN_FACTS: Record<IdentityFact, string> = {
  "last-booking-date": "Date of their last booking without an organisation",
  "booked-with": "Somebody they booked with without an organisation",
  "booked-title": "Title of something they booked without an organisation",
  "last-payment-date": "Date of their last payment without an organisation",
  "last-payment-amount": "Amount of their last payment without an organisation",
  "invoice-number": "Number of an invoice without an organisation",
  "last-sale-date": "Date of their last sale without an organisation",
  "last-sale-amount": "Amount of their last sale without an organisation",
  "last-payout-date": "Date of their last payout without an organisation",
  "last-payout-amount": "Amount of their last payout without an organisation",
};
