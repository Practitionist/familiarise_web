/**
 * A class pays per session held: a seat's earning is one row per session it was sold (`cycleOrdinal`),
 * and row k is dated a full hold after the seat's (k+1)th held session. A session not held dates
 * nothing, so nothing is released for it. The organisation's one row waits for the seat's last session, or for the
 * seat to end.
 */
import type { Prisma } from "@prisma/client";

import {
  isVerifiedDelivery,
  type MentorshipTranches,
} from "@/lib/booking/entitlement";
import { lockPlanTranches } from "@/lib/booking/mentorship-cycle";
import {
  AWAITING_HUMAN,
  EARNINGS_HOLDING_MISS,
  isSettleableVoidVerdict,
  voidFinalAt,
} from "@/lib/booking/misses";
import { refundNamesSession } from "@/lib/booking/plan-no-show-rules";
import { seatReleasedAt } from "@/lib/booking/seat-history";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";

import { PAYOUT_CONSTANTS } from "./constants";
import { convertWholeSeats, type WholeSeat } from "./class-seat-pay-conversion";
import { computeHoldUntil, stampExpertHolds } from "./earnings-hold";
import { heldSessionsOf, type HeldSessions } from "./held-sessions";
import { LIVE_SEAT, SEAT_WITHOUT_LEARNER } from "./left-class-seat";
import {
  lockShares,
  type OpenVoids,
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

type DatedRow = { id: string; holdUntilAt: Date | null };

const NEW_EXPERT_MS = PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS * DAY_MS;

/**
 * Whether an expert's row already carries `target`, with or without the new-expert days, which may have ended since.
 * Never on a date another session of the class could have given it: that one is written again, as stamping gives it now.
 */
function carriesExpertDate(
  row: DatedRow,
  target: Date | null,
  sessionDates: ReadonlySet<number>,
): boolean {
  // The caller asks for the row's own date when it is to be kept.
  if (row.holdUntilAt === target) return true;
  if (!row.holdUntilAt || !target) return false;
  const at = target.getTime();
  const extra = row.holdUntilAt.getTime() - at;
  if (extra === 0) return !sessionDates.has(at - NEW_EXPERT_MS);
  return extra === NEW_EXPERT_MS && !sessionDates.has(at + NEW_EXPERT_MS);
}

/** An organisation's row carries no new-expert days. */
const carriesOrgDate = (row: DatedRow, target: Date | null): boolean =>
  row.holdUntilAt?.getTime() === target?.getTime();

/** Row ids by the date they should carry, only for the rows that do not carry it yet. */
function toRedate<T extends DatedRow>(
  rows: readonly T[],
  targetOf: (row: T) => Date | null,
  carries: (row: DatedRow, target: Date | null) => boolean,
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
  occurrences: readonly Pick<ClassSession, "endsAt">[],
  finished: boolean,
  now: Date,
): Promise<void> {
  const paymentIds = [...seats.keys()];
  const sessionDates = new Set(
    occurrences.map((o) => holdFrom(o.endsAt).getTime()),
  );
  const expertDates = toRedate(
    await placeShares(tx, paymentIds),
    (row) => {
      if (row.place === null) return row.holdUntilAt;
      const end = seats.get(row.paymentId)?.ends[row.place];
      if (end)
        return row.sent && row.holdUntilAt ? row.holdUntilAt : holdFrom(end);
      return finished ? row.holdUntilAt : null;
    },
    (row, target) => carriesExpertDate(row, target, sessionDates),
  );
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
  const orgDates = toRedate(
    orgRows,
    (row) => {
      const held = seats.get(row.paymentId);
      const last = held?.allHeld ? held.ends.at(-1) : undefined;
      if (last) {
        return row.status === "PAID" && row.holdUntilAt
          ? row.holdUntilAt
          : holdFrom(last);
      }
      return finished ? row.holdUntilAt : null;
    },
    carriesOrgDate,
  );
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
 * (`openVoids`) keeps its share back: a released one is taken back while no bank has it. The organisation's share
 * also stays undated while one of those sessions has no verdict yet (`unjudged`).
 */
async function dateEndedSeats(
  tx: Tx,
  paymentIds: string[],
  { openVoids, unjudged }: OwnSessionsWaiting,
  now: Date,
): Promise<void> {
  const waiting = [...openVoids.keys()];
  const placed = waiting.length > 0 ? await placeShares(tx, waiting) : [];
  const withheld = waiting.flatMap((paymentId) =>
    sharesOfOpenVoids(
      placed.filter((s) => s.paymentId === paymentId),
      openVoids.get(paymentId) ?? { count: 0 },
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
      paymentId: {
        in: paymentIds.filter((id) => !openVoids.has(id) && !unjudged.has(id)),
      },
      holdUntilAt: null,
      ...UNRELEASED,
    },
    data: { holdUntilAt: holdFrom(now) },
  });
}

/** What a seat that left still waits for on the sessions it had, by payment. */
interface OwnSessionsWaiting {
  /** Sessions whose void was not final when the seat left, waiting for a confirmation or a refund, counted. */
  openVoids: ReadonlyMap<string, OpenVoids>;
  /** Seats with a session no verdict has been given on yet. */
  unjudged: ReadonlySet<string>;
}

/**
 * Reads {@link OwnSessionsWaiting} for the seats that left. On a cancelled class only an unconfirmed verdict waits
 * here: a confirmed one is a person's to decide, and holds the seat's earnings.
 */
async function ownSessionsWaiting(
  tx: Tx,
  released: readonly {
    paymentId: string;
    seatId: string;
    sessionsSold: readonly number[];
    refundKeys: readonly string[];
    /** The refunds still to be sent or settled. */
    unsettledKeys: readonly string[];
  }[],
  occurrences: readonly ClassSession[],
  cancelled: boolean,
): Promise<OwnSessionsWaiting> {
  const openVoids = new Map<string, OpenVoids>();
  const unjudged = new Set<string>();
  const undecided = occurrences.filter(
    (o) =>
      !o.deletedAt &&
      ((o.completionStatus === "SCHEDULED" && !o.isTentative) ||
        (o.completionStatus === "VOIDED" &&
          o.voidedAt &&
          !o.seatsSettledAt &&
          !(cancelled && isSettleableVoidVerdict(o)))),
  );
  if (undecided.length === 0 || released.length === 0) {
    return { openVoids, unjudged };
  }
  const releasedAt = await seatReleasedAt(
    tx,
    released.map((s) => s.seatId),
  );
  for (const seat of released) {
    const at = releasedAt.get(seat.seatId);
    if (!at) continue;
    const had = undecided.filter(
      (o) =>
        seat.sessionsSold.includes(o.ordinal) &&
        o.startsAt <= at &&
        !seat.refundKeys.some((key) => refundNamesSession(key, o.id)) &&
        !occurrences.some(
          (m) =>
            m.ordinal === o.ordinal && m.endsAt <= at && isVerifiedDelivery(m),
        ),
    );
    // A void final by the release was refunded with it; one still waiting for its confirmation then was not.
    const voided = had.filter((o) => {
      const finalAt = voidFinalAt(o);
      return o.voidedAt && (!finalAt || finalAt > at);
    });
    const count = new Set(voided.map((o) => o.ordinal)).size;
    if (count > 0) {
      const releaseUnsettled = seat.unsettledKeys.some(
        (key) => !had.some((o) => refundNamesSession(key, o.id)),
      );
      const held = occurrences.filter(
        (o) =>
          seat.sessionsSold.includes(o.ordinal) &&
          o.endsAt <= at &&
          isVerifiedDelivery(o),
      );
      openVoids.set(seat.paymentId, {
        count,
        ...(releaseUnsettled
          ? { kept: new Set(held.map((o) => o.ordinal)).size }
          : {}),
      });
    }
    if (had.some((o) => o.completionStatus === "SCHEDULED")) {
      unjudged.add(seat.paymentId);
    }
  }
  return { openVoids, unjudged };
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
          refundOwedKey: true,
          earnings: {
            select: { cycleOrdinal: true },
            orderBy: { id: "asc" },
            take: 1,
          },
          refunds: {
            where: {
              dedupeKey: { not: null },
              status: { in: ["PENDING", "SUCCEEDED"] },
            },
            select: { dedupeKey: true, status: true },
          },
        },
      },
    },
  });
  if (!booking?.class) return;
  const classEnded = ENDED_CLASS.some((s) => s === booking.class?.status);
  const live = new Map<string, HeldSessions>();
  const ended: string[] = [];
  const released: Parameters<typeof ownSessionsWaiting>[1][number][] = [];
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
          unsettledKeys: [
            payment.refundOwedKey,
            ...payment.refunds.map((r) =>
              r.status === "PENDING" ? r.dedupeKey : null,
            ),
          ].flatMap((key) => key ?? []),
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
  const waiting = await ownSessionsWaiting(
    tx,
    released,
    booking.occurrences,
    booking.class.status === "CANCELLED",
  );
  await lockShares(tx, [
    ...live.keys(),
    ...whole.map((s) => s.paymentId),
    ...waiting.openVoids.keys(),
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
  if (live.size > 0) {
    await dateLiveSeats(tx, live, booking.occurrences, finished, args.now);
  }
  if (finished) ended.push(...live.keys());
  if (ended.length > 0) await dateEndedSeats(tx, ended, waiting, args.now);
}

const UNDATED = { holdUntilAt: null, ...UNRELEASED };

/** A class payment whose rows no later session will date: its learner is gone, or the class is over with no session still open. */
const ENDED_CLASS_SEAT = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
  appointment: { classId: { not: null } },
  earnings: { some: { cycleOrdinal: { not: null } } },
  OR: [
    SEAT_WITHOUT_LEARNER,
    {
      appointment: {
        class: { status: { in: [...ENDED_CLASS] } },
        occurrences: { none: OPEN_SESSION },
      },
    },
  ],
} satisfies Prisma.PaymentWhereInput;

export const UNDATED_ENDED_SEAT_WHERE = {
  ...UNDATED,
  payment: ENDED_CLASS_SEAT,
  cycleOrdinal: { not: null },
} satisfies Prisma.ExpertEarningsWhereInput;

/** The organisation's row can be the only one left undated, when a refund took the seat's last rows whole. */
export const UNDATED_ENDED_ORG_SEAT_WHERE = {
  ...UNDATED,
  payment: ENDED_CLASS_SEAT,
} satisfies Prisma.OrganizationEarningsWhereInput;

/**
 * Dates what every ended seat keeps, whichever door ended it: a leave, a removal, a cancelled or finished class, a
 * ban, a refund. One class at a time, so one that fails holds up no other. A seat that waits stays undated, so a run
 * takes the next `limit` classes after `after` and answers where the following one resumes, null to start over.
 */
export async function dateEndedClassSeats(
  now: Date,
  limit = 100,
  after: string | null = null,
): Promise<{ classes: number; errors: string[]; resumeAfter: string | null }> {
  const read = (from: string | null) =>
    prisma.appointment.findMany({
      where: {
        ...(from ? { id: { gt: from } } : {}),
        payments: {
          some: {
            OR: [
              { earnings: { some: UNDATED_ENDED_SEAT_WHERE } },
              {
                organizationEarnings: { some: UNDATED_ENDED_ORG_SEAT_WHERE },
              },
            ],
          },
        },
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: limit,
    });
  const page = await read(after);
  const classes = page.length === 0 && after ? await read(null) : page;
  const errors: string[] = [];
  for (const { id: appointmentId } of classes) {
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
  return {
    classes: classes.length,
    errors,
    resumeAfter: classes.length < limit ? null : (classes.at(-1)?.id ?? null),
  };
}
