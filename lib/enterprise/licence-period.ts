/** Pure, so the contract form and the route that replaces a contract decide alike. */
import type { BillingCycle, SubscriptionModel } from "@prisma/client";

export interface LicenceFeeTerms {
  model: SubscriptionModel;
  cycle: BillingCycle;
  flatFeePaise: number | null;
  ratePerSeatPaise: number | null;
}

/**
 * Whether the licence period running now carries on under the contract that
 * takes over, and is invoiced once at its own end. Otherwise it stops: the days
 * used are invoiced on the old terms and a new period starts.
 */
export function licencePeriodCarriesOn(args: {
  reason: "RENEWAL" | "AMENDMENT";
  /** The contract being replaced has not reached its end date. */
  inTerm: boolean;
  was: LicenceFeeTerms;
  next: LicenceFeeTerms;
}): boolean {
  const { was, next } = args;
  if (!args.inTerm) return false;
  if (args.reason === "RENEWAL") return true;
  return (
    was.model === next.model &&
    was.cycle === next.cycle &&
    (next.model === "FLAT_FEE"
      ? was.flatFeePaise === next.flatFeePaise
      : was.ratePerSeatPaise === next.ratePerSeatPaise)
  );
}
