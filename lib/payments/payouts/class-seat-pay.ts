/**
 * A class pays per session held: a seat's earning is one row per session it was sold (`cycleOrdinal`),
 * and row k is dated a full hold after the seat's (k+1)th held session. A session not held dates
 * nothing, so nothing is released for it. The organisation's one row waits for the seat's last session.
 */
import type { Prisma } from "@prisma/client";

import {
  isVerifiedDelivery,
  type MentorshipTranches,
} from "@/lib/booking/entitlement";
import { ownSessionOf } from "@/lib/booking/class-series";
import { lockPlanTranches } from "@/lib/booking/mentorship-cycle";
import { EARNINGS_HOLDING_MISS } from "@/lib/booking/misses";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";

import { PAYOUT_CONSTANTS } from "./constants";
import { convertWholeSeats, type WholeSeat } from "./class-seat-pay-conversion";
import { computeHoldUntil, stampExpertHolds } from "./earnings-hold";
import { sessionTranches } from "./tranche-amounts";

const DAY_MS = 24 * 3_600_000;

/** Rows no release or refund has moved on yet; a hold freezes the status, not the date. */
const UNRELEASED = {
  OR: [
    { status: { in: ["PENDING", "PENDING_TRUST"] } },
    { status: "HELD", preHoldStatus: { in: ["PENDING", "PENDING_TRUST"] } },
  ],
} satisfies Prisma.ExpertEarningsWhereInput &
  Prisma.OrganizationEarningsWhereInput;

const LIVE_SEAT = ["CONFIRMED", "ATTENDED", "HELD"] as const;
const ENDED_CLASS = ["COMPLETED", "CANCELLED"] as const;

/** One tranche per session the seat was sold; null when it stores none, and its earning stays one row. */
export async function resolveClassSeatTranches(
  tx: Pick<Tx, "appointmentParticipant">,
  paymentId: string,
): Promise<MentorshipTranches | null> {
  const seat = await tx.appointmentParticipant.findFirst({
    where: { paymentId, role: "LEARNER" },
    select: { sessionsSold: true },
  });
  const total = new Set(seat?.sessionsSold).size;
  return total > 0 ? sessionTranches(total) : null;
}

const holdFrom = (end: Date) =>
  computeHoldUntil({
    capturedAt: end,
    lastOccurrenceEndsAt: end,
    holdHours: PAYOUT_CONSTANTS.CLASS_SESSION_HOLD_HOURS,
  });

/** What a seat's rows are dated from: its held sessions in order, and whether none it keeps is left. */
export interface HeldSessions {
  ends: Date[];
  allHeld: boolean;
}

/**
 * The seat's held sessions, one per number it was sold. A session given back
 * for a refund is not the seat's, held or not. Pure.
 */
export function heldSessionsOf(args: {
  sessionsSold: readonly number[];
  occurrences: readonly {
    id: string;
    ordinal: number;
    endsAt: Date;
    completionStatus: string;
    isTentative: boolean;
    deletedAt: Date | null;
  }[];
  /** The payment's live refund keys. */
  refundKeys: readonly string[];
}): HeldSessions {
  const givenBack = new Set(
    args.refundKeys.flatMap((key) => {
      const id = ownSessionOf(key)?.occurrenceId;
      return args.occurrences.filter((o) => o.id === id).map((o) => o.ordinal);
    }),
  );
  const kept = new Set(args.sessionsSold.filter((n) => !givenBack.has(n)));
  const endByNumber = new Map<number, Date>();
  for (const o of args.occurrences) {
    if (o.isTentative || !isVerifiedDelivery(o) || !kept.has(o.ordinal)) {
      continue;
    }
    const seen = endByNumber.get(o.ordinal);
    if (!seen || o.endsAt > seen) endByNumber.set(o.ordinal, o.endsAt);
  }
  const ends = [...endByNumber.values()].sort(
    (a, b) => a.getTime() - b.getTime(),
  );
  return { ends, allHeld: kept.size > 0 && ends.length >= kept.size };
}

type DatedRow = { id: string; holdUntilAt: Date | null };

/** Whether a row already carries `target`, with or without the new-expert days its payee adds. */
function carries(row: DatedRow, target: Date | null): boolean {
  if (!row.holdUntilAt || !target) return row.holdUntilAt === target;
  const extra = row.holdUntilAt.getTime() - target.getTime();
  return (
    extra === 0 ||
    extra === PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS * DAY_MS
  );
}

/** Row ids by the date they should carry, only for the rows that do not carry it yet. */
function toRedate<T extends DatedRow>(
  rows: readonly T[],
  targetOf: (row: T) => Date | null,
): Map<number | null, string[]> {
  const byDate = new Map<number | null, string[]>();
  for (const row of rows) {
    const target = targetOf(row);
    if (carries(row, target)) continue;
    const key = target?.getTime() ?? null;
    byDate.set(key, [...(byDate.get(key) ?? []), row.id]);
  }
  return byDate;
}

/**
 * Dates the live seats' rows by the sessions held as they stand now, and clears a date a void took away.
 * On a `finished` class a row past the held sessions keeps the date the class's end gave it.
 */
async function dateLiveSeats(
  tx: Tx,
  seats: ReadonlyMap<string, HeldSessions>,
  finished: boolean,
): Promise<void> {
  const paymentIds = [...seats.keys()];
  const most = Math.max(0, ...[...seats.values()].map((s) => s.ends.length));
  const rows = await tx.expertEarnings.findMany({
    where: {
      paymentId: { in: paymentIds },
      cycleOrdinal: { not: null },
      AND: [
        UNRELEASED,
        {
          OR: [{ holdUntilAt: { not: null } }, { cycleOrdinal: { lt: most } }],
        },
      ],
    },
    select: {
      id: true,
      paymentId: true,
      cycleOrdinal: true,
      holdUntilAt: true,
    },
  });
  const expertDates = toRedate(rows, (row) => {
    const end = seats.get(row.paymentId)?.ends[row.cycleOrdinal ?? 0];
    if (end) return holdFrom(end);
    return finished ? row.holdUntilAt : null;
  });
  for (const [at, ids] of expertDates) {
    const where = { id: { in: ids }, ...UNRELEASED };
    if (at === null) {
      await tx.expertEarnings.updateMany({
        where,
        data: { holdUntilAt: null },
      });
    } else {
      await stampExpertHolds(tx, where, new Date(at));
    }
  }
  const orgRows = await tx.organizationEarnings.findMany({
    where: { paymentId: { in: paymentIds }, ...UNRELEASED },
    select: { id: true, paymentId: true, holdUntilAt: true },
  });
  const orgDates = toRedate(orgRows, (row) => {
    const held = seats.get(row.paymentId);
    const last = held?.allHeld ? held.ends.at(-1) : undefined;
    if (last) return holdFrom(last);
    return finished ? row.holdUntilAt : null;
  });
  for (const [at, ids] of orgDates) {
    await tx.organizationEarnings.updateMany({
      where: { id: { in: ids }, ...UNRELEASED },
      data: { holdUntilAt: at === null ? null : new Date(at) },
    });
  }
}

/**
 * Dates what an ended seat still has undated: no later session will. A refund
 * still owed holds every row through the release gate, and takes the last rows first.
 */
async function dateEndedSeats(
  tx: Tx,
  paymentIds: string[],
  now: Date,
): Promise<void> {
  const undated = {
    paymentId: { in: paymentIds },
    holdUntilAt: null,
    ...UNRELEASED,
  };
  await stampExpertHolds(
    tx,
    { ...undated, cycleOrdinal: { not: null } },
    holdFrom(now),
  );
  await tx.organizationEarnings.updateMany({
    where: undated,
    data: { holdUntilAt: holdFrom(now) },
  });
}

/**
 * Brings every seat of one class to the dates its sessions give it now. Run in
 * the transaction that judged or un-judged a session; safe to run any number of times.
 * The caller takes {@link lockPlanTranches} before its first row lock or write.
 */
export async function dateClassSeatPay(
  tx: Tx,
  args: { appointmentId: string; now: Date },
): Promise<void> {
  const booking = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    relationLoadStrategy: "join",
    select: {
      class: { select: { status: true } },
      occurrences: {
        select: {
          id: true,
          ordinal: true,
          endsAt: true,
          completionStatus: true,
          isTentative: true,
          deletedAt: true,
        },
      },
      participants: {
        where: { role: "LEARNER", status: { in: [...LIVE_SEAT] } },
        select: { paymentId: true, sessionsSold: true },
      },
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: {
          id: true,
          earnings: { select: { cycleOrdinal: true }, take: 1 },
          refunds: {
            where: {
              dedupeKey: { startsWith: "occ:" },
              status: { in: ["PENDING", "SUCCEEDED"] },
            },
            select: { dedupeKey: true },
          },
        },
      },
    },
  });
  if (!booking?.class) return;
  const classEnded = ENDED_CLASS.some((s) => s === booking.class?.status);
  // An ended class owes nothing more once its last miss is made up or refunded.
  const finished =
    classEnded &&
    !(await tx.appointmentOccurrence.findFirst({
      where: { appointmentId: args.appointmentId, ...EARNINGS_HOLDING_MISS },
      select: { id: true },
    }));
  const live = new Map<string, HeldSessions>();
  const ended: string[] = [];
  const whole: WholeSeat[] = [];
  for (const payment of booking.payments) {
    const [earning] = payment.earnings;
    if (!earning) continue;
    const seat = booking.participants.find((p) => p.paymentId === payment.id);
    const bySession = earning.cycleOrdinal !== null;
    if (!seat) {
      if (bySession) ended.push(payment.id);
      continue;
    }
    const held = heldSessionsOf({
      sessionsSold: seat.sessionsSold,
      occurrences: booking.occurrences,
      refundKeys: payment.refunds.flatMap((r) => r.dedupeKey ?? []),
    });
    if (bySession) {
      live.set(payment.id, held);
    } else if (!classEnded) {
      whole.push({
        paymentId: payment.id,
        sessionsSold: seat.sessionsSold,
        held,
      });
    }
  }
  // A seat sold before pay per session joins the rule here, or keeps its one row and its own date.
  const converted = await convertWholeSeats(tx, {
    appointmentId: args.appointmentId,
    seats: whole,
  });
  for (const seat of whole) {
    if (converted.has(seat.paymentId)) live.set(seat.paymentId, seat.held);
  }
  if (live.size > 0) await dateLiveSeats(tx, live, finished);
  if (finished) ended.push(...live.keys());
  if (ended.length > 0) await dateEndedSeats(tx, ended, args.now);
}

/** Class rows no later session will date: the seat is gone, or the class is over with no miss still open. */
const UNDATED_ENDED = {
  holdUntilAt: null,
  ...UNRELEASED,
  payment: {
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    appointment: { classId: { not: null } },
    earnings: { some: { cycleOrdinal: { not: null } } },
    OR: [
      {
        appointmentParticipants: {
          none: { role: "LEARNER", status: { in: [...LIVE_SEAT] } },
        },
      },
      {
        appointment: {
          class: { status: { in: [...ENDED_CLASS] } },
          occurrences: { none: EARNINGS_HOLDING_MISS },
        },
      },
    ],
  },
} satisfies Prisma.ExpertEarningsWhereInput &
  Prisma.OrganizationEarningsWhereInput;

export const UNDATED_ENDED_SEAT_WHERE = {
  ...UNDATED_ENDED,
  cycleOrdinal: { not: null },
} satisfies Prisma.ExpertEarningsWhereInput;

/** The organisation's row can be the only one left undated, when a refund took the seat's last rows whole. */
export const UNDATED_ENDED_ORG_SEAT_WHERE = UNDATED_ENDED;

/**
 * Dates what every ended seat keeps, whichever door ended it: a leave, a removal, a cancelled or
 * finished class, a ban, a refund. One class at a time, so one that fails holds up no other.
 */
export async function dateEndedClassSeats(
  now: Date,
  limit = 100,
): Promise<{ classes: number; errors: string[] }> {
  const oldest = {
    distinct: ["paymentId" as const],
    select: { payment: { select: { appointmentId: true } } },
    orderBy: { createdAt: "asc" as const },
    take: limit,
  };
  const rows = [
    ...(await prisma.expertEarnings.findMany({
      where: UNDATED_ENDED_SEAT_WHERE,
      ...oldest,
    })),
    ...(await prisma.organizationEarnings.findMany({
      where: UNDATED_ENDED_ORG_SEAT_WHERE,
      ...oldest,
    })),
  ];
  const ids = [...new Set(rows.flatMap((r) => r.payment.appointmentId ?? []))];
  const errors: string[] = [];
  for (const appointmentId of ids) {
    try {
      await prisma.$transaction(
        async (tx) => {
          await lockPlanTranches(tx, appointmentId);
          await dateClassSeatPay(tx, { appointmentId, now });
        },
        { timeout: 15_000 },
      );
    } catch (error) {
      errors.push(
        `Could not date class pay on booking ${appointmentId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      reportSentryError(error, {
        subsystem: "payouts",
        op: "class-seat-pay",
        extra: { appointmentId },
      });
    }
  }
  return { classes: ids.length, errors };
}
