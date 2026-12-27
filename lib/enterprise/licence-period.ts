/** Pure, so the contract form and the routes that write a licence decide alike. */
import type { BillingCycle, SubscriptionModel } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";

export interface LicenceFeeTerms {
  model: SubscriptionModel;
  cycle: BillingCycle;
  flatFeePaise: number | null;
  ratePerSeatPaise: number | null;
}

/** Only the platform sets up a licence and its fee; an organisation asks. */
export const licenceSetByUs = () =>
  new OpsRefusal(
    "LICENCE_SET_BY_US",
    "Only Familiarise sets up a licence and its fee. Ask us and we’ll do it.",
    403,
  );

export const sameLicenceFee = (
  was: LicenceFeeTerms,
  next: LicenceFeeTerms,
): boolean =>
  was.model === next.model &&
  was.cycle === next.cycle &&
  (next.model === "FLAT_FEE"
    ? was.flatFeePaise === next.flatFeePaise
    : was.ratePerSeatPaise === next.ratePerSeatPaise);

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
  if (!args.inTerm) return false;
  return args.reason === "RENEWAL" || sameLicenceFee(args.was, args.next);
}
