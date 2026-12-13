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
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";

export const SCHEDULE_PLAN_TYPES = [
  "class",
  "subscription",
  "webinar",
  "consultation",
  "product",
  "other",
] as const;
export type SchedulePlanType = (typeof SCHEDULE_PLAN_TYPES)[number];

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
  refundTiming: "before" | "after" | "mixed" | null;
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

function wordsFor(
  state: ScheduleState,
  row: EarningsScheduleRow,
  partLabel: string | null,
  opts: {
    now: Date;
    live: boolean;
    readyPaise: number;
    batchPayoutsCreatedAt: ReadonlyArray<Date | string>;
    payoutBlocked: boolean;
    /** Whether the batch starting at that instant mints a payout for this expert. */
    pays: (batch: Date) => boolean;
  },
): Words {
  const { now, live, readyPaise, batchPayoutsCreatedAt, payoutBlocked, pays } =
    opts;
  const existing = (status: EarningStatus): Words => {
    const p = deriveEarningPresentation(
      {
        status,
        holdUntilAt: row.holdUntilAt,
        holds: row.disputeHold ? [{ reason: "DISPUTE" }] : [],
        expertSharePaise: row.sharePaise,
      },
      {
        now,
        livePayoutsEnabled: live,
        readyPaise,
        batchPayoutsCreatedAt,
        payoutBlocked,
      },
    );
    return {
      label: p.label,
      tone: p.tone,
      line: p.line,
      expectedPayoutOn: null,
    };
  };
  switch (state) {
    case "NOT_DELIVERED":
      return partLabel
        ? {
            label: "Not delivered yet",
            tone: "neutral",
            line: `${partLabel}. Available ${WEEK_HOLD_DAYS} days after this week's sessions are delivered.`,
            expectedPayoutOn: null,
          }
        : existing("PENDING");
    case "IN_HOLD": {
      const on = toDate(row.holdUntilAt);
      if (!on || on <= now) return existing("PENDING");
      const batch = takingBatchAt(on, batchPayoutsCreatedAt);
      const available = `Available on ${payoutDay(on)}.`;
      if (!live || payoutBlocked) {
        return {
          label: "Pending",
          tone: "neutral",
          line: available,
          expectedPayoutOn: null,
        };
      }
      const payable = pays(batch);
      return {
        label: "Pending",
        tone: "neutral",
        line: payable
          ? `${available} Goes into the weekly payout on ${payoutDay(batch)}.`
          : `${available} ${BELOW_MINIMUM_PAYOUT_LINE}`,
        expectedPayoutOn: payable ? batch : null,
      };
    }
    case "AVAILABLE": {
      if (!live) return existing("READY");
      if (payoutBlocked) {
        return {
          label: "Available",
          tone: "info",
          line: BLOCKED_PAYOUT_LINE,
          expectedPayoutOn: null,
        };
      }
      const next = takingBatchAt(now, batchPayoutsCreatedAt);
      const batch = pays(next) ? next : null;
      return {
        label: "Available",
        tone: "info",
        line: weeklyPayoutLine(batch),
        expectedPayoutOn: batch,
      };
    }
    case "IN_REVIEW":
      return { ...UNSENT_PAYOUT_WORDS.PENDING, expectedPayoutOn: null };
    case "APPROVED":
      return { ...UNSENT_PAYOUT_WORDS.APPROVED, expectedPayoutOn: null };
    case "ON_ITS_WAY":
      // A claimed payout may not have reached the gateway yet; only its reference proves it did.
      return row.payoutSubmitted
        ? { ...UNSENT_PAYOUT_WORDS.PROCESSING, expectedPayoutOn: null }
        : { ...UNSENT_PAYOUT_WORDS.SENDING, expectedPayoutOn: null };
    case "PAID": {
      const at = toDate(row.paidAt);
      return {
        label: "Paid",
        tone: "success",
        line: at ? `Paid on ${payoutDay(at)}.` : "Paid out to your bank",
        expectedPayoutOn: null,
      };
    }
    case "CLAWED_BACK":
      return {
        label: "Taken back",
        tone: "caution",
        line: "Taken back after a refund.",
        expectedPayoutOn: null,
      };
    case "AWAITING_ORG":
      return existing("PENDING_TRUST");
    case "HELD":
      return existing("HELD");
    case "REFUNDED":
      return existing("REFUNDED");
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
  },
): EarningsSchedule {
  const { batchPayoutsCreatedAt, payoutBlocked } = opts;
  const live = read.livePayoutsEnabled;
  const groups = new Map<string, ScheduleGroup>();
  const lastPaidMs = new Map<string, number>();
  const net = (row: EarningsScheduleRow) =>
    Math.max(0, row.sharePaise - row.refundedPaise);
  const availablePaise = read.rows
    .filter((row) => scheduleStateOf(row) === "AVAILABLE")
    .reduce((sum, row) => sum + net(row), 0);
  // Holds that end in time for a batch add to what that batch would see.
  const releases = read.rows.flatMap((row) => {
    const on = toDate(row.holdUntilAt);
    return scheduleStateOf(row) === "IN_HOLD" && on && on > opts.now
      ? [
          {
            batchMs: takingBatchAt(on, batchPayoutsCreatedAt).getTime(),
            paise: net(row),
          },
        ]
      : [];
  });
  // Batches in date order: one that sees the minimum mints everything it sees, so the next starts from nothing.
  const seen = new Map<number, number>([
    [takingBatchAt(opts.now, batchPayoutsCreatedAt).getTime(), availablePaise],
  ]);
  for (const r of releases) {
    seen.set(r.batchMs, (seen.get(r.batchMs) ?? 0) + r.paise);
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
  const pays = (batch: Date) => paying.has(batch.getTime());
  const wordOpts = {
    now: opts.now,
    live,
    readyPaise: availablePaise,
    batchPayoutsCreatedAt,
    payoutBlocked,
    pays,
  };
  for (const row of read.rows) {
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
    const state = scheduleStateOf(row);
    const partLabel = row.ordinal === null ? null : `Week ${row.ordinal + 1}`;
    const words = wordsFor(state, row, partLabel, wordOpts);
    // A paid earning refunded in part: it was paid in full when every refund came after the payout.
    const reversedAfterPayout =
      state === "PAID" && row.refundedPaise > 0 && row.refundTiming === "after";
    let amountPaise = net(row);
    if (state === "CLAWED_BACK" || state === "REFUNDED") {
      amountPaise = row.refundedPaise;
    } else if (reversedAfterPayout) {
      amountPaise = row.sharePaise;
    }
    lastPaidMs.set(
      key,
      Math.max(lastPaidMs.get(key) ?? 0, toDate(row.paidAt)?.getTime() ?? 0),
    );
    addLine(group, {
      ordinal: row.ordinal,
      partLabel,
      state,
      ...words,
      amountPaise,
      availableOn: state === "IN_HOLD" ? toDate(row.holdUntilAt) : null,
    });
    if (state === "PAID" && row.refundedPaise > 0) {
      const reversal = reversedAfterPayout ? "CLAWED_BACK" : "REFUNDED";
      addLine(group, {
        ordinal: row.ordinal,
        partLabel,
        state: reversal,
        ...wordsFor(reversal, row, partLabel, wordOpts),
        amountPaise: row.refundedPaise,
        availableOn: null,
      });
    }
  }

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
  const ordered = [...groups.values()];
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

  const payable = ordered.some((g) =>
    g.lines.some((l) => l.expectedPayoutOn || l.state === "AVAILABLE"),
  );
  const waiting = ordered.some((g) =>
    g.lines.some((l) => l.state === "AVAILABLE" || l.state === "IN_HOLD"),
  );
  const notes: string[] = [];
  if (live && payoutBlocked && waiting) notes.push(BLOCKED_PAYOUT_NOTE);
  if (
    live &&
    !payoutBlocked &&
    payable &&
    availablePaise < PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT
  ) {
    notes.push(
      `Weekly payouts start once your available balance reaches ${MINIMUM_PAYOUT_TEXT}.`,
    );
  }
  // A week's line counts the standard hold; a new expert's holds run longer.
  const undeliveredWeek = ordered.some((g) =>
    g.lines.some((l) => l.state === "NOT_DELIVERED" && l.partLabel !== null),
  );
  if (undeliveredWeek) notes.push(newExpertHoldCopy());
  return { groups: ordered, notes };
}
