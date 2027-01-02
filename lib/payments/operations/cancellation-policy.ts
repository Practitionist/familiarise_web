/**
 * Cancellation/refund policy — the pure maths, and nothing else.
 *
 * The terms that govern a booking are typed, versioned rows since #1499
 * (`CancellationPolicy` + `CancellationPolicyTier`), pointed at by
 * `Appointment.cancellationPolicyId`. A published version is immutable, so an org
 * or the platform editing its ladder later never retroactively changes a buyer's
 * terms — the same guarantee the old `Json` snapshot gave, now with FK integrity
 * and per-org tiers behind it.
 *
 * This module stays free of Prisma on purpose: it is imported by the cancel routes,
 * the trial and event refund paths and the support context, and it is unit-tested
 * with no mocks. Loading a policy row is `cancellation-policy-store.ts`; turning one
 * into money is here.
 */

import {
  payersShare,
  type PlanPayers,
  returnedShares,
} from "@/lib/payments/operations/plan-payers";

/** One rung of a notice ladder, in the units the API and the UI speak. */
export interface RefundTier {
  /** Tier applies when the booking starts at least this many hours away. */
  hoursBefore: number;
  /** Percentage of the paid amount refunded; may carry two decimals. */
  refundPct: number;
}

/** A loaded policy version, flattened to what the maths needs. */
export interface CancellationPolicyTerms {
  /** The row these terms came from; null for the built-in platform fallback. */
  policyId: string | null;
  source: "PLATFORM" | "ORG";
  version: number;
  tiers: RefundTier[];
  /**
   * What a cancellation that was not the buyer's choice refunds: always
   * `EXPERT_INITIATED_PCT` for a booking; only the back-office override
   * door quotes another figure through it.
   */
  expertInitiatedPct: number;
}

/** An expert, admin or host-org cancel refunds the buyer in full; no ladder changes that. */
export const EXPERT_INITIATED_PCT = 100;

// Industry-standard defaults (Calendly/Cal.com-style): full refund a day out,
// half inside the day, nothing inside two hours. Expert-initiated is
// always 100% — the buyer did nothing wrong.
export const PLATFORM_DEFAULT_TIERS: RefundTier[] = [
  { hoursBefore: 24, refundPct: 100 },
  { hoursBefore: 2, refundPct: 50 },
  { hoursBefore: 0, refundPct: 0 },
];

const hoursText = (h: number) => `${h} hour${h === 1 ? "" : "s"}`;
const leaveShare = (pct: number) =>
  pct >= 100 ? "in full" : pct === 50 ? "half" : pct <= 0 ? "not" : `${pct}%`;

/** A class leave on a ladder in one sentence, highest notice first. */
export function classLeaveRule(tiers: readonly RefundTier[]): string {
  const sorted = [...tiers].sort((a, b) => b.hoursBefore - a.hoursBefore);
  const parts = sorted.map((tier, i) => {
    const above = sorted[i - 1];
    const share = leaveShare(tier.refundPct);
    if (!above) {
      if (tier.hoursBefore === 0) return share;
      const notice =
        tier.hoursBefore === 1 ? "1 hour's" : `${tier.hoursBefore} hours'`;
      return `${share} with ${notice} notice`;
    }
    return tier.hoursBefore === 0
      ? `${share} within ${hoursText(above.hoursBefore)}`
      : `${share} from ${tier.hoursBefore} to ${hoursText(above.hoursBefore)}`;
  });
  const joined =
    parts.length <= 2
      ? parts.join(" and ")
      : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  if (joined === "not")
    return "Leave any time: remaining sessions are not refunded.";
  return `Leave any time: each remaining session is refunded ${joined}.`;
}

/** A class leave on the platform ladder in one sentence, printed by every class surface before a seat is bought. */
export const CLASS_LEAVE_RULE = classLeaveRule(PLATFORM_DEFAULT_TIERS);

/**
 * The ladder every booking falls back to: a booking with no policy row, a booking
 * sold before #1499, and an org that has never published its own.
 */
export const PLATFORM_DEFAULT_TERMS: CancellationPolicyTerms = {
  policyId: null,
  source: "PLATFORM",
  version: 1,
  tiers: PLATFORM_DEFAULT_TIERS,
  expertInitiatedPct: EXPERT_INITIATED_PCT,
};

/**
 * A webinar seat cancelled at least this many hours before the start refunds
 * in full; inside it the seat is refused. The host sets 24–168 h on the plan;
 * null means this default. A class seat is priced on the ladder instead.
 */
export const EVENT_REFUND_WINDOW_HOURS_DEFAULT = 24;
export const EVENT_REFUND_WINDOW_HOURS_MAX = 168;

/** The seat's own snapshot, else the plan's value, else the default. */
export function eventRefundWindowHours(
  seatSnapshot: number | null | undefined,
  planValue: number | null | undefined,
): number {
  return seatSnapshot ?? planValue ?? EVENT_REFUND_WINDOW_HOURS_DEFAULT;
}

/** A version may not carry more rungs than this — see `validateTierLadder`. */
export const MAX_POLICY_TIERS = 6;

/**
 * Whether a percentage carries at most two decimal places, i.e. whether it
 * survives the `Math.round(pct * 100)` that stores it as basis points.
 *
 * The obvious test, `Math.round(v * 100) !== v * 100`, rejects perfectly legal
 * percentages: `0.07 * 100` is `7.000000000000001` in IEEE 754, so a 0.07% rung
 * an OWNER typed was refused as "more than two decimal places". Compare against
 * a tolerance instead — 1e-6 basis points is far below anything a percentage can
 * legitimately mean, and far above the representation error (#1513 review).
 */
export function isTwoDecimalPercent(v: number): boolean {
  const bps = v * 100;
  return Number.isFinite(bps) && Math.abs(bps - Math.round(bps)) < 1e-6;
}

/** Basis-point rows as stored → the percent tiers the maths and the API use. */
export function tiersFromBps(
  rows: { hoursBefore: number; refundBps: number }[],
): RefundTier[] {
  return rows.map((row) => ({
    hoursBefore: row.hoursBefore,
    refundPct: row.refundBps / 100,
  }));
}

/**
 * The one ladder rule, shared by the Zod body schema, the publish helper and the
 * seed, so a ladder that the editor accepts cannot be one the quote cannot read.
 * Returns null when the ladder is valid, or the reason it is not.
 *
 * The last rung must be exactly `hoursBefore: 0` because `computeRefundPct` walks
 * the rungs downwards and returns 0 if it falls off the end — a ladder that stops
 * at 2 hours would silently mean "nothing inside two hours" without ever saying so.
 */
export function validateTierLadder(tiers: RefundTier[]): string | null {
  if (tiers.length < 1) return "A policy needs at least one tier";
  if (tiers.length > MAX_POLICY_TIERS)
    return `A policy may not have more than ${MAX_POLICY_TIERS} tiers`;
  const sorted = [...tiers].sort((a, b) => b.hoursBefore - a.hoursBefore);
  for (const [index, tier] of sorted.entries()) {
    if (!Number.isInteger(tier.hoursBefore) || tier.hoursBefore < 0)
      return "Each tier's notice must be a whole number of hours, zero or more";
    if (tier.refundPct < 0 || tier.refundPct > 100)
      return "Each tier's refund must be between 0 and 100 percent";
    if (!isTwoDecimalPercent(tier.refundPct))
      return "A refund percentage may carry at most two decimal places";
    if (index > 0 && sorted[index - 1].hoursBefore === tier.hoursBefore)
      return "Two tiers may not share the same notice period";
  }
  if (sorted[sorted.length - 1].hoursBefore !== 0)
    return "The last tier must start at 0 hours so every cancellation is covered";
  return null;
}

/**
 * Percentage of the paid amount to refund for a cancellation `hoursUntilStart`
 * hours before the booking starts. Negative hours (already started/past)
 * refund nothing unless expert-initiated.
 */
export function computeRefundPct(
  terms: CancellationPolicyTerms | null | undefined,
  hoursUntilStart: number,
  isExpertInitiated: boolean,
): number {
  const policy = terms ?? PLATFORM_DEFAULT_TERMS;
  if (isExpertInitiated) return policy.expertInitiatedPct;
  if (hoursUntilStart < 0) return 0;
  // Tiers sorted descending by hoursBefore; first tier whose threshold the
  // cancellation clears wins.
  const sorted = [...policy.tiers].sort(
    (a, b) => b.hoursBefore - a.hoursBefore,
  );
  for (const tier of sorted) {
    if (hoursUntilStart >= tier.hoursBefore) return tier.refundPct;
  }
  return 0;
}

/** A placed plan session as a cancel prices it, in epoch ms. */
export interface ScheduledStart {
  /** Absent on a quote stored before it was kept, whose starts name their sessions. */
  sessionId?: string;
  /** When it really starts; a released one still without a new time sits past every placed one. */
  startsAt: number;
  /** The instant its notice is measured to: its start, capped by the shortest notice the learner gave when moving it. */
  noticeAt: number;
}

/** Everything the quote needs, all of it read off `BookingRefundContext`. */
export interface BookingRefundQuoteInput {
  /** The terms loaded from the booking's policy row; null falls back to platform. */
  policy: CancellationPolicyTerms | null;
  /** Null when the booking has no undelivered session left. */
  hoursUntilNextSession: number | null;
  /** Slots of any status on the booking; zero means none was ever scheduled. */
  slotsTotal: number;
  /** Sessions still owed to the buyer — the proration numerator. */
  sessionsRemaining: number;
  /** Only a mentorship prorates; every other booking refunds off the whole price. */
  isMentorship: boolean;
  isExpertInitiated: boolean;
  /** #1500 — the whole booking was paid with referral/free credit (`free_`, amount 0). */
  isFreeCreditFunded: boolean;
  /** Gross captured on the booking's payment, in paise. */
  grossPaise: number;
  /** Gross less anything already given back. */
  refundablePaise: number;
  /**
   * the plan entitlement a mentorship was sold as. Null or absent
   * means the plan is unknown (a pre-Z2 row) and the quote falls back to the
   * allocated-slot proration above.
   */
  sessionsTotal?: number | null;
  /** Sessions a support refund already removed and paid for (0 off a plan); never quoted again. */
  sessionsRefunded: number;
  /** #1766 — sessions delivered (COMPLETED or UNVERIFIED). */
  sessionsCompleted?: number;
  /** One entry per session priced at a notice tier. */
  scheduledStarts?: ScheduledStart[];
  /**
   * Mentorships only: what single sessions of this payment already got back
   * (a voided session refunded one unit), netted so no session refunds twice.
   */
  alreadyRefundedPaise?: number;
  /** Mentorships only: sessions a platform problem voided and no refund paid by name; the ones the plan has not made up come back in full. */
  outageVoids?: number;
  /** Mentorships only: sessions the expert confirmedly missed and no refund paid by name; they come back in full the same way. */
  expertAbsentVoids?: number;
  /** The instant the notice is measured from; defaults to now. */
  nowMs?: number;
  /** Mentorships only: who else pays for its extra sessions. Absent when the payment is the whole price. */
  payers?: PlanPayers;
  /**
   * The booking holds a voided session its cancel settles (`unsettledVoidIds`): not delivered and
   * not the buyer's doing, so it comes back in full whoever cancels. A plan prices its voids as unused sessions.
   */
  unsettledVoid?: boolean;
}

export interface BookingRefundQuote {
  /** What the booking actually settles at, after the #1500 credit rule. */
  refundPct: number;
  /**
   * What the notice ladder alone answered, before the credit rule rounded it up.
   * Surfaced rather than recomputed so the refund reason can name the real tier
   * without a second implementation of the ladder.
   */
  tierRefundPct: number;
  /** The notice the tier table was asked about; infinite when never scheduled. */
  noticeHours: number;
  /** The undelivered share of the price, before the tier percentage. */
  proratedBasePaise: number;
  /** True only when proration actually moved the number. */
  prorated: boolean;
  /** What the cancellation pays back, clamped to the refundable balance. */
  refundPaise: number;
  /** Earlier refunds or disputes on the payment lowered `refundPaise`, so `refundPct` is not what it comes to. */
  lessEarlierRefunds: boolean;
  /** #1500 — the credit is restored whole rather than at the tier percentage. */
  creditRestoresInFull: boolean;
  /**
   * A credit-funded mentorship with sessions delivered: the credits rail
   * restores whole or not at all, so the undelivered share goes to a human.
   */
  creditReturnNeedsReview: boolean;
  /** Sessions a platform problem took, priced in full in `refundPaise`, and what they come to. */
  outage: { sessions: number; paise: number };
  /** What the cancel also returns of a member's own extra charge: to their card, and what they are no longer asked. */
  member: { refundPaise: number; cancelledPaise: number };
}

const NO_MEMBER_PART = { refundPaise: 0, cancelledPaise: 0 } as const;
const NO_OUTAGE = { sessions: 0, paise: 0 } as const;

/**
 * What cancelling a 1:1 booking right now pays back (#1319).
 *
 * The cancel route and its preview both used to compute this inline, the same
 * four steps in the same order, in two files — which is the shape of a number
 * that eventually stops agreeing with itself. The preview's whole purpose is to
 * tell a buyer what the click will do, so a quote that restates the rule rather
 * than calling it is a second opinion. Both sides call this now.
 *
 * The steps, and why each is what it is:
 *
 *   - Notice. A booking with no slot ever scheduled has INFINITE notice, not
 *     negative notice. Mapping "never allocated" onto the same -1 as "already
 *     started" made cancelling earlier score worse than cancelling later, which
 *     no tier table can mean. It is keyed on `slotsTotal` deliberately, because
 *     deriving it from the absence of live and completed slots would also match
 *     a booking whose slots have all been cancelled.
 *   - Tier. `computeRefundPct` against the terms frozen at purchase.
 *   - Proration (#1006). The refundable base is the undelivered share of the
 *     plan price. The denominator is every session the plan ever held time for,
 *     which is `slotsTotal` — not completed plus live, because summing only
 *     those drops every terminal-but-not-completed session out of the plan and
 *     the quote then promises more than the cancel pays (#1174). A plan with
 *     `slotsTotal === 0` keeps the full gross: that is the never-scheduled
 *     booking the notice step already tiers at 100%.
 *   - Clamp. To the remaining refundable balance, not the gross. Against a
 *     payment carrying an earlier partial refund the gross overshoots, the
 *     refund operation rejects the whole request with AMOUNT_EXCEEDS_REFUNDABLE,
 *     and the buyer loses the remainder they were owed.
 */
/**
 * Sessions per notice tier, keyed by basis points. Each scheduled session sits
 * at its own tier; the never-scheduled remainder has infinite notice, and a
 * start in `fullStarts` (a session the host moved, an outage's make-up) refunds at 100 %.
 */
function sessionsByTier(args: {
  policy: CancellationPolicyTerms | null;
  isExpertInitiated: boolean;
  nowMs: number;
  starts: number[];
  neverScheduled: number;
  fullStarts?: ReadonlySet<number>;
}): { perBps: Map<number, number>; startBps: number[] } {
  const perBps = new Map<number, number>();
  const bump = (pct: number, n: number) => {
    const bps = Math.round(pct * 100);
    perBps.set(bps, (perBps.get(bps) ?? 0) + n);
  };
  if (args.neverScheduled > 0) {
    bump(
      computeRefundPct(
        args.policy,
        Number.POSITIVE_INFINITY,
        args.isExpertInitiated,
      ),
      args.neverScheduled,
    );
  }
  const startBps: number[] = [];
  for (const startsAt of args.starts) {
    const pct = args.fullStarts?.has(startsAt)
      ? 100
      : computeRefundPct(
          args.policy,
          (startsAt - args.nowMs) / 3_600_000,
          args.isExpertInitiated,
        );
    bump(pct, 1);
    startBps.push(Math.round(pct * 100));
  }
  return { perBps, startBps };
}

/** What sessions worth `pricePaise` refund at one notice tier: one floor for the tier, however many it holds. */
const tierPaise = (pricePaise: number, bps: number): number =>
  Number((BigInt(pricePaise) * BigInt(bps)) / BigInt(10_000));

/**
 * #1780 (D-4) — what leaving a class series mid-way refunds one seat: each
 * remaining session it holds at its own notice tier, the never-scheduled rest
 * at infinite notice, a host-moved next session and an outage's make-up at 100 %, less the units
 * already refunded per session (make-up lapses and skips, `occ:*` keys). The
 * floor is per tier over its sessions' prices, so Σ refunds ≤ what the
 * undelivered sessions are worth, and is exactly that at 100 %.
 */
export function quoteClassSeatRefund(input: {
  policy: CancellationPolicyTerms | null;
  isExpertInitiated: boolean;
  /** The live sessions ahead, each with its own price (`sessionPrices`). */
  remaining: readonly { startsAtMs: number; pricePaise: number }[];
  /** What the sessions never scheduled are worth. */
  neverScheduledPaise: number;
  /** Starts (epoch ms) the host moved after this seat was bought. */
  movedStartsMs?: number[];
  /** Starts of make-ups that replace a session lost to a platform problem. */
  outageMakeUpStartsMs?: number[];
  alreadyRefundedPaise?: number;
  refundablePaise: number;
  nowMs?: number;
}): {
  refundPaise: number;
  noticeHours: number;
  tierRefundPct: number;
  /** What each remaining session is priced at, earliest first; within a tier they add up to its refund. */
  startPricesPaise: number[];
} {
  const nowMs = input.nowMs ?? Date.now();
  const remaining = [...input.remaining].sort(
    (a, b) => a.startsAtMs - b.startsAtMs,
  );
  const starts = remaining.map((r) => r.startsAtMs);
  const { startBps } = sessionsByTier({
    policy: input.policy,
    isExpertInitiated: input.isExpertInitiated,
    nowMs,
    starts,
    neverScheduled: 0,
    fullStarts: new Set([
      ...(input.movedStartsMs ?? []),
      ...(input.outageMakeUpStartsMs ?? []),
    ]),
  });
  // What each tier's sessions are worth. A start's price is its part of the tier, so the parts add up to its refund.
  const worthPerBps = new Map<number, number>();
  const startPricesPaise = remaining.map(({ pricePaise }, i) => {
    const bps = startBps[i];
    const before = worthPerBps.get(bps) ?? 0;
    worthPerBps.set(bps, before + pricePaise);
    return tierPaise(before + pricePaise, bps) - tierPaise(before, bps);
  });
  const unscheduledBps = Math.round(
    computeRefundPct(
      input.policy,
      Number.POSITIVE_INFINITY,
      input.isExpertInitiated,
    ) * 100,
  );
  worthPerBps.set(
    unscheduledBps,
    (worthPerBps.get(unscheduledBps) ?? 0) + input.neverScheduledPaise,
  );
  const owed = [...worthPerBps].reduce(
    (sum, [bps, worth]) => sum + tierPaise(worth, bps),
    0,
  );
  const net = owed - (input.alreadyRefundedPaise ?? 0);
  const noticeHours =
    starts.length > 0
      ? (starts[0] - nowMs) / 3_600_000
      : Number.POSITIVE_INFINITY;
  return {
    refundPaise: Math.max(0, Math.min(net, input.refundablePaise)),
    noticeHours,
    tierRefundPct: computeRefundPct(
      input.policy,
      noticeHours,
      input.isExpertInitiated,
    ),
    startPricesPaise,
  };
}

/**
 * the mentorship arm: refund the UNUSED entitlement against the
 * plan, not against the sessions that happened to be allocated.
 *
 * Progressive allocation means a 144-session plan may hold six slots when it
 * is cancelled; measuring the undelivered share against those six paid back
 * half the price for a buyer owed 141 sessions. The base is now the plan:
 * every session never scheduled has infinite notice and comes back in full,
 * every session still on the calendar comes back at its own notice tier, and
 * a session a platform problem took and the plan has not made up comes back in
 * full whatever the tiers, a delivered session comes back not at all. The floor is taken once per
 * notice tier over the sessions in it, so an untouched plan refunds the whole
 * gross and the ≤1-paisa-per-tier remainder stays with the platform (#778 §C).
 */
function quoteUnusedSessions(
  input: BookingRefundQuoteInput & { sessionsTotal: number },
): {
  tierRefundPct: number;
  noticeHours: number;
  proratedBasePaise: number;
  refundBeforeClamp: number;
  outageOwed: number;
  /** Sessions owed in full whatever the tiers: the outages, and those the expert missed. */
  fullOwed: number;
  /** The share, in basis points, refunded of each placed session that did not get its full price, and of one with no time. */
  refundedShort: RefundedShort;
  member: BookingRefundQuote["member"];
} {
  const total = input.sessionsTotal;
  const completed = Math.min(input.sessionsCompleted ?? 0, total);
  // Sessions a support refund removed were paid back already; the denominator
  // stays the sessions sold so this share plus that refund is the plan-end share.
  const owed = Math.max(0, total - input.sessionsRefunded - completed);
  const now = input.nowMs ?? Date.now();
  const scheduled = [...(input.scheduledStarts ?? [])]
    .sort((a, b) => a.noticeAt - b.noticeAt)
    .slice(0, owed);
  const neverScheduled = Math.max(0, owed - scheduled.length);
  const noticeHours =
    scheduled.length > 0
      ? (scheduled[0].noticeAt - now) / 3_600_000
      : Number.POSITIVE_INFINITY;

  // The plan makes a lost session up last, so its sessions are the last ones still undelivered, never more than
  // are owed. Unplaced sessions first, then the placed ones that really run last, whatever notice each was moved with.
  const outages = input.outageVoids ?? 0;
  const fullOwed = Math.min(owed, outages + (input.expertAbsentVoids ?? 0));
  const fullPlaced = Math.max(0, fullOwed - neverScheduled);
  const atTheirNotice = scheduled
    .toSorted((a, b) => a.startsAt - b.startsAt)
    .slice(0, scheduled.length - fullPlaced);
  const { perBps, startBps } = sessionsByTier({
    policy: input.policy,
    isExpertInitiated: input.isExpertInitiated,
    nowMs: now,
    starts: atTheirNotice.map((s) => s.noticeAt),
    neverScheduled: neverScheduled - (fullOwed - fullPlaced),
  });
  if (fullOwed > 0) perBps.set(10_000, (perBps.get(10_000) ?? 0) + fullOwed);

  const gross = BigInt(input.payers?.salePaise ?? input.grossPaise);
  const den = BigInt(total) * BigInt(10_000);
  let refundBeforeClamp = BigInt(0);
  perBps.forEach((n, bps) => {
    refundBeforeClamp += (gross * BigInt(n) * BigInt(bps)) / den;
  });

  const refundedShort = {
    placed: atTheirNotice
      .map((session, i) => ({ session, bps: startBps[i] }))
      .filter(({ bps }) => bps < 10_000),
    unplacedBps: Math.round(
      computeRefundPct(
        input.policy,
        Number.POSITIVE_INFINITY,
        input.isExpertInitiated,
      ) * 100,
    ),
  };
  const extra = extraSessionsShare(input.payers, refundedShort, scheduled);
  return {
    tierRefundPct: computeRefundPct(
      input.policy,
      noticeHours,
      input.isExpertInitiated,
    ),
    noticeHours,
    proratedBasePaise:
      Number((gross * BigInt(owed)) / BigInt(total)) + extra.wholePaise,
    refundBeforeClamp: Number(refundBeforeClamp) + extra.adjustPaise,
    outageOwed: Math.min(fullOwed, outages),
    fullOwed,
    refundedShort,
    member: extra.member,
  };
}

/** What the extra sessions among those given back change of the refund, and of what their member pays. Nothing without any. */
function extraSessionsShare(
  payers: PlanPayers | undefined,
  refundedShort: RefundedShort,
  scheduled: readonly unknown[],
): {
  adjustPaise: number;
  /** The same had every session come back whole. */
  wholePaise: number;
  member: BookingRefundQuote["member"];
} {
  if (!payers) {
    return { adjustPaise: 0, wholePaise: 0, member: NO_MEMBER_PART };
  }
  const { unheld, owedInFull, charges } = payers;
  const late = lateShares(
    { unheld, owedInFull, scheduled: scheduled.length },
    refundedShort,
  ).map(({ bps }) => bps);
  const share = payersShare(
    charges,
    returnedShares(unheld - late.length, late),
  );
  const whole = payersShare(charges, returnedShares(unheld, []));
  return {
    adjustPaise: share.adjustPaise - share.settledPaise,
    wholePaise: whole.adjustPaise - whole.settledPaise,
    member: {
      refundPaise: share.memberPaise,
      cancelledPaise: share.memberCancelledPaise,
    },
  };
}

/** The sessions a cancel did not refund in full, each with the share of its price it did, in basis points. */
interface RefundedShort {
  placed: LateShare[];
  /** The share of every session that had no time. */
  unplacedBps: number;
}
export interface LateShare {
  /** Absent for a session that had no time. */
  session?: ScheduledStart;
  bps: number;
}

/** The counted sessions a cancel refunded only in part. Those with no time follow the placed ones. */
export function lateShares(
  sessions: { unheld: number; owedInFull: number; scheduled: number },
  { placed, unplacedBps }: RefundedShort,
): LateShare[] {
  const { unheld, owedInFull, scheduled } = sessions;
  const unplaced =
    unplacedBps < 10_000 ? Math.max(0, unheld - scheduled - owedInFull) : 0;
  return [
    ...placed,
    ...Array.from({ length: unplaced }, () => ({ bps: unplacedBps })),
  ].slice(0, unheld);
}

/** Which of a plan's sessions its cancel did not refund in full, so the expert keeps pay for them. */
export const sessionsRefundedShort = (
  input: BookingRefundQuoteInput & { sessionsTotal: number },
): RefundedShort => quoteUnusedSessions(input).refundedShort;

/** How much of the refund names the outage: whole sessions left after what the payment already got back for single sessions. */
function namedOutage(
  input: BookingRefundQuoteInput & { sessionsTotal: number },
  outageOwed: number,
  refundPaise: number,
): { sessions: number; paise: number } {
  const { payers } = input;
  const share = (n: number) => {
    const extra = payersShare(
      payers?.charges ?? [],
      returnedShares(Math.min(n, payers?.unheld ?? 0), []),
    );
    return (
      Number(
        (BigInt(payers?.salePaise ?? input.grossPaise) * BigInt(n)) /
          BigInt(input.sessionsTotal),
      ) +
      extra.adjustPaise -
      extra.settledPaise
    );
  };
  const left = Math.min(
    refundPaise,
    share(outageOwed) - (input.alreadyRefundedPaise ?? 0),
  );
  let sessions = outageOwed;
  while (sessions > 0 && share(sessions) > left) sessions -= 1;
  return sessions > 0 && share(sessions) > 0
    ? { sessions, paise: share(sessions) }
    : NO_OUTAGE;
}

/** The quote a plan's cancel would have given had it known that `voids` more of its unplaced sessions were owed in full; its excess over the first one is still owed. */
export const requoteWithLateOutages = (
  input: BookingRefundQuoteInput,
  voids: number,
): BookingRefundQuote =>
  quoteBookingRefund({
    ...input,
    outageVoids: (input.outageVoids ?? 0) + voids,
  });

export function quoteBookingRefund(
  input: BookingRefundQuoteInput,
): BookingRefundQuote {
  if (
    input.isMentorship &&
    input.sessionsTotal !== null &&
    input.sessionsTotal !== undefined &&
    input.sessionsTotal > 0
  ) {
    const unused = quoteUnusedSessions({
      ...input,
      sessionsTotal: input.sessionsTotal,
    });
    // #1500 — same credit rule as below, asked of the next session's tier.
    // Once a session was delivered, restoring the whole credit would also
    // reverse the delivered sessions' earnings, so the rest goes to a human.
    const delivered = (input.sessionsCompleted ?? 0) > 0;
    const creditRestoresInFull =
      input.isFreeCreditFunded && !delivered && unused.tierRefundPct > 0;
    // Queued only when the quote owes the undelivered sessions something,
    // priced on a notional unit because the money gross of a credit plan is 0.
    const creditReturnNeedsReview =
      input.isFreeCreditFunded &&
      (delivered || (!creditRestoresInFull && unused.fullOwed > 0)) &&
      quoteUnusedSessions({
        ...input,
        sessionsTotal: input.sessionsTotal,
        grossPaise: input.sessionsTotal * 10_000,
        payers: undefined,
      }).refundBeforeClamp > 0;
    // A session already refunded on its own (a void) sits in the unscheduled
    // remainder too, so its unit comes off once here.
    const netPaise = Math.max(
      0,
      unused.refundBeforeClamp - (input.alreadyRefundedPaise ?? 0),
    );
    const refundPaise = Math.min(
      creditRestoresInFull ? unused.proratedBasePaise : netPaise,
      input.refundablePaise,
    );
    // Mixed tiers have no single rung to quote, so the percentage shown is
    // the effective share of the undelivered base, to two decimals.
    const effectivePct =
      unused.proratedBasePaise > 0
        ? Math.round((netPaise * 10_000) / unused.proratedBasePaise) / 100
        : unused.tierRefundPct;
    let refundPct = creditRestoresInFull ? 100 : effectivePct;
    // Nothing returns automatically; the dialog says a human reviews it.
    if (creditReturnNeedsReview) refundPct = 0;
    return {
      refundPct,
      tierRefundPct: unused.tierRefundPct,
      noticeHours: unused.noticeHours,
      proratedBasePaise: unused.proratedBasePaise,
      prorated: (input.sessionsCompleted ?? 0) > 0,
      refundPaise,
      lessEarlierRefunds:
        !creditRestoresInFull &&
        unused.refundBeforeClamp > 0 &&
        (refundPaise < unused.refundBeforeClamp || input.sessionsRefunded > 0),
      creditRestoresInFull,
      creditReturnNeedsReview,
      outage: input.isFreeCreditFunded
        ? NO_OUTAGE
        : namedOutage(
            { ...input, sessionsTotal: input.sessionsTotal },
            unused.outageOwed,
            refundPaise,
          ),
      member: unused.member,
    };
  }

  const neverScheduled = input.slotsTotal === 0;
  const noticeHours = neverScheduled
    ? Number.POSITIVE_INFINITY
    : (input.hoursUntilNextSession ?? -1);

  const refundPct = input.unsettledVoid
    ? 100
    : computeRefundPct(input.policy, noticeHours, input.isExpertInitiated);

  // #1500 — the credits rail cannot pay a fraction (refundBookingPayment refuses an
  // amountPaise on a free_ intent), so a PARTIAL tier on a fully-credit-funded
  // booking restores the credit IN FULL instead of escalating. A zero tier still
  // returns nothing — that is the policy, not a rounding, so a late cancel bites a
  // credit buyer exactly as it bites a card buyer.
  const creditRestoresInFull = input.isFreeCreditFunded && refundPct > 0;
  const effectivePct = creditRestoresInFull ? 100 : refundPct;

  const isProratable = input.isMentorship && input.slotsTotal > 0;
  // Integer paise in BigInt: the products can leave the safe-integer range
  // long before the amounts stop being real money (repo rule for lib/payments).
  const proratedBasePaise = isProratable
    ? Number(
        (BigInt(input.grossPaise) * BigInt(input.sessionsRemaining)) /
          BigInt(input.slotsTotal),
      )
    : input.grossPaise;
  // refundPct may carry two decimals; scale by 100 so the division is exact.
  const refundBeforeClamp = Number(
    (BigInt(proratedBasePaise) * BigInt(Math.round(effectivePct * 100))) /
      BigInt(10_000),
  );

  return {
    refundPct: effectivePct,
    tierRefundPct: refundPct,
    noticeHours,
    proratedBasePaise,
    prorated: isProratable && input.sessionsRemaining < input.slotsTotal,
    refundPaise: Math.min(refundBeforeClamp, input.refundablePaise),
    lessEarlierRefunds: input.refundablePaise < refundBeforeClamp,
    creditRestoresInFull,
    creditReturnNeedsReview: false,
    outage: NO_OUTAGE,
    member: NO_MEMBER_PART,
  };
}
