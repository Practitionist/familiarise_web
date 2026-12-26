import { DEFAULT_RATE_CARD } from "@/lib/api/organizations/rate-card";
import type { SelfServiceFundingSource } from "@/lib/labels/org-labels";

/** How an organisation pays, in plain words, for the choice and the review. */
export const PAY_WORDS: Record<
  SelfServiceFundingSource,
  { title: string; text: string }
> = {
  WALLET: {
    title: "From a wallet (recommended)",
    text: "You add money first. Each booking is taken from it, so members don’t pay by card. Each top-up gets a GST tax invoice.",
  },
  LICENSE: {
    title: "With a licence",
    text: "One flat fee for the contract period. Members you give a seat book covered sessions without paying.",
  },
  PERSONAL: {
    title: "Members pay, and you pay them back",
    text: "Members pay with their own card or UPI. The booking is marked as your organisation’s, for reports only.",
  },
};

const percent = (bps: number) => `${bps / 100}%`;

/** How a booking with a hosted expert is shared until the organisation sets its own. */
export const SHARES = `Each booking is shared ${percent(DEFAULT_RATE_CARD.platformBps)} to Familiarise, ${percent(DEFAULT_RATE_CARD.orgBps)} to you and ${percent(DEFAULT_RATE_CARD.expertBps)} to the expert until you change it, which you can once we’ve checked your organisation.`;
