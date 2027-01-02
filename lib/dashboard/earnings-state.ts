/**
 * the ONE derivation the expert Earnings page reads an
 * earning or a payout through: which of three buckets a row sits in
 * (Available, Pending, Paid out), the badge word, and the one line under it.
 * Before this module the page showed the machine's vocabulary (READY,
 * BATCHED, PENDING_TRUST) in five tiles and eight filter tabs, and hardcoded
 * the hold-date rule inline.
 *
 * Pure and Prisma-free (type-only imports), so the client page and a unit pin
 * both run it. Nothing here decides legality — `earning-status.ts` owns the
 * transitions; this only names what the rows say.
 */

import { formatInTimeZone } from "date-fns-tz";
import type {
  EarningStatus,
  EarningsHoldReason,
  GatewayPayoutStatus,
  PayoutStatus,
  Prisma,
} from "@prisma/client";
import { MINIMUM_PAYOUT_TEXT } from "@/lib/dashboard/hold-copy";
import { toneBadge, type Tone } from "@/lib/dashboard/money-state";
import { BEFORE_GO_LIVE_CODE } from "@/lib/dashboard/payout-failure-words";
import {
  PAYOUT_CONSTANTS,
  PAYOUTS_PAUSED_MESSAGE,
  PAYOUTS_PAUSED_SHORT,
} from "@/lib/payments/payouts/constants";
import type { PayoutEligibilityReason } from "@/lib/payments/payouts/payout-requirements";
import { TARGET_WINDOWS } from "@/lib/cron/schedule";

export type EarningBucket = "AVAILABLE" | "PENDING" | "PAID_OUT" | "REFUNDED";

/** Earnings a list and its counts show: a free session settles a row of nothing, which is no earning to the expert. */
export const LISTED_EARNINGS = {
  grossAmountPaise: { gt: 0 },
} satisfies Prisma.ExpertEarningsWhereInput;

export const BUCKET_LABEL: Record<EarningBucket, string> = {
  AVAILABLE: "Available",
  PENDING: "Pending",
  PAID_OUT: "Paid out",
  REFUNDED: "Refunded",
};

/**
 * The segmented list's words. The third segment lists EVERY payout with its
 * state (Queued / On its way / Paid / Failed / Returned), so it is "Payouts";
 * the tile keeps "Paid out" for its COMPLETED-only sum (QA #1774 case 3).
 */
export const SEGMENT_LABEL: Record<EarningBucket, string> = {
  ...BUCKET_LABEL,
  PAID_OUT: "Payouts",
};

export interface EarningRowInput {
  status: EarningStatus;
  holdUntilAt: Date | string | null;
  /** The earning's active holds; a DISPUTE one names the payment review. */
  holds?: ReadonlyArray<{ reason: EarningsHoldReason }>;
  expertSharePaise: number;
  refundedSharePaise?: number;
  /** The sponsoring organisation when the booking was org-funded. */
  sponsorOrgName?: string | null;
  /** Paid before the go-live moment, so it is never paid out. */
  practice?: boolean;
}

export interface EarningPresentation {
  bucket: EarningBucket;
  label: string;
  tone: Tone;
  /** The one line under the badge — a date, a reason, never a second state word. */
  line: string;
  /** The hold's release instant for a PENDING row; null otherwise. */
  availableOn: Date | null;
}

export interface DeriveEarningOptions {
  now: Date;
  livePayoutsEnabled: boolean;
  /** The expert's whole READY balance, which decides whether a batch takes any of it. */
  readyPaise: number;
  /** When the expert's batch payouts were created (`batchPayoutTimes`). */
  batchPayoutsCreatedAt: ReadonlyArray<Date | string>;
  /** A gate refuses every payout whatever the balance (`isPayoutBlocked`). */
  payoutBlocked: boolean;
  /** The stop switch is on or the expert is paused; a blocking gate is named first. */
  payoutsPaused: boolean;
  /** What this week's batch takes when the cap per payout leaves the rest for later; null otherwise. */
  nextBatchTakesPaise: number | null;
}

export interface PayoutRowInput {
  status: PayoutStatus;
  amountPaise: number;
  tdsAmountPaise: number;
  netAmountPaise: number | null;
  /** An earlier clawback netted from this payout; 0 when none stands. */
  recoveredPaise: number;
  tdsRateAppliedBps: number | null;
  processedAt: Date | string | null;
  gatewayUtr: string | null;
  /** The gateway holds the payout; until then a PROCESSING payout is only claimed for sending. */
  submitted: boolean;
  /** RazorpayX's own last status for the payout; null until it answers. */
  gatewayStatus: GatewayPayoutStatus | null;
  failureReason: string | null;
  /** 1 for a minted payout, 2 or 3 for a retry of a transient failure. */
  attempt?: number | null;
  /** The approved line for a failure RazorpayX classified (`payoutFailureLines`); null keeps the generic words. */
  failureLine?: string | null;
  /** Set when it was sent to an account the expert has since replaced or removed (`earlierAccountOf`). */
  earlierAccount?: { last4: string | null } | null;
  createdAt: Date | string;
}

export interface PayoutPresentation {
  label: string;
  tone: Tone;
  line: string;
}

export interface MoneyWalk {
  share: number;
  tds: number;
  tdsRateBps: number;
  recovered: number;
  net: number;
}

export interface BucketSums {
  available: number;
  pending: number;
  paidOut: number;
  /** PENDING_TRUST: earned from an organisation not yet verified; in no other tile. */
  awaitingOrg: number;
}

/** The weekly batch window, read from the ticker's schedule (Monday 20:00–23:00 UTC, Tuesday 01:30–04:30 IST). */
export const PAYOUT_BATCH_WINDOW = (() => {
  const window = TARGET_WINDOWS["create-payout-batch"];
  if (window?.weekdayUtc === undefined) {
    throw new Error("create-payout-batch has no weekly window");
  }
  return {
    weekdayUtc: window.weekdayUtc,
    startMinuteUtc: window.startMinuteUtc,
    windowMinutes: window.windowMinutes,
  };
})();

/** Newest rows the page reads with its totals; the owner's older ones come from the history route. */
export const EARNINGS_FETCH_CAP = 200;

/** Payouts are India-only (INR rails), so the dates on this page read in IST. */
export const PAYOUT_ZONE = "Asia/Kolkata";

const toDate = (d: Date | string): Date =>
  d instanceof Date ? d : new Date(d);
const toDateOrNull = (d: Date | string | null | undefined): Date | null =>
  d === null || d === undefined ? null : toDate(d);
const day = (d: Date) => formatInTimeZone(d, PAYOUT_ZONE, "d MMM");
/** A payout-zone day with its weekday, "Tue 26 Jan". */
export const payoutDay = (d: Date) =>
  formatInTimeZone(d, PAYOUT_ZONE, "EEE d MMM");

/**
 * True when a gate before the minimum refuses every batch and instant payout
 * (`payoutEligibilityReason`): no account, an unverified, frozen or new one, a
 * non-resident. The minimum is judged batch by batch instead.
 */
export const isPayoutBlocked = (
  reason: PayoutEligibilityReason | null | undefined,
): boolean =>
  reason !== null &&
  reason !== undefined &&
  reason !== "BELOW_MINIMUM" &&
  reason !== "LIVE_PAYOUTS_OFF";

/** The line under available money while a gate refuses every payout. */
export const BLOCKED_PAYOUT_LINE =
  "Goes into a weekly payout once payouts on your account are active.";

/** The line under available money while the cap per payout spreads it over several weekly payouts. */
export const ABOVE_CAP_PAYOUT_LINE =
  "Goes into a weekly payout, or use Get paid now. When you get paid shows the day.";

/** No batch takes a balance below the minimum, so this line names no day. */
export const BELOW_MINIMUM_PAYOUT_LINE = `Goes into a weekly payout once your available balance reaches ${MINIMUM_PAYOUT_TEXT}.`;

/** The line under a READY earning while payouts are live: the batch that mints it, or none below the minimum. */
export const weeklyPayoutLine = (batch: Date | null) =>
  batch === null
    ? BELOW_MINIMUM_PAYOUT_LINE
    : `Goes into the weekly payout on ${payoutDay(batch)}, or use Get paid now.`;

/** Which of the three expert-facing buckets a status belongs to. */
export function bucketOf(status: EarningStatus): EarningBucket {
  switch (status) {
    case "READY":
    case "BATCHED":
      return "AVAILABLE";
    case "PAID":
      return "PAID_OUT";
    case "REFUNDED":
      return "REFUNDED";
    default:
      return "PENDING";
  }
}

/** A READY earning's line: reserved while payouts are off, no day while a gate refuses or payouts are paused, else the batch that mints it. */
function readyLine(opts: DeriveEarningOptions): string {
  if (!opts.livePayoutsEnabled) return "Reserved for you until payouts begin";
  if (opts.payoutBlocked) return BLOCKED_PAYOUT_LINE;
  if (opts.payoutsPaused) return PAYOUTS_PAUSED_SHORT;
  // Above the cap the rows cannot all share one day; the schedule names each.
  if (opts.nextBatchTakesPaise !== null) return ABOVE_CAP_PAYOUT_LINE;
  if (opts.readyPaise < PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT) {
    return weeklyPayoutLine(null);
  }
  return weeklyPayoutLine(takingBatchAt(opts.now, opts.batchPayoutsCreatedAt));
}

/** A PENDING earning's line: its hold date while ahead, releasing once passed, or waiting on its sessions. */
function pendingLine(availableOn: Date | null, now: Date): string {
  if (!availableOn) return "available after your sessions";
  return availableOn > now
    ? `available on ${day(availableOn)}`
    : "releasing shortly";
}

/** The line under an earning from before the go-live moment. */
export const PRACTICE_EARNING_LINE =
  "A practice booking from before our payments went live. It isn't paid out.";

/** What an earning row says to the expert who earned it. */
export function deriveEarningPresentation(
  e: EarningRowInput,
  opts: DeriveEarningOptions,
): EarningPresentation {
  const bucket = bucketOf(e.status);
  const org = e.sponsorOrgName ?? "the organisation";
  if (e.practice && bucket !== "PAID_OUT" && bucket !== "REFUNDED") {
    return {
      bucket,
      label: "Practice",
      tone: "neutral",
      line: PRACTICE_EARNING_LINE,
      availableOn: null,
    };
  }
  switch (e.status) {
    case "READY":
      return {
        bucket,
        label: "Available",
        tone: "info",
        line: readyLine(opts),
        availableOn: null,
      };
    case "BATCHED":
      // With disbursement off a batched row is reserved at the platform, not
      // in transit (#776 §B); the badge must not imply otherwise.
      return {
        bucket,
        label: opts.livePayoutsEnabled ? "In this week's payout" : "Available",
        tone: "info",
        line: opts.livePayoutsEnabled
          ? "Locked into this week's payout run"
          : "Reserved for you until payouts begin",
        availableOn: null,
      };
    case "PENDING": {
      const availableOn = toDateOrNull(e.holdUntilAt);
      return {
        bucket,
        label: "Pending",
        tone: "neutral",
        line: pendingLine(availableOn, opts.now),
        availableOn,
      };
    }
    case "HELD":
      return {
        bucket,
        label: "On hold",
        tone: "caution",
        // #1771 row 8 — plain words; HELD stays out of AVAILABLE (bucketOf).
        line: e.holds?.some((h) => h.reason === "DISPUTE")
          ? "On hold — payment under review"
          : "Held for account review — support can tell you more",
        availableOn: null,
      };
    case "PENDING_TRUST":
      return {
        bucket,
        label: `Waiting for ${org}`,
        tone: "neutral",
        line: `Waiting for ${org}'s first paid invoice`,
        availableOn: null,
      };
    case "PAID":
      return {
        bucket,
        label: "Paid",
        tone: "success",
        line: "Paid out to your bank",
        availableOn: null,
      };
    case "REFUNDED":
      return {
        bucket,
        label: "Refunded",
        tone: "caution",
        line: "Refunded to the learner.",
        availableOn: null,
      };
  }
}

/** Plain words the page may show for a failed transfer; anything else is the generic line. */
const FAILURE_WORDS: ReadonlyArray<[RegExp, string]> = [
  [
    new RegExp(`^${BEFORE_GO_LIVE_CODE}`),
    "it held practice bookings from before our payments went live, and those aren't paid out",
  ],
  [/name.?mismatch|beneficiary.?name/i, "the account name did not match"],
  [
    /invalid.?(account|ifsc)|account.?(closed|blocked|frozen|invalid)|ifsc/i,
    "your bank details did not match",
  ],
  [
    /bank.?offline|npci|unavailable|timeout|timed out/i,
    "your bank was unavailable",
  ],
  [/insufficient|balance|funds/i, "a delay on our side"],
];
const GENERIC_FAILURE = "we couldn't send this payout";
const KNOWN_FAILURE_OUTPUTS = new Set([
  ...FAILURE_WORDS.map(([, words]) => words),
  GENERIC_FAILURE,
]);

/**
 * A gateway failure string can embed provider ids (the reconcile note does), so
 * the expert sees plain words, never the raw text. Idempotent, so the read
 * can sanitise before the payload leaves the server and the derivation can run
 * again on the client.
 */
export function sanitizePayoutFailure(reason: string | null): string {
  if (!reason) return GENERIC_FAILURE;
  if (KNOWN_FAILURE_OUTPUTS.has(reason)) return reason;
  return FAILURE_WORDS.find(([re]) => re.test(reason))?.[1] ?? GENERIC_FAILURE;
}

/**
 * What a payee is told when the bank returns a payout that had completed: the
 * account it went to is paused, and how payouts to it resume, or that an
 * organisation's current account gets the money instead.
 */
export const PAYOUT_ACCOUNT_PAUSED_NOTICE = {
  EXPERT:
    "the amount is back in your balance and payouts to that account are paused; check its details or choose another account, then contact support to resume",
  ORG: "the amount is back in your balance and payouts to that account are paused; confirm or correct the bank details on the Payouts page to resume",
  ORG_EARLIER:
    "it had gone to the bank account you had before; the amount is back in your balance and joins the next payout, to your current account",
} as const;
const PAUSED_NOTICES = new Set<string>(
  Object.values(PAYOUT_ACCOUNT_PAUSED_NOTICE),
);

/** One plain clause for a failed or returned payout in an email or bell; never the gateway text. */
export function payoutNoticeReason(
  kind: "FAILED" | "REVERSED",
  raw: string | null | undefined,
): string {
  if (kind === "FAILED") return sanitizePayoutFailure(raw ?? null);
  return raw && PAUSED_NOTICES.has(raw)
    ? raw
    : "the amount is back in your balance";
}

/** The words for a payout that exists but has not reached the bank; PENDING waits for a person. */
export const UNSENT_PAYOUT_WORDS = {
  PENDING: {
    label: "Being reviewed",
    tone: "neutral",
    line: "Our team is checking this payout before it's sent.",
  },
  APPROVED: {
    label: "Approved",
    tone: "neutral",
    line: "Approved and waiting to be sent.",
  },
  PROCESSING: { label: "On its way", tone: "info", line: "Sent to your bank" },
  SENDING: {
    label: "Being sent",
    tone: "info",
    line: "Being sent to your bank.",
  },
} as const satisfies Record<string, PayoutPresentation>;

/** Which words a PROCESSING payout reads. */
export type ProcessingPayoutStage = Exclude<
  keyof typeof UNSENT_PAYOUT_WORDS,
  "PENDING"
>;

/**
 * A PROCESSING payout by RazorpayX's own status: "Sent to your bank" only on its
 * report of processing or processed, or, with no status stored, once a first attempt
 * holds the payout. A retry is newer than the stored status, so it waits for RazorpayX's report.
 */
export function processingPayoutStage(p: {
  gatewayStatus: GatewayPayoutStatus | null;
  submitted: boolean;
  attempt?: number | null;
}): ProcessingPayoutStage {
  switch (p.gatewayStatus) {
    case null:
      return p.submitted && (p.attempt ?? 1) <= 1 ? "PROCESSING" : "SENDING";
    case "PENDING":
    case "QUEUED":
    case "SCHEDULED":
      return "APPROVED";
    case "PROCESSING":
    case "PROCESSED":
      return "PROCESSING";
    default:
      // A terminal answer the local row has not followed yet: never "sent".
      return "SENDING";
  }
}

/** A payout row as the expert reads it: whether the gateway holds it, never the gateway's id. */
export function withSubmittedFlag<
  T extends { providerPayoutId: string | null },
>(row: T): Omit<T, "providerPayoutId"> & { submitted: boolean } {
  const { providerPayoutId, ...rest } = row;
  return { ...rest, submitted: providerPayoutId !== null };
}

/** Only RazorpayX's own report puts a payout on its way; the stages are those of `processingPayoutStage`. */
const TO_EARLIER_ACCOUNT: Record<ProcessingPayoutStage, string> = {
  APPROVED: "Approved and waiting to be sent to",
  SENDING: "Being sent to",
  PROCESSING: "On its way to",
};

const earlierAccountWords = ({ last4 }: { last4: string | null }) =>
  ["the account you had before", last4 && `ending ${last4}`]
    .filter(Boolean)
    .join(", ");

/** What a payout row says to the expert it pays. */
export function derivePayoutPresentation(
  p: PayoutRowInput,
): PayoutPresentation {
  switch (p.status) {
    case "PENDING":
    case "APPROVED":
      return UNSENT_PAYOUT_WORDS[p.status];
    case "PROCESSING": {
      const stage = processingPayoutStage(p);
      const words = UNSENT_PAYOUT_WORDS[stage];
      if (!p.earlierAccount) return words;
      return {
        ...words,
        line: `${TO_EARLIER_ACCOUNT[stage]} ${earlierAccountWords(p.earlierAccount)}. If the bank sends it back, we pay your current account.`,
      };
    }
    case "COMPLETED": {
      const at = toDateOrNull(p.processedAt) ?? toDate(p.createdAt);
      const utr = p.gatewayUtr ? ` · UTR ${p.gatewayUtr}` : "";
      const to = p.earlierAccount
        ? ` to ${earlierAccountWords(p.earlierAccount)}`
        : "";
      return {
        label: "Paid",
        tone: "success",
        line: `Paid ${day(at)}${to}${utr}`,
      };
    }
    case "FAILED":
      return {
        label: "Failed",
        tone: "warning",
        line:
          p.failureLine ??
          `${capitalise(sanitizePayoutFailure(p.failureReason))}; it goes out with the next weekly payout`,
      };
    case "CANCELLED":
      return {
        label: "Cancelled",
        tone: "neutral",
        line: "Cancelled before it was sent — the money stays in your balance",
      };
    case "REVERSED":
      return {
        label: "Returned by your bank",
        tone: "critical",
        line:
          p.failureLine ??
          "Your bank sent the transfer back — check your account details",
      };
  }
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The start of the batch window that takes money available at `at`: the window still open, else the next one. */
export function nextPayoutBatchAt(at: Date): Date {
  const { weekdayUtc, startMinuteUtc, windowMinutes } = PAYOUT_BATCH_WINDOW;
  const start = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) +
      startMinuteUtc * 60_000,
  );
  start.setUTCDate(
    start.getUTCDate() - ((start.getUTCDay() - weekdayUtc + 7) % 7),
  );
  if (start > at) start.setUTCDate(start.getUTCDate() - 7);
  if (at.getTime() >= start.getTime() + windowMinutes * 60_000) {
    start.setUTCDate(start.getUTCDate() + 7);
  }
  return start;
}

/**
 * The batch that takes money available at `at`. A window that has already minted
 * this expert's batch payout takes no more, as `createPayoutBatchSlice` skips them.
 */
export function takingBatchAt(
  at: Date,
  batchPayoutsCreatedAt: ReadonlyArray<Date | string>,
): Date {
  const start = nextPayoutBatchAt(at);
  const minted = batchPayoutsCreatedAt.some(
    (createdAt) => new Date(createdAt).getTime() >= start.getTime(),
  );
  return minted ? new Date(start.getTime() + 7 * 24 * 60 * 60_000) : start;
}

/** When the expert's batch payouts were created; an instant payout does not spend a window. */
export const batchPayoutTimes = (
  payouts: ReadonlyArray<{ isInstant: boolean; createdAt: Date | string }>,
): Array<Date | string> =>
  payouts.filter((p) => !p.isInstant).map((p) => p.createdAt);

/** The Available tile's subtitle: flag-aware, so the page never implies money is moving when it is not. */
export function nextPayoutCopy(
  now: Date,
  livePayoutsEnabled: boolean,
  payoutBlocked: boolean,
  payoutsPaused: boolean,
): string {
  if (!livePayoutsEnabled) {
    return "Payouts begin at launch — your balance is safe with us";
  }
  // A gate before the minimum refuses every batch, so no Tuesday is named.
  if (payoutBlocked) return BLOCKED_PAYOUT_LINE;
  if (payoutsPaused) return PAYOUTS_PAUSED_MESSAGE;
  // The Monday 20:00 UTC window opens at 01:30 on Tuesday in the payout zone.
  return `Weekly payouts go out on Tuesday, or get paid now once a day · next: ${payoutDay(nextPayoutBatchAt(now))}`;
}

/**
 * A FAILED payout keeps the amounts it was submitted with, in case the gateway
 * confirms it late; nothing was withheld, so the expert is shown none of them.
 */
export function shownToExpert<
  T extends Pick<
    PayoutRowInput,
    "status" | "tdsAmountPaise" | "netAmountPaise" | "tdsRateAppliedBps"
  > & { tdsFinancialYear: string | null },
>(payout: T): T {
  if (payout.status !== "FAILED") return payout;
  return {
    ...payout,
    tdsAmountPaise: 0,
    netAmountPaise: null,
    tdsRateAppliedBps: null,
    tdsFinancialYear: null,
  };
}

/**
 * What a payout row is worth to the bank. `netAmountPaise` is null until the
 * payout is staged and on the cancelled and returned ones, so the fallback is
 * the same arithmetic the row and the tile use.
 */
export const payoutNet = (
  p: Pick<
    PayoutRowInput,
    "amountPaise" | "tdsAmountPaise" | "netAmountPaise" | "recoveredPaise"
  >,
): number =>
  p.netAmountPaise ?? p.amountPaise - p.tdsAmountPaise - p.recoveredPaise;

/** Share → TDS at the stamped rate (s.194-O) → net, for the walk sheet. */
export function moneyWalk(p: PayoutRowInput): MoneyWalk {
  return {
    share: p.amountPaise,
    tds: p.tdsAmountPaise,
    tdsRateBps: p.tdsRateAppliedBps ?? 0,
    recovered: p.recoveredPaise,
    net: payoutNet(p),
  };
}

/** The soonest future hold among Pending rows; trust-parked rows wait on the organisation, not a date. */
export function nextClearDate(
  rows: ReadonlyArray<Pick<EarningRowInput, "status" | "holdUntilAt">>,
  now: Date,
): Date | null {
  let soonest: Date | null = null;
  for (const row of rows) {
    if (row.status === "PENDING_TRUST" || !row.holdUntilAt) continue;
    const at = toDate(row.holdUntilAt);
    if (at > now && (!soonest || at < soonest)) soonest = at;
  }
  return soonest;
}

/** What the expert will actually receive from a row: the share less what was refunded. */
const netShare = (e: EarningRowInput) =>
  e.expertSharePaise - (e.refundedSharePaise ?? 0);

/** The tile sums; Paid out is what reached the bank, after TDS. */
export function sumEarningBuckets(
  rows: ReadonlyArray<EarningRowInput>,
  payouts: ReadonlyArray<PayoutRowInput>,
): BucketSums {
  const sums: BucketSums = {
    available: 0,
    pending: 0,
    paidOut: 0,
    awaitingOrg: 0,
  };
  for (const row of rows) {
    const bucket = bucketOf(row.status);
    if (row.status === "PENDING_TRUST") sums.awaitingOrg += netShare(row);
    else if (bucket === "AVAILABLE") sums.available += netShare(row);
    else if (bucket === "PENDING") sums.pending += netShare(row);
  }
  for (const p of payouts) {
    if (p.status === "COMPLETED") sums.paidOut += moneyWalk(p).net;
  }
  return sums;
}

/** `StatusBadge` props for either presentation. */
export const presentationBadge = (p: { tone: Tone; label: string }) =>
  toneBadge(p.tone, p.label);
