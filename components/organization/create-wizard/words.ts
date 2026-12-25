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
