/**
 * Plain-English copy for money that is waiting rather than moving: the
 * new-expert hold, earnings awaiting an organisation, and a payout parked while
 * live transfers are off. Pure and Prisma-free so
 * client pages and tests both import it; every number is read from
 * `PAYOUT_CONSTANTS`, never written twice.
 */

import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";

const rupees = (paise: number) =>
  `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

/** The smallest balance a payout carries, "₹250". */
export const MINIMUM_PAYOUT_TEXT = rupees(
  PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
);

/** Tile title for earnings parked on a sponsor organisation that is not yet verified. */
export const AWAITING_ORG_LABEL = "Awaiting organisation verification";

export const AWAITING_ORG_HINT =
  "Earned from sessions an organisation pays for. It moves to Pending once the organisation is verified or pays its first invoice.";

/** What a class pays its expert for, and when that clears; the payout's own day is said where it is known. */
export const CLASS_PAY_COPY = `each session after it is held and a ${PAYOUT_CONSTANTS.CLASS_SESSION_HOLD_HOURS / 24}-day hold`;

/** Why a new expert's earnings clear later: the extra days last until both the tenure and the share are reached. */
export function newExpertHoldCopy(): string {
  const {
    NEW_EXPERT_EXTRA_HOLD_DAYS: days,
    NEW_EXPERT_TENURE_DAYS: tenure,
    NEW_EXPERT_LIFETIME_SHARE_PAISE: share,
  } = PAYOUT_CONSTANTS;
  return `New experts have ${days} extra days added to each hold, until ${tenure} days have passed since your first paid booking and you have earned ${rupees(share)}.`;
}

/** What approving a payout to `payee` does; while live payouts are off it says nothing is sent. */
export function payoutApprovalWarning(
  livePayoutsEnabled: boolean,
  amount: string,
  payee: string,
): string {
  return livePayoutsEnabled
    ? `The next payout run sends ${amount} to ${payee}'s bank account. Once sent, it cannot be taken back from here.`
    : `Bank transfers from the platform aren't switched on yet, so no money is sent now. ${amount} for ${payee} is approved and held, and is sent once transfers go live. Once sent, it cannot be taken back from here.`;
}
