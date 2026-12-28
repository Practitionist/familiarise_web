/** A contract's state and way of paying in words. */
import {
  dayAndMonth,
  longDay,
  rupees,
} from "@/lib/dashboard/org-commerce/days";
import type { Tone } from "@/lib/ui/tone";
import type { Contract, LicenceBill } from "./contract-api";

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

function usedDays({ from, lastDay }: LicenceBill): string {
  if (longDay(from) === longDay(lastDay)) return longDay(lastDay);
  const [first, last] = [longDay(from), longDay(lastDay)];
  // "1 to 12 January 2027", and the month or year again only where it differs.
  if (first.slice(first.indexOf(" ")) === last.slice(last.indexOf(" "))) {
    return `${first.slice(0, first.indexOf(" "))} to ${last}`;
  }
  return first.slice(-4) === last.slice(-4)
    ? `${dayAndMonth(from)} to ${last}`
    : `${first} to ${last}`;
}

/** What replacing the terms, or ending the contract, invoices today; null when no licence day has been used. */
export function licenceBillText(
  bill: LicenceBill | null | undefined,
  doing: "changing" | "ending",
): string | null {
  if (!bill) return null;
  const days = usedDays(bill);
  if (bill.totalPaise > 0) {
    const terms = doing === "changing" ? " on the old terms" : "";
    return `You’ll be invoiced ${rupees(bill.totalPaise)}, GST included, for ${days}${terms}.`;
  }
  const why =
    bill.people === 0
      ? `Nobody has a place on the licence now, so ${days}`
      : `There’s nothing to pay for ${days}, so it`;
  return doing === "changing" || bill.people === 0
    ? `${why} isn’t invoiced.`
    : `${why} isn’t invoiced today. We may still send an invoice for those days.`;
}
