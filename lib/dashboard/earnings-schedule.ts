/**
 * The "When you get paid" section of the consultant Earnings page: every
 * earning, grouped by booking and part, with the state it is in and the day it
 * goes out. Pure and Prisma-free (type-only imports), so the client and a jest
 * pin both run it; `lib/data/consultant-earnings-schedule.ts` reads its input.
 */

import type { EarningStatus, PayoutStatus } from "@prisma/client";
import type { Tone } from "@/lib/dashboard/money-state";
import {
  BELOW_MINIMUM_PAYOUT_LINE,
  BLOCKED_PAYOUT_LINE,
  UNSENT_PAYOUT_WORDS,
  deriveEarningPresentation,
  payoutDay,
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
} from "@/lib/payments/payouts/constants";

export const SCHEDULE_PLAN_TYPES = [
  "class",
  "subscription",
  "webinar",
  "consultation",
  "product",
  "other",
] as const;
export type SchedulePlanType = (typeof SCHEDULE_PLAN_TYPES)[number];

/** When a paid earning's refunds reached it: all after the payout, all before, or some of each (or unknown). */
type RefundTiming = "before" | "after" | "mixed";

/** One grouped row of the read: earnings of one booking, part and state, summed. */
export interface EarningsScheduleRow {
  planType: SchedulePlanType;
  planId: string | null;
  title: string | null;
  appointmentId: string | null;
  /** The booking's first live session; null when it has none. */
  startedOn: Date | string | null;
  /** `cycleOrdinal`: the 0-based subscription week; null for a whole booking. */
  ordinal: number | null;
  status: EarningStatus;
  holdUntilAt: Date | string | null;
  wasPaid: boolean;
  payoutStatus: PayoutStatus | null;
  /** The payout carries the gateway's reference, so the bank has been asked to pay it. */
  payoutSubmitted: boolean;
  disputeHold: boolean;
  /**
   * For a paid earning with refunds: whether every refund of its payment reached
   * the earnings after it was paid, every one before, or some of each (or unknown).
   */
  refundTiming: RefundTiming | null;
  /** Money is owed on its payment (a refund in flight or owed, a chargeback, an unpaid overage), so no batch takes it yet. */
  moneyOwed: boolean;
  sharePaise: number;
  refundedPaise: number;
  paidAt: Date | string | null;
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
  /** The 0-based subscription week; null for a whole booking. */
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

const toDate = (d: Date | string | null): Date | null =>
  d === null ? null : new Date(d);
const WEEK_HOLD_DAYS = PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.MENTORSHIP / 24;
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
        return "ON_ITS_WAY";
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
  batchPayoutsCreatedAt: ReadonlyArray<Date | string>;
  payoutBlocked: boolean;
  payoutsPaused: boolean;
  /** The batch that mints money seen by the batch starting at that instant; null when none does. */
  paidBy: (batch: Date) => Date | null;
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
    },
  );
  return { label: p.label, tone: p.tone, line: p.line, expectedPayoutOn: null };
}

/** Money in its hold: the day it becomes available, then the batch that mints it, when one does. */
function inHoldWords(row: EarningsScheduleRow, opts: WordOptions): Words {
  const on = toDate(row.holdUntilAt);
  if (!on || on <= opts.now) return rowWords("PENDING", row, opts);
  const available = `Available on ${payoutDay(on)}.`;
  const pending = { label: "Pending", tone: "neutral" as const };
  if (!opts.live || opts.payoutBlocked || opts.payoutsPaused || row.moneyOwed) {
    return { ...pending, line: available, expectedPayoutOn: null };
  }
  const paidOn = opts.paidBy(takingBatchAt(on, opts.batchPayoutsCreatedAt));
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

/** Available money: reserved while payouts are off, no day while a gate refuses or payouts are paused, else the batch that mints it. */
function availableWords(row: EarningsScheduleRow, opts: WordOptions): Words {
  if (!opts.live) return rowWords("READY", row, opts);
  const available = { label: "Available", tone: "info" as const };
  if (opts.payoutBlocked) {
    return { ...available, line: BLOCKED_PAYOUT_LINE, expectedPayoutOn: null };
  }
  if (opts.payoutsPaused) {
    return {
      ...available,
      line: PAYOUTS_PAUSED_MESSAGE,
      expectedPayoutOn: null,
    };
  }
  if (row.moneyOwed) {
    return { ...available, line: MONEY_OWED_LINE, expectedPayoutOn: null };
  }
  const batch = opts.paidBy(
    takingBatchAt(opts.now, opts.batchPayoutsCreatedAt),
  );
  return {
    ...available,
    line: weeklyPayoutLine(batch),
    expectedPayoutOn: batch,
  };
}

/** A week not yet delivered names when it becomes available; a whole booking keeps its row words. */
function undeliveredWords(
  row: EarningsScheduleRow,
  partLabel: string | null,
  opts: WordOptions,
): Words {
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
): Words {
  switch (state) {
    case "NOT_DELIVERED":
      return undeliveredWords(row, partLabel, opts);
    case "IN_HOLD":
      return inHoldWords(row, opts);
    case "AVAILABLE":
      return availableWords(row, opts);
    case "IN_REVIEW":
      return { ...UNSENT_PAYOUT_WORDS.PENDING, expectedPayoutOn: null };
    case "APPROVED":
      return { ...UNSENT_PAYOUT_WORDS.APPROVED, expectedPayoutOn: null };
    case "ON_ITS_WAY":
      // A claimed payout may not have reached the gateway yet; only its reference proves it did.
      return row.payoutSubmitted
        ? { ...UNSENT_PAYOUT_WORDS.PROCESSING, expectedPayoutOn: null }
        : { ...UNSENT_PAYOUT_WORDS.SENDING, expectedPayoutOn: null };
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

/**
 * The batches in date order, as the mint runs them: each sees what is available
 * plus what has left its hold by then; one that reaches the minimum mints all it
 * sees, so the next starts from nothing.
 */
function payingBatches(
  rows: ReadonlyArray<EarningsScheduleRow>,
  now: Date,
  batchPayoutsCreatedAt: ReadonlyArray<Date | string>,
): { availablePaise: number; paidBy: (batch: Date) => Date | null } {
  // Only what the batch would take: nothing owed on the payment.
  const availablePaise = rows
    .filter((row) => scheduleStateOf(row) === "AVAILABLE" && !row.moneyOwed)
    .reduce((sum, row) => sum + netPaise(row), 0);
  const seen = new Map<number, number>([
    [takingBatchAt(now, batchPayoutsCreatedAt).getTime(), availablePaise],
  ]);
  for (const row of rows) {
    const on = toDate(row.holdUntilAt);
    if (scheduleStateOf(row) !== "IN_HOLD" || row.moneyOwed) continue;
    if (!on || on <= now) continue;
    const batchMs = takingBatchAt(on, batchPayoutsCreatedAt).getTime();
    seen.set(batchMs, (seen.get(batchMs) ?? 0) + netPaise(row));
  }
  const paying = new Set<number>();
  let carried = 0;
  for (const batchMs of [...seen.keys()].sort((a, b) => a - b)) {
    carried += seen.get(batchMs) ?? 0;
    if (carried >= PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT) {
      paying.add(batchMs);
      carried = 0;
    }
  }
  return {
    availablePaise,
    // Money a batch below the minimum leaves carries to the next batch that mints.
    paidBy: (batch: Date) => {
      const paidMs = [...paying]
        .sort((a, b) => a - b)
        .find((ms) => ms >= batch.getTime());
      return paidMs === undefined ? null : new Date(paidMs);
    },
  };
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

/**
 * A row's lines. A reversal line shows the amount reversed; a paid earning
 * refunded in part also shows its reversal, and was paid in full only when
 * every refund came after the payout.
 */
function addRowLines(
  group: ScheduleGroup,
  row: EarningsScheduleRow,
  opts: WordOptions,
): void {
  const state = scheduleStateOf(row);
  const partLabel = row.ordinal === null ? null : `Week ${row.ordinal + 1}`;
  const partReversal = state === "PAID" && row.refundedPaise > 0;
  const reversedAfterPayout = partReversal && row.refundTiming === "after";
  let amountPaise = netPaise(row);
  if (state === "CLAWED_BACK" || state === "REFUNDED") {
    amountPaise = row.refundedPaise;
  } else if (reversedAfterPayout) {
    amountPaise = row.sharePaise;
  }
  addLine(group, {
    ordinal: row.ordinal,
    partLabel,
    state,
    ...wordsFor(state, row, partLabel, opts),
    amountPaise,
    availableOn: state === "IN_HOLD" ? toDate(row.holdUntilAt) : null,
  });
  if (!partReversal) return;
  const reversal = reversedAfterPayout ? "CLAWED_BACK" : "REFUNDED";
  addLine(group, {
    ordinal: row.ordinal,
    partLabel,
    state: reversal,
    ...wordsFor(reversal, row, partLabel, opts),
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
    batchPayoutsCreatedAt: ReadonlyArray<Date | string>;
    /** A gate refuses every payout whatever the balance (`isPayoutBlocked`). */
    payoutBlocked: boolean;
    /** The stop switch is on or the expert is paused (`payoutsPaused` on the earnings read). */
    payoutsPaused: boolean;
  },
): EarningsSchedule {
  const { now, batchPayoutsCreatedAt, payoutBlocked, payoutsPaused } = opts;
  const live = read.livePayoutsEnabled;
  const { availablePaise, paidBy } = payingBatches(
    read.rows,
    now,
    batchPayoutsCreatedAt,
  );
  const wordOpts: WordOptions = {
    now,
    live,
    readyPaise: availablePaise,
    batchPayoutsCreatedAt,
    payoutBlocked,
    payoutsPaused,
    paidBy,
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
    addRowLines(group, row, wordOpts);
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
