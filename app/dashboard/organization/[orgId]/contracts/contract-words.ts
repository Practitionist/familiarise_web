/** A contract's state and way of paying in words. */
import { rupees } from "@/lib/dashboard/org-commerce/days";
import type { Tone } from "@/lib/ui/tone";
import type { Contract } from "./contract-api";

export const STATE: Record<Contract["status"], [string, Tone]> = {
  DRAFT: ["Draft", "neutral"],
  ACTIVE: ["In force", "success"],
  EXPIRED: ["Ended", "neutral"],
  TERMINATED: ["Ended", "neutral"],
};

const CYCLE = {
  MONTHLY: "a month",
  QUARTERLY: "every three months",
  ANNUAL: "a year",
};

/** Only an invoice, or a card paid later, has days to pay. */
export const hasPaymentDays = (funding?: string | null) =>
  funding !== "LICENSE" && funding !== "WALLET";

export function howYouPay(c: Contract): string {
  const funding = c.billingAccount?.fundingSource;
  if (funding === "WALLET") return "From your wallet, paid in advance";
  if (funding === "LICENSE") {
    const sub = c.subscription;
    if (sub?.model === "FLAT_FEE" && sub.flatFeePaise !== null) {
      return `Licence fee of ${rupees(sub.flatFeePaise)} ${CYCLE[sub.cycle]}`;
    }
    if (sub?.model === "PER_SEAT" && sub.ratePerSeatPaise !== null) {
      return `Licence of ${rupees(sub.ratePerSeatPaise)} for each person ${CYCLE[sub.cycle]}, ${sub.activeSeatCount} now`;
    }
    return "Licence fee";
  }
  if (funding === "PERSONAL") return "Members pay when they book";
  return `Invoice, paid within ${c.paymentTermsDays} days`;
}

export const programCount = (n: number) => {
  if (n === 0) return "no programs yet";
  return n === 1 ? "1 program" : `${n} programs`;
};

export const replacedBy = (c: Contract) =>
  c.supersessionReason === "RENEWAL" ? "a renewal" : "new terms";
