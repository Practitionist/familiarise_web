/**
 * Plain-English copy for money that is waiting rather than moving: the
 * new-expert hold, earnings awaiting an organisation, a payout parked while
 * live transfers are off, and the org "Paid out" tile. Pure and Prisma-free so
 * client pages and tests both import it; every number is read from
 * `PAYOUT_CONSTANTS`, never written twice.
 */

import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";
import { formatCurrencyAmount } from "@/utils/formatting";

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

/** Why a new expert's earnings clear later: the extra days last until both the tenure and the share are reached. */
export function newExpertHoldCopy(): string {
  const {
    NEW_EXPERT_EXTRA_HOLD_DAYS: days,
    NEW_EXPERT_TENURE_DAYS: tenure,
    NEW_EXPERT_LIFETIME_SHARE_PAISE: share,
  } = PAYOUT_CONSTANTS;
  return `New experts have ${days} extra days added to each hold, until ${tenure} days have passed since your first paid booking and you have earned ${rupees(share)}.`;
}

/** The organisation Payouts page while ENABLE_LIVE_PAYOUTS is off. */
export const ORG_PAYOUTS_PARKED_COPY =
  "Bank transfers from the platform aren't switched on yet. Approved payouts are calculated and held for you, not failed, and are sent as soon as transfers go live.";

export interface PayoutBatchConfirmCopy {
  title: string;
  description: string;
  confirmLabel: string;
}

/** The "Create payout batch" confirmation; while live payouts are off it says nothing is sent. */
export function payoutBatchConfirmCopy(
  livePayoutsEnabled: boolean,
): PayoutBatchConfirmCopy {
  return livePayoutsEnabled
    ? {
        title: "Create a payout batch?",
        description:
          "This rolls every settled earning from the last 30 days into one batch for the next payout run. It can't be undone from here.",
        confirmLabel: "Create batch",
      }
    : {
        title: "Create a held payout batch?",
        description:
          "Bank transfers from the platform aren't switched on yet, so no money is sent now. This rolls every settled earning from the last 30 days into one batch and holds it. The batch still needs an Owner or Billing admin's approval, and is sent once transfers go live. It can't be undone from here.",
        confirmLabel: "Create held batch",
      };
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

/** What happens to an organisation's payout batch once it is approved. */
export const approvedBatchCopy = (livePayoutsEnabled: boolean): string =>
  livePayoutsEnabled
    ? "An approved batch is paid in the next payout run."
    : "Bank transfers from the platform aren't switched on yet, so an approved batch is held and is sent once transfers go live.";

/** The org "Paid out (after TDS)" tile's second line. */
export function paidOutHint(payoutCount: number, tdsPaise: number): string {
  const count = `${payoutCount} payouts`;
  return tdsPaise > 0
    ? `${count} · ${formatCurrencyAmount(tdsPaise, "INR")} TDS withheld`
    : count;
}
