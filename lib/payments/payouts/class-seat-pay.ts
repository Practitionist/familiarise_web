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
import {
  AWAITING_HUMAN,
  EARNINGS_HOLDING_MISS,
  isSettleableVoidVerdict,
} from "@/lib/booking/misses";
import { refundNamesSession } from "@/lib/booking/plan-no-show-rules";
import { seatReleasedAt } from "@/lib/booking/seat-history";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";

import { PAYOUT_CONSTANTS } from "./constants";
import { convertWholeSeats, type WholeSeat } from "./class-seat-pay-conversion";
import { computeHoldUntil, stampExpertHolds } from "./earnings-hold";
import {
  lockShares,
  placeShares,
  sharesOfOpenVoids,
  RELEASED_UNSENT_ORG,
  takeBackExpertShares,
  takeBackOrgShares,
} from "./take-back-released";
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

const SESSION_SELECT = {
  id: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  isTentative: true,
  deletedAt: true,
  voidedAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
  seatsSettledAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type ClassSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof SESSION_SELECT;
}>;

const LIVE_SEAT = ["CONFIRMED", "ATTENDED", "HELD"] as const;
const ENDED_CLASS = ["COMPLETED", "CANCELLED"] as const;

/** A session of the class still to be made up, refunded or decided by a person; until then no share is settled by the class's end. */
const OPEN_SESSION = {
  OR: [EARNINGS_HOLDING_MISS, AWAITING_HUMAN],
} satisfies Prisma.AppointmentOccurrenceWhereInput;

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

/** Rows whose date a verdict may write: unreleased ones, and sent ones, whose date says whether they still stand. */
const DATABLE = {
  OR: [...UNRELEASED.OR, { status: { in: ["BATCHED", "PAID"] } }],
} satisfies Prisma.ExpertEarningsWhereInput &
  Prisma.OrganizationEarningsWhereInput;

/**
 * Dates the live seats' rows by the sessions held as they stand now, and clears a date a void took away; a
 * released row that loses its date is taken back first, unless the bank has it. A sent row past the standing
 * sessions loses its date too, so the bank handing it back does not pay it again.
 * On a `finished` class a row past the held sessions keeps the date the class's end gave it.
 */
async function dateLiveSeats(
  tx: Tx,
  seats: ReadonlyMap<string, HeldSessions>,
  finished: boolean,
  now: Date,
): Promise<void> {
  const paymentIds = [...seats.keys()];
  const expertDates = toRedate(await placeShares(tx, paymentIds), (row) => {
    if (row.place === null) return row.holdUntilAt;
    const end = seats.get(row.paymentId)?.ends[row.place];
    if (end)
      return row.sent && row.holdUntilAt ? row.holdUntilAt : holdFrom(end);
    return finished ? row.holdUntilAt : null;
  });
  for (const [at, ids] of expertDates) {
    await takeBackExpertShares(
      tx,
      { id: { in: ids } },
      at === null ? null : new Date(at),
      now,
    );
    const where = { id: { in: ids }, ...DATABLE };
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
    where: {
      paymentId: { in: paymentIds },
      OR: [...DATABLE.OR, ...RELEASED_UNSENT_ORG],
    },
    select: { id: true, paymentId: true, holdUntilAt: true, status: true },
  });
  const orgDates = toRedate(orgRows, (row) => {
    const held = seats.get(row.paymentId);
    const last = held?.allHeld ? held.ends.at(-1) : undefined;
    if (last) {
      return row.status === "PAID" && row.holdUntilAt
        ? row.holdUntilAt
        : holdFrom(last);
    }
    return finished ? row.holdUntilAt : null;
  });
  for (const [at, ids] of orgDates) {
    const holdUntilAt = at === null ? null : new Date(at);
    await takeBackOrgShares(tx, { id: { in: ids } }, holdUntilAt, now);
    await tx.organizationEarnings.updateMany({
      where: { id: { in: ids }, ...DATABLE },
      data: { holdUntilAt },
    });
  }
}

/**
 * Takes back the released share of a seat paid once for the whole class when a session it was sold is open
 * again. It keeps its date: the release waits until that session is made up, refunded or ruled held.
 */
async function takeBackWholeSeats(
  tx: Tx,
  seats: readonly Pick<WholeSeat, "paymentId" | "sessionsSold">[],
  openNumbers: readonly number[],
  now: Date,
): Promise<void> {
  const ids = seats
    .filter(({ sessionsSold }) =>
      openNumbers.some((n) => !sessionsSold.length || sessionsSold.includes(n)),
    )
    .map((s) => s.paymentId);
  if (ids.length === 0) return;
  const paymentId = { in: ids };
  await takeBackExpertShares(tx, { paymentId, cycleOrdinal: null }, null, now);
  await takeBackOrgShares(tx, { paymentId }, null, now);
}

/**
 * Dates what an ended seat still has undated: no later session will. A refund still owed holds every row through
 * the release gate, and takes the last rows first. A session the seat had and that waits for its own refund
 * (`openVoids`) keeps its share back: a released one is taken back while no bank has it.
 */
async function dateEndedSeats(
  tx: Tx,
  paymentIds: string[],
  openVoids: ReadonlyMap<string, number>,
  now: Date,
): Promise<void> {
  const waiting = [...openVoids.keys()];
  const placed = waiting.length > 0 ? await placeShares(tx, waiting) : [];
  const withheld = waiting.flatMap((paymentId) =>
    sharesOfOpenVoids(
      placed.filter((s) => s.paymentId === paymentId),
      openVoids.get(paymentId) ?? 0,
    ),
  );
  if (waiting.length > 0) {
    const experts = { id: { in: withheld } };
    await takeBackExpertShares(tx, experts, null, now);
    await tx.expertEarnings.updateMany({
      where: { ...experts, ...DATABLE },
      data: { holdUntilAt: null },
    });
    const orgs = { paymentId: { in: waiting } };
    await takeBackOrgShares(tx, orgs, null, now);
    await tx.organizationEarnings.updateMany({
      where: { ...orgs, ...DATABLE },
      data: { holdUntilAt: null },
    });
  }
  await stampExpertHolds(
    tx,
    {
      paymentId: { in: paymentIds },
      cycleOrdinal: { not: null },
      holdUntilAt: null,
      ...(withheld.length > 0 ? { id: { notIn: withheld } } : {}),
      ...UNRELEASED,
    },
    holdFrom(now),
  );
  await tx.organizationEarnings.updateMany({
    where: {
      paymentId: { in: paymentIds.filter((id) => !openVoids.has(id)) },
      holdUntilAt: null,
      ...UNRELEASED,
    },
    data: { holdUntilAt: holdFrom(now) },
  });
}

/**
 * How many sessions each seat that left had, and paid for, that were ruled not held afterwards and wait for their
 * refund. On a cancelled class only an unconfirmed verdict waits here: a confirmed one is a person's to decide.
 */
async function openVoidsOfReleased(
  tx: Tx,
  released: readonly {
    paymentId: string;
    seatId: string;
    sessionsSold: readonly number[];
    refundKeys: readonly string[];
  }[],
  occurrences: readonly ClassSession[],
  cancelled: boolean,
): Promise<Map<string, number>> {
  const voids = occurrences.filter(
    (o) =>
      !o.deletedAt &&
      o.completionStatus === "VOIDED" &&
      o.voidedAt &&
      !o.seatsSettledAt &&
      !(cancelled && isSettleableVoidVerdict(o)),
  );
  const counts = new Map<string, number>();
  if (voids.length === 0 || released.length === 0) return counts;
  const releasedAt = await seatReleasedAt(
    tx,
    released.map((s) => s.seatId),
  );
  for (const seat of released) {
    const at = releasedAt.get(seat.seatId);
    if (!at) continue;
    const had = voids.filter(
      (o) =>
        seat.sessionsSold.includes(o.ordinal) &&
        o.startsAt <= at &&
        o.voidedAt &&
        o.voidedAt > at &&
        !seat.refundKeys.some((key) => refundNamesSession(key, o.id)) &&
        !occurrences.some(
          (m) =>
            m.ordinal === o.ordinal && m.endsAt <= at && isVerifiedDelivery(m),
        ),
    );
    const count = new Set(had.map((o) => o.ordinal)).size;
    if (count > 0) counts.set(seat.paymentId, count);
  }
  return counts;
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
      occurrences: { select: SESSION_SELECT },
      participants: {
        where: { role: "LEARNER" },
        select: { id: true, status: true, paymentId: true, sessionsSold: true },
      },
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: {
          id: true,
          earnings: { select: { cycleOrdinal: true }, take: 1 },
          refunds: {
            where: {
              dedupeKey: { not: null },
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
  const live = new Map<string, HeldSessions>();
  const ended: string[] = [];
  const released: Parameters<typeof openVoidsOfReleased>[1][number][] = [];
  const whole: WholeSeat[] = [];
  for (const payment of booking.payments) {
    const [earning] = payment.earnings;
    if (!earning) continue;
    const seat = booking.participants.find((p) => p.paymentId === payment.id);
    const bySession = earning.cycleOrdinal !== null;
    const refundKeys = payment.refunds.flatMap((r) => r.dedupeKey ?? []);
    if (!seat || !LIVE_SEAT.some((s) => s === seat.status)) {
      if (!bySession) continue;
      ended.push(payment.id);
      if (seat) {
        const { id: seatId, sessionsSold } = seat;
        released.push({
          paymentId: payment.id,
          seatId,
          sessionsSold,
          refundKeys,
        });
      }
      continue;
    }
    const held = heldSessionsOf({
      sessionsSold: seat.sessionsSold,
      occurrences: booking.occurrences,
      refundKeys,
    });
    if (bySession) live.set(payment.id, held);
    else {
      whole.push({
        paymentId: payment.id,
        sessionsSold: seat.sessionsSold,
        held,
      });
    }
  }
  const openVoids = await openVoidsOfReleased(
    tx,
    released,
    booking.occurrences,
    booking.class.status === "CANCELLED",
  );
  await lockShares(tx, [
    ...live.keys(),
    ...whole.map((s) => s.paymentId),
    ...openVoids.keys(),
  ]);
  const open =
    live.size + whole.length > 0
      ? await tx.appointmentOccurrence.findMany({
          where: { appointmentId: args.appointmentId, ...OPEN_SESSION },
          select: { ordinal: true },
        })
      : [];
  // An ended class owes nothing more once its last miss is made up or refunded and no session waits for a person.
  const finished = classEnded && open.length === 0;
  // A seat sold before pay per session joins the rule here, or keeps its one row and its own date.
  const converted = await convertWholeSeats(tx, {
    appointmentId: args.appointmentId,
    seats: classEnded ? [] : whole,
  });
  for (const seat of whole) {
    if (converted.has(seat.paymentId)) live.set(seat.paymentId, seat.held);
  }
  await takeBackWholeSeats(
    tx,
    whole.filter((s) => !converted.has(s.paymentId)),
    open.map((o) => o.ordinal),
    args.now,
  );
  if (live.size > 0) await dateLiveSeats(tx, live, finished, args.now);
  if (finished) ended.push(...live.keys());
  if (ended.length > 0) await dateEndedSeats(tx, ended, openVoids, args.now);
}

/** Class rows no later session will date: the seat is gone, or the class is over with no session still open. */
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
          occurrences: { none: OPEN_SESSION },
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
