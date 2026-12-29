/**
 * What can keep an organisation on its way of paying, in the words the refusal
 * and the "Change how you pay" dialog share. Pure, so the page can import it.
 */
import { z } from "zod";

import { rupees } from "@/lib/dashboard/org-commerce/days";

export const FUNDING_BLOCKER_CODES = [
  "WALLET_BALANCE_NOT_EMPTY",
  "WALLET_TOP_UP_PENDING",
  "WALLET_TOP_UP_DISPUTED",
  "WALLET_SHORTFALL_OPEN",
  "WALLET_OVERAGE_UNSETTLED",
  "WALLET_REFUND_PENDING",
  "WALLET_SESSIONS_AHEAD",
  "WALLET_FROZEN",
  "INVOICE_UNPAID",
  "INVOICE_DRAFT",
  "CHARGES_NOT_INVOICED",
  "EXTRA_SESSIONS_OPEN",
  "LICENCE_IN_FORCE",
  "LICENCE_PERIOD_NOT_INVOICED",
  "CONTRACT_OPEN",
] as const;
export type FundingBlockerCode = (typeof FUNDING_BLOCKER_CODES)[number];

export const FundingBlockerSchema = z.object({
  code: z.enum(FUNDING_BLOCKER_CODES),
  count: z.number().optional(),
  amountPaise: z.number().optional(),
});
export type FundingBlocker = z.infer<typeof FundingBlockerSchema>;

const some = (n: number | undefined, one: string, many: string) =>
  n === undefined || n === 1 ? `1 ${one}` : `${n} ${many}`;

/** What is open, and what the organisation can do about it. */
export function describeFundingBlocker(b: FundingBlocker): {
  title: string;
  detail: string;
} {
  const money = rupees(b.amountPaise ?? 0);
  switch (b.code) {
    case "WALLET_BALANCE_NOT_EMPTY":
      return {
        title: `${money} is still in the wallet`,
        detail: "Use it on bookings, or ask us to return it.",
      };
    case "WALLET_TOP_UP_PENDING":
      return {
        title: `A payment of ${money} into the wallet isn’t finished`,
        detail:
          "It’s added when the bank confirms it. A payment window you closed clears in about two days.",
      };
    case "WALLET_TOP_UP_DISPUTED":
      return {
        title: `Your bank is still deciding about ${money} you added to the wallet`,
        detail: "Try again once it has decided.",
      };
    case "WALLET_SHORTFALL_OPEN":
      return {
        title: `The wallet owes ${money}`,
        detail: "Add that much money to settle it.",
      };
    case "WALLET_OVERAGE_UNSETTLED":
      return {
        title: `Members haven’t paid for ${some(b.count, "extra session", "extra sessions")}`,
        detail: "Wait until they’re paid or cancelled.",
      };
    case "WALLET_REFUND_PENDING":
      return {
        title: "A refund to the wallet is still on its way",
        detail: "Try again once it has arrived.",
      };
    case "WALLET_SESSIONS_AHEAD":
      return {
        title: `${some(b.count, "booking", "bookings")} paid from the wallet still to finish`,
        detail:
          "If one is cancelled, its money comes back to the wallet. Let them finish, or cancel them.",
      };
    case "WALLET_FROZEN":
      return {
        title: "We’re checking your wallet balance",
        detail: "Ask us when the check will be done.",
      };
    case "INVOICE_UNPAID":
      return {
        title: `${some(b.count, "invoice isn’t", "invoices aren’t")} paid: ${money}`,
        detail: "Pay what is owed first.",
      };
    case "INVOICE_DRAFT":
      return {
        title: `${some(b.count, "invoice isn’t", "invoices aren’t")} sent yet`,
        detail: "Pay it once we’ve sent it, or ask us about it.",
      };
    case "CHARGES_NOT_INVOICED":
      return {
        title: `${money} of bookings isn’t on an invoice yet`,
        detail:
          "It goes onto your next monthly invoice. You can ask us to invoice it now.",
      };
    case "EXTRA_SESSIONS_OPEN":
      return {
        title: `${some(b.count, "extra session isn’t", "extra sessions aren’t")} settled`,
        detail: "Wait until they’re paid, or on an invoice you’ve paid.",
      };
    case "LICENCE_IN_FORCE":
      return {
        title: "Your licence contract isn’t over",
        detail: "End it first, or delete it if it’s a draft.",
      };
    case "LICENCE_PERIOD_NOT_INVOICED":
      return {
        title: "The last licence period isn’t invoiced yet",
        detail: "Ask us to invoice it, then pay it.",
      };
    case "CONTRACT_OPEN":
      return {
        title: `${some(b.count, "contract is", "contracts are")} in force or in draft`,
        detail:
          "A licence needs its own contract with a fee. End these first, or delete the drafts.",
      };
  }
}

/** Every open item in one sentence each, for a caller that shows only text. */
export const fundingBlockersText = (blockers: readonly FundingBlocker[]) =>
  blockers
    .map((b) => {
      const { title, detail } = describeFundingBlocker(b);
      return `${title}. ${detail}`;
    })
    .join(" ");
