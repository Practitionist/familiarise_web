/** Payouts in words: when each covers, where it stands, and what each earning is waiting for. */
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import type { Tone } from "@/lib/ui/tone";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import {
  ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS,
  ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE as ABOVE,
  ORG_PAYOUT_PLATFORM_APPROVAL_DAYS as DAYS,
} from "@/lib/payments/payouts/payout-requirements";
import type { OnePayout, PayoutFacts, Readiness } from "./payout-api";

const INDIA = "Asia/Kolkata";

/** "1 to 31 December", or both months, or both years, where they differ. */
export function periodWords(payout: {
  periodStart: string;
  periodEnd: string;
}): string {
  // The end is the first moment the payout leaves out.
  const last = new Date(Date.parse(payout.periodEnd) - 1);
  const day = (at: string | Date, pattern: string) =>
    formatInViewerZone(at, INDIA, pattern);
  const from = payout.periodStart;
  const end = day(last, "d MMMM");
  if (day(from, "yyyy") !== day(last, "yyyy")) {
    return `${day(from, "d MMMM yyyy")} to ${day(last, "d MMMM yyyy")}`;
  }
  if (day(from, "MMMM") !== day(last, "MMMM")) {
    return `${day(from, "d MMMM")} to ${end}`;
  }
  return day(from, "d") === day(last, "d")
    ? end
    : `${day(from, "d")} to ${end}`;
}

/** Where a payout stands. `live` is false while no bank transfer is being sent. */
export function payoutState(
  p: Pick<
    PayoutFacts,
    "status" | "platformApprovalRequiredAt" | "platformHeldAt"
  >,
  live: boolean,
): { label: string; tone: Tone } {
  if (p.platformHeldAt && (p.status === "PENDING" || p.status === "APPROVED")) {
    return { label: "We’re checking it", tone: "caution" };
  }
  switch (p.status) {
    case "PENDING":
      return p.platformApprovalRequiredAt
        ? { label: "We’re checking it", tone: "caution" }
        : { label: "Waiting for approval", tone: "caution" };
    case "APPROVED":
      return { label: "Approved", tone: "info" };
    case "PROCESSING":
      return live
        ? { label: "On its way", tone: "info" }
        : { label: "Approved", tone: "info" };
    case "COMPLETED":
      return { label: "Paid", tone: "success" };
    case "FAILED":
      return { label: "Didn’t go through", tone: "critical" };
    case "REVERSED":
      return { label: "Sent back by the bank", tone: "critical" };
    case "CANCELLED":
      return { label: "Cancelled", tone: "neutral" };
  }
}

const CHANGE_DAYS = ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS / 86_400_000;

/** Why Familiarise checks this payout too, to follow "because". */
export function whyWeCheck(
  needs: NonNullable<OnePayout["needsFamiliarise"]>,
): string {
  if (needs.why === "account-changed") {
    return `it was prepared within ${CHANGE_DAYS} days of a change of bank account`;
  }
  return needs.recentPaise > 0
    ? `you already have ${rupees(needs.recentPaise)} approved, or paid in the last ${DAYS} days, and this takes it above ${ABOVE}`
    : `it’s above ${ABOVE}`;
}

/** Which payouts Familiarise checks, for one already approved here. */
export const WHAT_WE_CHECK = `We check a payout ourselves too when it takes you above ${ABOVE}, counting what is approved and not paid yet and what you were paid in the last ${DAYS} days, or when it was prepared within ${CHANGE_DAYS} days of a change of bank account.`;

export const PAYOUT_STATES = [
  { value: "any", label: "Any status" },
  { value: "waiting", label: "Waiting for approval" },
  { value: "moving", label: "On its way" },
  { value: "paid", label: "Paid" },
  { value: "failed", label: "Didn’t go through" },
  { value: "cancelled", label: "Cancelled" },
];

/** An earning's status, by what the organisation waits for. */
const EARNING_STATES: Record<string, { label: string; tone: Tone }> = {
  PENDING: { label: "Refund window", tone: "caution" },
  HELD: { label: "On hold", tone: "caution" },
  PENDING_TRUST: { label: "Waiting for the payer", tone: "caution" },
  READY: { label: "Ready", tone: "info" },
  BATCHED: { label: "In a payout", tone: "info" },
  PAID: { label: "Paid", tone: "success" },
  REFUNDED: { label: "Refunded", tone: "neutral" },
};

export const earningState = (status: string): { label: string; tone: Tone } =>
  EARNING_STATES[status] ?? { label: "Being checked", tone: "neutral" };

/** A booking paid before the go-live moment, whatever its status. */
export const PRACTICE_EARNING_STATE = {
  label: "Practice",
  tone: "neutral",
} as const satisfies { label: string; tone: Tone };

export const EARNING_FILTERS = [
  { value: "any", label: "Any status" },
  ...Object.entries(EARNING_STATES).map(([value, { label }]) => ({
    value,
    label,
  })),
];

/** What each earning status means, for the line under the list. */
export const EARNING_MEANS: Record<string, string> = {
  PENDING:
    "The learner can still ask for their money back, or the sessions aren’t finished.",
  HELD: "Someone is looking into the payment, such as a card dispute.",
  PENDING_TRUST:
    "Another organisation is paying for this booking. We release it once that organisation is checked or has paid its first invoice.",
  READY: "It joins the next payout.",
  BATCHED: "It’s part of a payout that hasn’t reached your bank yet.",
  PAID: "It reached your bank, less the tax we deducted (TDS).",
  REFUNDED: "The learner got their money back, so there’s nothing to pay out.",
};

export type NotReady =
  | "nothing"
  | "refunds"
  | "paused"
  | "no-account"
  | "checking-account"
  | "stopped"
  | "waiting";

/** The first thing that keeps a payout from being prepared; null when nothing does. */
export function notReady(r: Readiness, now = Date.now()): NotReady | null {
  if (r.bookings === 0) return "nothing";
  if (r.amountPaise <= 0) return "refunds";
  if (r.paused) return "paused";
  if (!r.account) return "no-account";
  if (r.account.stopped) return "stopped";
  if (r.account.status !== "VERIFIED") return "checking-account";
  const { waitsUntil } = r.account;
  return waitsUntil && Date.parse(waitsUntil) > now ? "waiting" : null;
}
