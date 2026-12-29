/**
 * The "When you get paid" section of the expert Earnings page: every
 * earning, grouped by booking and part, with the state it is in and the day it
 * goes out. Pure, with no database read, so the client and a unit pin both run
 * it; `lib/data/expert-earnings-schedule.ts` reads its input.
 */

import type {
  EarningStatus,
  GatewayPayoutStatus,
  PayoutStatus,
} from "@prisma/client";
import type { Tone } from "@/lib/dashboard/money-state";
import {
  BELOW_MINIMUM_PAYOUT_LINE,
  BLOCKED_PAYOUT_LINE,
  UNSENT_PAYOUT_WORDS,
  deriveEarningPresentation,
  payoutDay,
  processingPayoutStage,
  takingBatchAt,
  weeklyPayoutLine,
} from "@/lib/dashboard/earnings-state";
import {
  MINIMUM_PAYOUT_TEXT,
  newExpertHoldCopy,
} from "@/lib/dashboard/hold-copy";
import {
  PAYOUT_CONSTANTS,
  PAYOUTS_PAUSED_MESSAGE,
  PAYOUTS_PAUSED_SHORT,
} from "@/lib/payments/payouts/constants";
import { earningsWithinPayoutCap } from "@/lib/payments/payouts/payout-risk-gates";
import { payoutFailureMessage } from "@/lib/dashboard/payout-failure-words";

export const SCHEDULE_PLAN_TYPES = [
  "class",
  "mentorship",
  "webinar",
  "consultation",
  "product",
  "other",
] as const;
export type SchedulePlanType = (typeof SCHEDULE_PLAN_TYPES)[number];

/** When a paid earning's refunds reached it: all after the payout, all before, or some of each (or unknown). */
type RefundTiming = "before" | "after" | "mixed";

/** A date as the read carries it: a Date on the server, a string over JSON. */
type ReadDate = Date | string;
type NullableReadDate = ReadDate | null;

/** One earning of a row: its place in the batch's order (`createdAt`, then `id`) and its share less refunds. */
export interface ScheduleEarning {
  order: number;
  netPaise: number;
}

/** One grouped row of the read: earnings of one booking, part and state, summed. */
export interface EarningsScheduleRow {
  planType: SchedulePlanType;
  planId: string | null;
  title: string | null;
  appointmentId: string | null;
  /** The booking's first live session; null when it has none. */
  startedOn: NullableReadDate;
  /** `cycleOrdinal`: the 0-based mentorship week, or a class seat's 0-based session; null for a whole booking. */
  ordinal: number | null;
  status: EarningStatus;
  holdUntilAt: NullableReadDate;
  wasPaid: boolean;
  payoutStatus: PayoutStatus | null;
  /** The payout carries the gateway's reference, so the bank has been asked to pay it. */
  payoutSubmitted: boolean;
  /** RazorpayX's own last status for the payout; null until it answers or with no payout. */
  payoutGatewayStatus: GatewayPayoutStatus | null;
  /** The payout's attempt: 1, or 2 and 3 for a retry; null with no payout. */
  payoutAttempt?: number | null;
  /** Available money a transient failure released while its retry can still be minted: that failed payout's amount; null otherwise. */
  retryPendingPaise?: number | null;
  disputeHold: boolean;
  /**
   * For a paid earning with refunds: whether every refund of its payment reached
   * the earnings after it was paid, every one before, or some of each (or unknown).
   */
  refundTiming: RefundTiming | null;
  /**
   * The reversal rows' split, only when they add up to the refunded share: refunded
   * before payout (not from PAID) and taken back after it (from PAID); null otherwise.
   */
  refundedBeforePayoutPaise: number | null;
  takenBackAfterPayoutPaise: number | null;
  /** Money is owed on its payment (a refund in flight or owed, a chargeback, an unpaid overage), so no batch takes it yet. */
  moneyOwed: boolean;
  sharePaise: number;
  refundedPaise: number;
  paidAt: NullableReadDate;
  /** The row's unsettled earnings, one by one, so a cap per payout can split the row. */
  earnings: ScheduleEarning[];
}

export interface EarningsScheduleRead {
  rows: EarningsScheduleRow[];
  livePayoutsEnabled: boolean;
}

export type ScheduleState =
  | "NOT_DELIVERED"
  | "IN_HOLD"
  | "AWAITING_ORG"
  | "AVAILABLE"
  | "IN_REVIEW"
  | "APPROVED"
  | "ON_ITS_WAY"
  | "PAID"
  | "HELD"
  | "CLAWED_BACK"
  | "REFUNDED";

export interface ScheduleLine {
  /** The 0-based mentorship week; null for a whole booking. */
  ordinal: number | null;
  /** "Week 2", or null for a whole booking. */
  partLabel: string | null;
  state: ScheduleState;
  label: string;
  tone: Tone;
  line: string;
  /** Share less refunds, never below 0; on a refunded or taken-back line, the amount reversed. */
  amountPaise: number;
  /** The instant the hold ends, for money still in it. */
  availableOn: Date | null;
  /** The weekly batch that first takes it; null when no date can be promised. */
  expectedPayoutOn: Date | null;
}

export interface ScheduleGroup {
  key: string;
  planType: SchedulePlanType;
  title: string;
  startedOn: Date | null;
  lines: ScheduleLine[];
}

export interface EarningsSchedule {
  groups: ScheduleGroup[];
  /** Shown under the list: why no payout day is named, or what the dates leave out. */
  notes: string[];
}

/** The line under available money the batch leaves while something is owed on its payment. */
export const MONEY_OWED_LINE =
  "Goes into a weekly payout once this booking's refund or payment review is settled.";

/** Under the schedule while a gate refuses every payout. */
export const BLOCKED_PAYOUT_NOTE =
  "Payouts on your account aren't active right now. Get paid shows what's needed.";

const toDate = (d: NullableReadDate): Date | null =>
  d === null ? null : new Date(d);
const WEEK_HOLD_DAYS = PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.MENTORSHIP / 24;
const CLASS_HOLD_DAYS = PAYOUT_CONSTANTS.CLASS_SESSION_HOLD_HOURS / 24;
const FINISHED: ReadonlySet<ScheduleState> = new Set([
  "PAID",
  "CLAWED_BACK",
  "REFUNDED",
]);
const STATE_ORDER: ScheduleState[] = [
  "PAID",
  "ON_ITS_WAY",
  "APPROVED",
  "IN_REVIEW",
  "AVAILABLE",
  "IN_HOLD",
  "AWAITING_ORG",
  "HELD",
  "NOT_DELIVERED",
  "CLAWED_BACK",
  "REFUNDED",
];

const processingStage = (row: EarningsScheduleRow) =>
  processingPayoutStage({
    gatewayStatus: row.payoutGatewayStatus,
    submitted: row.payoutSubmitted,
    attempt: row.payoutAttempt,
  });

export function scheduleStateOf(row: EarningsScheduleRow): ScheduleState {
  switch (row.status) {
    case "PENDING":
      return row.holdUntilAt === null ? "NOT_DELIVERED" : "IN_HOLD";
    case "PENDING_TRUST":
      return "AWAITING_ORG";
    case "READY":
      return "AVAILABLE";
    case "BATCHED":
      // A failed, cancelled or returned payout hands its earnings back to the balance.
      if (row.payoutStatus === "PENDING") return "IN_REVIEW";
      if (row.payoutStatus === "APPROVED") return "APPROVED";
      if (row.payoutStatus === "PROCESSING" || row.payoutStatus === "COMPLETED")
        return processingStage(row) === "APPROVED" ? "APPROVED" : "ON_ITS_WAY";
      return "AVAILABLE";
    case "HELD":
      return "HELD";
    case "PAID":
      return "PAID";
    case "REFUNDED":
      return row.wasPaid ? "CLAWED_BACK" : "REFUNDED";
  }
}

type Words = Pick<ScheduleLine, "label" | "tone" | "line" | "expectedPayoutOn">;

type WordOptions = {
  now: Date;
  live: boolean;
  readyPaise: number;
  batchPayoutsCreatedAt: ReadonlyArray<ReadDate>;
  payoutBlocked: boolean;
  payoutsPaused: boolean;
};

/** The earning row's own words (`deriveEarningPresentation`), with no payout date. */
function rowWords(
  status: EarningStatus,
  row: EarningsScheduleRow,
  opts: WordOptions,
): Words {
  const p = deriveEarningPresentation(
    {
      status,
      holdUntilAt: row.holdUntilAt,
      holds: row.disputeHold ? [{ reason: "DISPUTE" }] : [],
      expertSharePaise: row.sharePaise,
    },
    {
      now: opts.now,
      livePayoutsEnabled: opts.live,
      readyPaise: opts.readyPaise,
      batchPayoutsCreatedAt: opts.batchPayoutsCreatedAt,
      payoutBlocked: opts.payoutBlocked,
      payoutsPaused: opts.payoutsPaused,
      // The schedule dates each earning itself.
      nextBatchTakesPaise: null,
    },
  );
  return { label: p.label, tone: p.tone, line: p.line, expectedPayoutOn: null };
}

/** Money in its hold: the day it becomes available, then the batch that mints it (`paidOn`), when one does. */
function inHoldWords(
  row: EarningsScheduleRow,
  opts: WordOptions,
  paidOn: Date | null,
): Words {
  const on = toDate(row.holdUntilAt);
  if (!on || on <= opts.now) return rowWords("PENDING", row, opts);
  const available = `Available on ${payoutDay(on)}.`;
  const pending = { label: "Pending", tone: "neutral" as const };
  if (!opts.live || opts.payoutBlocked || opts.payoutsPaused || row.moneyOwed) {
    return { ...pending, line: available, expectedPayoutOn: null };
  }
  if (!paidOn) {
    return {
      ...pending,
      line: `${available} ${BELOW_MINIMUM_PAYOUT_LINE}`,
      expectedPayoutOn: null,
    };
  }
  return {
    ...pending,
    line: `${available} Goes into the weekly payout on ${payoutDay(paidOn)}.`,
    expectedPayoutOn: paidOn,
  };
}

/** Available money: reserved while payouts are off, no day while a gate refuses or payouts are paused, else the batch that mints it (`paidOn`). */
function availableWords(
  row: EarningsScheduleRow,
  opts: WordOptions,
  paidOn: Date | null,
): Words {
  if (!opts.live) return rowWords("READY", row, opts);
  const available = { label: "Available", tone: "info" as const };
  if (opts.payoutBlocked) {
    return { ...available, line: BLOCKED_PAYOUT_LINE, expectedPayoutOn: null };
  }
  if (opts.payoutsPaused) {
    return {
      ...available,
      line: PAYOUTS_PAUSED_SHORT,
      expectedPayoutOn: null,
    };
  }
  if (row.moneyOwed) {
    return { ...available, line: MONEY_OWED_LINE, expectedPayoutOn: null };
  }
  if (row.retryPendingPaise) {
    return {
      ...available,
      line: payoutFailureMessage("RETRYING", row.retryPendingPaise),
      expectedPayoutOn: null,
    };
  }
  return {
    ...available,
    line: weeklyPayoutLine(paidOn),
    expectedPayoutOn: paidOn,
  };
}

/** A class's sessions still ahead and a week not yet delivered name when it becomes available; a whole booking keeps its row words. */
function undeliveredWords(
  row: EarningsScheduleRow,
  partLabel: string | null,
  opts: WordOptions,
): Words {
  if (row.planType === "class" && row.ordinal !== null) {
    return {
      label: "Not delivered yet",
      tone: "neutral",
      line: `Available ${CLASS_HOLD_DAYS} days after each session is held.`,
      expectedPayoutOn: null,
    };
  }
  if (!partLabel) return rowWords("PENDING", row, opts);
  return {
    label: "Not delivered yet",
    tone: "neutral",
    line: `${partLabel}. Available ${WEEK_HOLD_DAYS} days after this week's sessions are delivered.`,
    expectedPayoutOn: null,
  };
}

/** A paid earning's line: the day it was paid. */
function paidWords(row: EarningsScheduleRow): Words {
  const at = toDate(row.paidAt);
  return {
    label: "Paid",
    tone: "success",
    line: at ? `Paid on ${payoutDay(at)}.` : "Paid out to your bank",
    expectedPayoutOn: null,
  };
}

const TAKEN_BACK_WORDS: Words = {
  label: "Taken back",
  tone: "caution",
  line: "Taken back after a refund.",
  expectedPayoutOn: null,
};

function wordsFor(
  state: ScheduleState,
  row: EarningsScheduleRow,
  partLabel: string | null,
  opts: WordOptions,
  paidOn: Date | null,
): Words {
  switch (state) {
    case "NOT_DELIVERED":
      return undeliveredWords(row, partLabel, opts);
    case "IN_HOLD":
      return inHoldWords(row, opts, paidOn);
    case "AVAILABLE":
      return availableWords(row, opts, paidOn);
    case "IN_REVIEW":
      return { ...UNSENT_PAYOUT_WORDS.PENDING, expectedPayoutOn: null };
    case "APPROVED":
      return { ...UNSENT_PAYOUT_WORDS.APPROVED, expectedPayoutOn: null };
    case "ON_ITS_WAY":
      return {
        ...UNSENT_PAYOUT_WORDS[processingStage(row)],
        expectedPayoutOn: null,
      };
    case "PAID":
      return paidWords(row);
    case "CLAWED_BACK":
      return TAKEN_BACK_WORDS;
    case "AWAITING_ORG":
      return rowWords("PENDING_TRUST", row, opts);
    case "HELD":
      return rowWords("HELD", row, opts);
    case "REFUNDED":
      return rowWords("REFUNDED", row, opts);
  }
}

const GROUP_TITLE_FALLBACK = "Booking";

/** Adds a line to its group, summing it into one that reads the same. */
function addLine(group: ScheduleGroup, line: ScheduleLine): void {
  const same = group.lines.find(
    (l) =>
      l.ordinal === line.ordinal &&
      l.state === line.state &&
      l.line === line.line,
  );
  if (same) same.amountPaise += line.amountPaise;
  else group.lines.push(line);
}

const netPaise = (row: EarningsScheduleRow) =>
  Math.max(0, row.sharePaise - row.refundedPaise);

const WEEK_MS = 7 * 24 * 60 * 60_000;

/** An earning waiting for a batch: the batch it first reaches, and its place in the batch's order. */
type Queued = { earning: ScheduleEarning; netPaise: number; batchMs: number };

/** The first batch a row's money reaches; null when the batch would not take it yet. */
function firstBatchMs(
  row: EarningsScheduleRow,
  now: Date,
  batchPayoutsCreatedAt: ReadonlyArray<ReadDate>,
): number | null {
  if (row.moneyOwed) return null;
  const state = scheduleStateOf(row);
  if (state === "AVAILABLE") {
    return takingBatchAt(now, batchPayoutsCreatedAt).getTime();
  }
  const on = toDate(row.holdUntilAt);
  if (state !== "IN_HOLD" || !on || on <= now) return null;
  return takingBatchAt(on, batchPayoutsCreatedAt).getTime();
}

/**
 * The batches in date order, as the mint runs them: each takes, oldest first,
 * what `earningsWithinPayoutCap` picks from what is available and what has left
 * its hold by then, and mints only when that reaches the minimum; what it leaves
 * waits for the next Tuesday. Gives each earning the batch that mints it.
 */
function payingBatches(
  rows: ReadonlyArray<EarningsScheduleRow>,
  now: Date,
  batchPayoutsCreatedAt: ReadonlyArray<ReadDate>,
  perPayoutCapPaise: number | null,
): { availablePaise: number; paidOn: ReadonlyMap<ScheduleEarning, Date> } {
  // Only what the batch would take: nothing owed on the payment.
  const availablePaise = rows
    .filter((row) => scheduleStateOf(row) === "AVAILABLE" && !row.moneyOwed)
    .reduce((sum, row) => sum + netPaise(row), 0);
  const arrivals: Queued[] = rows
    .flatMap((row) => {
      const batchMs = firstBatchMs(row, now, batchPayoutsCreatedAt);
      if (batchMs === null) return [];
      return row.earnings.map((earning) => ({
        earning,
        netPaise: earning.netPaise,
        batchMs,
      }));
    })
    .sort((a, b) => a.batchMs - b.batchMs);
  const paidOn = new Map<ScheduleEarning, Date>();
  let waiting: Queued[] = [];
  let next = 0;
  let batchMs: number | undefined = arrivals[0]?.batchMs;
  while (batchMs !== undefined) {
    while (next < arrivals.length && arrivals[next].batchMs <= batchMs) {
      waiting.push(arrivals[next]);
      next += 1;
    }
    waiting.sort((a, b) => a.earning.order - b.earning.order);
    const picked = earningsWithinPayoutCap(waiting, perPayoutCapPaise);
    const mints = picked.amountPaise >= PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT;
    if (mints) {
      for (const q of picked.chosen) paidOn.set(q.earning, new Date(batchMs));
      waiting = waiting.slice(picked.chosen.length);
    }
    // A batch below the minimum leaves everything for the next arrival; one that minted leaves the rest a week.
    batchMs =
      mints && waiting.length > 0 ? batchMs + WEEK_MS : arrivals[next]?.batchMs;
  }
  return { availablePaise, paidOn };
}

/** A row's money by the batch that mints it, oldest batch first; null where none does. */
function partsByBatch(
  row: EarningsScheduleRow,
  paidOn: ReadonlyMap<ScheduleEarning, Date>,
): Array<{ paidOn: Date | null; amountPaise: number }> {
  const parts = new Map<number, { paidOn: Date | null; amountPaise: number }>();
  for (const earning of row.earnings) {
    const on = paidOn.get(earning) ?? null;
    const key = on?.getTime() ?? Number.POSITIVE_INFINITY;
    const part = parts.get(key) ?? { paidOn: on, amountPaise: 0 };
    part.amountPaise += earning.netPaise;
    parts.set(key, part);
  }
  return [...parts.entries()].sort(([a], [b]) => a - b).map(([, p]) => p);
}

/**
 * The part of its booking a row pays: a mentorship's week. A class's rows count each learner's own held
 * sessions, so no one session names them; they read by date.
 */
function partOf(row: EarningsScheduleRow): {
  ordinal: number | null;
  partLabel: string | null;
} {
  return row.planType === "class" || row.ordinal === null
    ? { ordinal: null, partLabel: null }
    : { ordinal: row.ordinal, partLabel: `Week ${row.ordinal + 1}` };
}

/** The booking a row belongs to, created on its first row. */
function groupOf(
  groups: Map<string, ScheduleGroup>,
  row: EarningsScheduleRow,
): ScheduleGroup {
  const key = `${row.planType}:${row.planId ?? ""}:${row.appointmentId ?? ""}`;
  let group = groups.get(key);
  if (!group) {
    group = {
      key,
      planType: row.planType,
      title: row.title ?? GROUP_TITLE_FALLBACK,
      startedOn: toDate(row.startedOn),
      lines: [],
    };
    groups.set(key, group);
  }
  return group;
}

/** A settled row's lines from its reversal rows: paid less what was refunded before payout, then each reversal. */
function addSplitLines(
  group: ScheduleGroup,
  row: EarningsScheduleRow,
  split: { refunded: number; takenBack: number },
  opts: WordOptions,
): void {
  const { ordinal, partLabel } = partOf(row);
  const lines: Array<[ScheduleState, number]> = [
    ["REFUNDED", split.refunded],
    ["CLAWED_BACK", split.takenBack],
  ];
  if (row.status === "PAID") {
    lines.unshift(["PAID", row.sharePaise - split.refunded]);
  }
  for (const [state, amountPaise] of lines) {
    if (amountPaise <= 0) continue;
    addLine(group, {
      ordinal,
      partLabel,
      state,
      ...wordsFor(state, row, partLabel, opts, null),
      amountPaise,
      availableOn: null,
    });
  }
}

/**
 * A row's lines. Waiting money gets one line per batch that mints part of it;
 * a reversal line shows the amount reversed. A settled row whose reversal rows
 * cover its refunded share splits by them; otherwise a paid earning refunded in
 * part shows its reversal, and was paid in full only when every refund came
 * after the payout.
 */
function addRowLines(
  group: ScheduleGroup,
  row: EarningsScheduleRow,
  opts: WordOptions,
  paidOn: ReadonlyMap<ScheduleEarning, Date>,
): void {
  const state = scheduleStateOf(row);
  const { ordinal, partLabel } = partOf(row);
  if (state === "AVAILABLE" || state === "IN_HOLD") {
    for (const part of partsByBatch(row, paidOn)) {
      addLine(group, {
        ordinal,
        partLabel,
        state,
        ...wordsFor(state, row, partLabel, opts, part.paidOn),
        amountPaise: part.amountPaise,
        availableOn: state === "IN_HOLD" ? toDate(row.holdUntilAt) : null,
      });
    }
    return;
  }
  const settled = FINISHED.has(state);
  if (
    settled &&
    row.refundedBeforePayoutPaise !== null &&
    row.takenBackAfterPayoutPaise !== null
  ) {
    addSplitLines(
      group,
      row,
      {
        refunded: row.refundedBeforePayoutPaise,
        takenBack: row.takenBackAfterPayoutPaise,
      },
      opts,
    );
    return;
  }
  const partReversal = state === "PAID" && row.refundedPaise > 0;
  const reversedAfterPayout = partReversal && row.refundTiming === "after";
  let amountPaise = netPaise(row);
  if (state === "CLAWED_BACK" || state === "REFUNDED") {
    amountPaise = row.refundedPaise;
  } else if (reversedAfterPayout) {
    amountPaise = row.sharePaise;
  }
  addLine(group, {
    ordinal,
    partLabel,
    state,
    ...wordsFor(state, row, partLabel, opts, null),
    amountPaise,
    availableOn: null,
  });
  if (!partReversal) return;
  const reversal = reversedAfterPayout ? "CLAWED_BACK" : "REFUNDED";
  addLine(group, {
    ordinal,
    partLabel,
    state: reversal,
    ...wordsFor(reversal, row, partLabel, opts, null),
    amountPaise: row.refundedPaise,
    availableOn: null,
  });
}

/** Lines by part, then state; active bookings first by the soonest date, then finished ones by the latest payment. */
function orderGroups(
  groups: Iterable<ScheduleGroup>,
  lastPaidMs: ReadonlyMap<string, number>,
): ScheduleGroup[] {
  const soonest = (g: ScheduleGroup) =>
    Math.min(
      ...g.lines.map(
        (l) =>
          (l.expectedPayoutOn ?? l.availableOn)?.getTime() ??
          Number.POSITIVE_INFINITY,
      ),
    );
  const isActive = (g: ScheduleGroup) =>
    g.lines.some((l) => !FINISHED.has(l.state));
  const ordered = [...groups];
  for (const g of ordered) {
    g.lines.sort(
      (a, b) =>
        (a.ordinal ?? -1) - (b.ordinal ?? -1) ||
        STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state),
    );
  }
  ordered.sort((a, b) => {
    const activeA = isActive(a);
    if (activeA !== isActive(b)) return activeA ? -1 : 1;
    const byDate = activeA
      ? soonest(a) - soonest(b)
      : (lastPaidMs.get(b.key) ?? 0) - (lastPaidMs.get(a.key) ?? 0);
    return (
      (Number.isNaN(byDate) ? 0 : byDate) || a.title.localeCompare(b.title)
    );
  });
  return ordered;
}

/** The notes under the list: the gate that blocks or the pause, the minimum, and the new-expert hold for an undelivered week. */
function scheduleNotes(
  groups: ReadonlyArray<ScheduleGroup>,
  live: boolean,
  halt: { payoutBlocked: boolean; payoutsPaused: boolean },
  availablePaise: number,
): string[] {
  const anyLine = (test: (l: ScheduleLine) => boolean) =>
    groups.some((g) => g.lines.some(test));
  const payable = anyLine(
    (l) => !!l.expectedPayoutOn || l.state === "AVAILABLE",
  );
  const waiting = anyLine(
    (l) => l.state === "AVAILABLE" || l.state === "IN_HOLD",
  );
  const notes: string[] = [];
  if (live && waiting && halt.payoutBlocked) notes.push(BLOCKED_PAYOUT_NOTE);
  else if (live && waiting && halt.payoutsPaused) {
    notes.push(PAYOUTS_PAUSED_MESSAGE);
  }
  if (
    live &&
    !halt.payoutBlocked &&
    !halt.payoutsPaused &&
    payable &&
    availablePaise < PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT
  ) {
    notes.push(
      `Weekly payouts start once your available balance reaches ${MINIMUM_PAYOUT_TEXT}.`,
    );
  }
  // A week's line counts the standard hold; a new expert's holds run longer.
  if (anyLine((l) => l.state === "NOT_DELIVERED" && l.partLabel !== null)) {
    notes.push(newExpertHoldCopy());
  }
  return notes;
}

/**
 * Groups the read by booking, one line per part and state (rows that read the
 * same line are summed), active bookings first by the soonest date, then
 * finished ones by the latest payment.
 */
export function deriveEarningsSchedule(
  read: EarningsScheduleRead,
  opts: {
    now: Date;
    /** When the expert's batch payouts were created (`batchPayoutTimes`). */
    batchPayoutsCreatedAt: ReadonlyArray<ReadDate>;
    /** A gate refuses every payout whatever the balance (`isPayoutBlocked`). */
    payoutBlocked: boolean;
    /** The stop switch is on or the expert is paused (`payoutsPaused` on the earnings read). */
    payoutsPaused: boolean;
    /** The cap per payout the batch applies (`perPayoutCapPaise` on the earnings read); null when off. */
    perPayoutCapPaise: number | null;
  },
): EarningsSchedule {
  const { now, batchPayoutsCreatedAt, payoutBlocked, payoutsPaused } = opts;
  const live = read.livePayoutsEnabled;
  const { availablePaise, paidOn } = payingBatches(
    read.rows,
    now,
    batchPayoutsCreatedAt,
    opts.perPayoutCapPaise,
  );
  const wordOpts: WordOptions = {
    now,
    live,
    readyPaise: availablePaise,
    batchPayoutsCreatedAt,
    payoutBlocked,
    payoutsPaused,
  };
  const groups = new Map<string, ScheduleGroup>();
  const lastPaidMs = new Map<string, number>();
  for (const row of read.rows) {
    const group = groupOf(groups, row);
    lastPaidMs.set(
      group.key,
      Math.max(
        lastPaidMs.get(group.key) ?? 0,
        toDate(row.paidAt)?.getTime() ?? 0,
      ),
    );
    addRowLines(group, row, wordOpts, paidOn);
  }
  const ordered = orderGroups(groups.values(), lastPaidMs);
  return {
    groups: ordered,
    notes: scheduleNotes(
      ordered,
      live,
      { payoutBlocked, payoutsPaused },
      availablePaise,
    ),
  };
}
