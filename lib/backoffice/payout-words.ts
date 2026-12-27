/**
 * What the Payouts pages say about a payout, on either rail: where its money is
 * by what the row proves, and why a person has to approve it. Client-safe: no
 * Prisma client.
 */

import type {
  EarningsHoldReason,
  GatewayPayoutStatus,
  PayoutHoldGate,
  PayoutStatus,
} from "@prisma/client";

import type { PayoutDetail } from "@/lib/backoffice/payout-detail-schema";
import type { Tone } from "@/lib/ui/tone";
import {
  ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS,
  ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE,
  ORG_PAYOUT_PLATFORM_APPROVAL_DAYS,
  type OrgPayoutPlatformReview,
} from "@/lib/payments/payouts/payout-requirements";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

export interface PayoutPlaceInput {
  status: PayoutStatus;
  gatewayStatus: GatewayPayoutStatus | null;
  sendStartedAt: string | null;
  needsReconciliationAt: string | null;
}

export interface PayoutPlace {
  label: string;
  tone: Tone;
}

/**
 * Where the money is. "With the bank" only when the gateway itself says so: a
 * claimed payout is PROCESSING before anything leaves.
 */
export function payoutPlace(p: PayoutPlaceInput): PayoutPlace {
  switch (p.status) {
    case "PENDING":
      return { label: "Waiting for approval", tone: "warning" };
    case "APPROVED":
      return { label: "Approved, not sent", tone: "info" };
    case "COMPLETED":
      return { label: "Paid", tone: "success" };
    case "FAILED":
      return { label: "Failed", tone: "critical" };
    case "CANCELLED":
      return { label: "Cancelled", tone: "neutral" };
    case "REVERSED":
      return { label: "Came back", tone: "critical" };
    case "PROCESSING":
      if (p.needsReconciliationAt)
        return { label: "No clear answer", tone: "critical" };
      if (p.gatewayStatus === "PROCESSING" || p.gatewayStatus === "PROCESSED")
        return { label: "With the bank", tone: "info" };
      return p.sendStartedAt || p.gatewayStatus
        ? { label: "Asked for, not confirmed", tone: "info" }
        : { label: "Being sent", tone: "info" };
  }
}

/** Each reason in a few words, for a list, and what to look at, for the payout's page. */
export const HOLD_GATE_WORDS: Record<
  PayoutHoldGate,
  { short: string; check: string }
> = {
  FIRST_PAYOUT: {
    short: "First payout to them",
    check: "Check that the account is in their own name.",
  },
  ACCOUNT_CHANGED: {
    short: `Their bank account changed in the ${ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS / 86_400_000} days before`,
    check: "Check that the change was really theirs.",
  },
  ABOVE_AUTO_LIMIT: {
    short: "Above the amount that goes by itself",
    check: "Every payout above that limit waits for a person.",
  },
  THREE_TIMES_LARGEST: {
    short: "More than 3 times their largest so far",
    check: "Check that the sessions in it look right.",
  },
  ABOVE_PAYOUT_CAP: {
    short: "Above the most that goes in one payout",
    check: "One session in it is worth more than that limit by itself.",
  },
};

type WaitingPayout = Pick<PayoutDetail, "amountPaise" | "dailyCaps">;
type DailyCap = WaitingPayout["dailyCaps"][number];

const DAILY_CAP_WORDS: Record<DailyCap["cap"], { name: string; to: string }> = {
  EXPERT_DAILY_CAP: { name: "The day’s limit for one expert", to: "to them" },
  PLATFORM_DAILY_CAP: { name: "The day’s limit for all experts", to: "out" },
};

/** One of the day's limits an approved payout is over: its amount, what the day has sent, and whether it can ever go by itself. */
export function dailyCapWait(
  payout: WaitingPayout,
  { cap, limitPaise, sentTodayPaise }: DailyCap,
): { name: string; limit: string; sent: string; until: string } {
  const { name, to } = DAILY_CAP_WORDS[cap];
  const overADay = (limit: number) => payout.amountPaise > limit;
  let until = " It waits for a day with enough room.";
  if (overADay(limitPaise))
    until =
      " This payout is more than a whole day’s limit, so it never goes by itself.";
  // Another limit already holds it for good.
  else if (payout.dailyCaps.some((other) => overADay(other.limitPaise)))
    until = "";
  return {
    name,
    limit: rupees(limitPaise),
    sent: `${sentTodayPaise === 0 ? "Nothing" : rupees(sentTodayPaise)} has gone ${to} today.`,
    until,
  };
}

const NO_REASON = "No reason was recorded for this one";

/** The line under a waiting payout: every recorded reason. */
export const holdGatesLine = (gates: readonly PayoutHoldGate[]): string =>
  gates.length > 0
    ? gates.map((gate) => HOLD_GATE_WORDS[gate].short).join(" · ")
    : NO_REASON;

/** Why an organisation's payout needs us as well as the organisation. */
export function platformReviewLine(
  review: OrgPayoutPlatformReview | null,
): string {
  if (!review)
    return "It needed our check when the organisation approved it. Neither rule applies to it any more.";
  if (review.why === "account-changed")
    return `It was made within ${ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS / 86_400_000} days of a change to their bank account.`;
  return review.recentPaise > 0
    ? `With ${rupees(review.recentPaise)} in their other payouts, it takes them above ${ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE} in ${ORG_PAYOUT_PLATFORM_APPROVAL_DAYS} days.`
    : `It is above ${ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE}, the most they can take in ${ORG_PAYOUT_PLATFORM_APPROVAL_DAYS} days without us.`;
}

/** Who or what is holding an expert's pay back. */
export const HOLD_REASON_WORDS: Record<EarningsHoldReason, string> = {
  DISPUTE: "A bank dispute is open",
  MODERATION: "The account was suspended or banned",
  OPERATOR: "Held by an admin",
  OVERAGE: "An extra session on this payment is still unpaid",
  SUPPORT_CASE: "Held on a support case",
};

/** The holds a person may lift here; the others end when what caused them settles. */
export const LIFTABLE_HOLDS: ReadonlySet<EarningsHoldReason> = new Set([
  "OPERATOR",
  "MODERATION",
] as const);
