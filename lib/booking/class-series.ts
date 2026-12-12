/**
 * #1780 — the class-series ledger: what one seat bought, what it has been
 * delivered, and what a session of it is worth. One helper, so the seat-leave
 * quote, the series cancel, the make-up sweep and the skip route can never
 * disagree about a unit.
 *
 * Definitions (decision 10):
 *   - N is ClassPlan.totalSessions.
 *   - A seat "holds" a session that starts after the seat was created, so a
 *     mid-series joiner never pays for, or is refunded for, sessions before it.
 *   - heldCount = the seat's stored sessionsPurchased (#1819); on a legacy
 *     seat, the held sessions delivered or still live, by distinct ordinal,
 *     capped at N, with zero falling back to N.
 *   - unit = floor(seat amount / heldCount), in BigInt; rounding favours the
 *     buyer on every series-level amount (amount − unit × delivered).
 *   - delivered = endsAt ≤ now and not CANCELLED/RESCHEDULED/VOIDED; in progress =
 *     a live SCHEDULED row with startsAt ≤ now < endsAt; remaining = live
 *     SCHEDULED rows starting after now; neverScheduled is the rest.
 *   - An in-progress session counts as delivered when the attendee leaves
 *     (they chose to go after it started) and as refundable when the host
 *     cancels the series (the host's act, not the buyer's).
 */

import type {
  OccurrenceCompletionStatus,
  OccurrenceOutcome,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { owedBalancePaise } from "@/lib/payments/refundable-balance";
import {
  handRefundPaidSchema,
  topUpDoorKey,
} from "@/lib/payments/operations/top-up-record";
import { classSessionsSold, soldAsOwedMiss } from "./class-enrolment";
import { HOST_ATTRIBUTED_OUTCOMES } from "./session-outcome";
import { INCIDENT_REFUND_KEY_PREFIX } from "./incident-keys";
import { isNegativeMoneyOutcome, missedAt } from "./misses";

export interface LedgerOccurrence {
  /** Present where the reader needs to name the session, as a release's incident overlap does. */
  id?: string;
  ordinal: number;
  startsAt: Date;
  endsAt: Date;
  completionStatus: OccurrenceCompletionStatus;
  movedAt: Date | null;
  /** #1780 row 4 — a session the host cancelled; still counts toward N. */
  hostCancelledAt?: Date | null;
  /** #1569 — a held session voided by the outcome sweep; a miss like a cancel. */
  voidedAt?: Date | null;
  outcome?: OccurrenceOutcome | null;
  /** A negative verdict's confirmation; a void whose verdict is unconfirmed is not yet a series miss. */
  outcomeConfirmedAt?: Date | null;
  /** When a miss was made up or its seats refunded: what a seat bought before it was sold. */
  seatsSettledAt?: Date | null;
  /** A make-up written after a seat was bought was not part of what it was sold. */
  createdAt?: Date;
}

/** #1569 — host-cancelled or voided: owed a make-up or a refund, never delivered. */
const isMissed = (o: LedgerOccurrence) => !!(o.hostCancelledAt ?? o.voidedAt);

/** A void whose negative verdict nobody confirmed yet: it feeds neither the exit right nor the reliability flag. */
const isUnconfirmedVoid = (o: LedgerOccurrence) =>
  !!o.voidedAt &&
  !o.hostCancelledAt &&
  isNegativeMoneyOutcome(o.outcome ?? null) &&
  !o.outcomeConfirmedAt;

/** A miss the series ledger counts. */
const isSeriesMiss = (o: LedgerOccurrence) =>
  isMissed(o) && !isUnconfirmedVoid(o);

/** D6 — a miss the host answers for: every host cancel, and CUT_SHORT/HOST_ABSENT voids. */
const isHostMiss = (o: LedgerOccurrence) =>
  !!o.hostCancelledAt ||
  (!!o.voidedAt && !!o.outcome && HOST_ATTRIBUTED_OUTCOMES.includes(o.outcome));

export interface SeatLedger {
  N: number;
  heldCount: number;
  unitPaise: bigint;
  deliveredHeld: number;
  /** Held sessions under way right now: delivered for a leave, refundable for a host cancel. */
  inProgressHeld: number;
  /** Live sessions the seat holds that have not started, earliest first. */
  remaining: { startsAt: Date; movedAt: Date | null }[];
  neverScheduled: number;
  /** Sessions sold to the seat that no row ever placed: not delivered, live or missed, by distinct ordinal. */
  unplaced: number;
}

const DEAD = new Set<OccurrenceCompletionStatus>([
  "CANCELLED",
  "RESCHEDULED",
  "VOIDED",
]);

/** Whether a seat had the session by `now`: it ended by then and was not cancelled, moved or voided. */
export const isDelivered = (
  o: Pick<LedgerOccurrence, "endsAt" | "completionStatus">,
  now: Date,
) => o.endsAt <= now && !DEAD.has(o.completionStatus);

const isLiveAhead = (o: LedgerOccurrence, now: Date) =>
  o.completionStatus === "SCHEDULED" && o.startsAt > now;

const isInProgress = (o: LedgerOccurrence, now: Date) =>
  o.completionStatus === "SCHEDULED" && o.startsAt <= now && o.endsAt > now;

/** A released row awaits its new time and a cancelled one runs nothing: neither has begun. */
const BEGUN_EXCEPT = new Set<OccurrenceCompletionStatus>([
  "CANCELLED",
  "RESCHEDULED",
]);

/** A ledger row as the shared enrolment rule reads it. */
const enrolmentRow = (o: LedgerOccurrence) => ({
  ...o,
  hostCancelledAt: o.hostCancelledAt ?? null,
  voidedAt: o.voidedAt ?? null,
  seatsSettledAt: o.seatsSettledAt ?? null,
  outcome: o.outcome ?? null,
  outcomeConfirmedAt: o.outcomeConfirmedAt ?? null,
});

/**
 * The session numbers a seat with a stored count was sold, from what checkout
 * sold at its join time (`classSessionsSold`). A seat bought before a miss
 * owed then was sold counts it without that miss and with any lapsed session
 * ahead; whichever reading its stored count matches is the seat's, the older
 * on a tie. Null for a legacy seat, or a count neither reading gives.
 */
export function seatSoldOrdinals(args: {
  N: number;
  joinedAt: Date;
  occurrences: LedgerOccurrence[];
  sessionsPurchased?: number | null;
}): ReadonlySet<number> | null {
  const bought = args.sessionsPurchased;
  if (!bought) return null;
  const at = args.joinedAt;
  const { sold } = classSessionsSold(args.occurrences.map(enrolmentRow), at);
  const now = new Set(sold.map((o) => o.ordinal));
  const owedBefore = new Set(
    sold
      .filter((o) => soldAsOwedMiss(o) && o.startsAt <= at)
      .map((o) => o.ordinal),
  );
  const lapsedAhead = args.occurrences
    .filter(
      (o) =>
        o.startsAt > at && (o.createdAt ?? at) <= at && !now.has(o.ordinal),
    )
    .map((o) => o.ordinal);
  const before = new Set([
    ...[...now].filter((n) => !owedBefore.has(n)),
    ...lapsedAhead,
  ]);
  if (bought === now.size && now.size !== before.size) return now;
  if (bought === before.size) return before;
  return null;
}

/** The ledger for one seat, from its sessions. Pure. */
export function seatLedgerFrom(args: {
  N: number;
  amountPaise: bigint | number;
  joinedAt: Date;
  occurrences: LedgerOccurrence[];
  now: Date;
  /** #1819 — the stored fact; null on a legacy seat, which falls back to the derivation. */
  sessionsPurchased?: number | null;
}): SeatLedger {
  const { N, joinedAt, now } = args;
  const sold = seatSoldOrdinals(args);
  const held = args.occurrences.filter((o) =>
    sold ? sold.has(o.ordinal) : o.startsAt > joinedAt,
  );
  const delivered = held.filter((o) => isDelivered(o, now));
  const inProgress = held.filter((o) => isInProgress(o, now));
  const remaining = held
    .filter((o) => isLiveAhead(o, now))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  // A missed session (host-cancelled or voided) keeps its place in the seat's
  // count (E-2): it is made up or refunded one unit, so the unit must not move.
  const missed = held.filter(isMissed);
  const ordinals = new Set(
    [...delivered, ...inProgress, ...remaining, ...missed].map(
      (o) => o.ordinal,
    ),
  );
  const heldCount = args.sessionsPurchased || Math.min(N, ordinals.size) || N;
  const deliveredHeld = Math.min(delivered.length, heldCount);
  const inProgressHeld = Math.min(inProgress.length, heldCount - deliveredHeld);
  return {
    N,
    heldCount,
    unitPaise: BigInt(args.amountPaise) / BigInt(Math.max(heldCount, 1)),
    deliveredHeld,
    inProgressHeld,
    remaining: remaining.map((o) => ({
      startsAt: o.startsAt,
      movedAt: o.movedAt,
    })),
    neverScheduled: Math.max(
      0,
      heldCount - deliveredHeld - inProgressHeld - remaining.length,
    ),
    unplaced: Math.max(0, heldCount - ordinals.size),
  };
}

/**
 * The sessions a seat was sold, fixed at purchase: its stored count, or for a
 * seat without one what checkout would have sold at `joinedAt` (the plan's
 * sessions less those already begun). It never moves with rows placed later.
 */
function sessionsSoldAt(args: {
  N: number;
  joinedAt: Date;
  occurrences: LedgerOccurrence[];
  sessionsPurchased?: number | null;
}): number {
  if (args.sessionsPurchased) return args.sessionsPurchased;
  // Checkout's count before it stored one: the plan less the sessions begun, a
  // cancelled one counting as begun unless its make-up was ahead.
  const at = args.joinedAt;
  const madeUpAhead = new Set(
    args.occurrences
      .filter((o) => o.startsAt > at && !BEGUN_EXCEPT.has(o.completionStatus))
      .map((o) => o.ordinal),
  );
  const begun = new Set(
    args.occurrences
      .filter(
        (o) =>
          o.startsAt <= at &&
          (!BEGUN_EXCEPT.has(o.completionStatus) ||
            (o.completionStatus === "CANCELLED" &&
              !madeUpAhead.has(o.ordinal))),
      )
      .map((o) => o.ordinal),
  );
  const sold =
    args.occurrences.length === 0 ? 0 : Math.max(0, args.N - begun.size);
  return sold || args.N || 1;
}

/**
 * What a seat released at `releasedAt` is owed for what it was not delivered:
 * its amount less one unit per held session that had ended by then. A session
 * under way at the release, and any the class held afterwards, is not
 * delivered. The unit and the delivered count share one sold-session count.
 */
export function releasedSeatRefundPaise(args: {
  N: number;
  amountPaise: bigint | number;
  joinedAt: Date;
  occurrences: LedgerOccurrence[];
  sessionsPurchased?: number | null;
  releasedAt: Date;
}): { refundPaise: bigint; deliveredHeld: number } {
  const { unitPaise, deliveredHeld } = seatLedgerFrom({
    ...args,
    sessionsPurchased: sessionsSoldAt(args),
    now: args.releasedAt,
  });
  const left = BigInt(args.amountPaise) - unitPaise * BigInt(deliveredHeld);
  return {
    refundPaise: left > BigInt(0) ? left : BigInt(0),
    deliveredHeld,
  };
}

/**
 * What a released seat is still owed in money: its undelivered share less what
 * is already owed or paid for those sessions under their own keys, less the
 * bank's return on them, never below zero or above the payment's balance.
 */
export function releasedSeatOwedPaise(args: {
  undeliveredPaise: number;
  sessionsOwedPaise: number;
  payment: {
    amountPaise: bigint | number;
    refunds: { amountPaise: number; status: string }[];
    disputes: {
      amountPaise: number;
      status: string;
      deductedAmountPaise: number | null;
    }[];
  };
  /** What a lost dispute's bank returned that no other obligation on the payment absorbed. */
  lessReturnedPaise?: number;
  /** Set only when nothing was delivered: what the payment's session marker still owes unsent, so the share is the balance less it. */
  unsentOwedPaise?: number;
}): number {
  const { payment } = args;
  return Math.max(
    0,
    Math.min(
      args.undeliveredPaise -
        args.sessionsOwedPaise -
        (args.lessReturnedPaise ?? 0),
      owedBalancePaise(Number(payment.amountPaise), payment) -
        (args.unsentOwedPaise ?? 0),
    ),
  );
}

/** The key prefix of the refund a completed class owes a seat for sessions it sold but never placed. */
export const CLASS_END_REFUND_KEY_PREFIX = "class-end:";

/**
 * What a class completing short owes this seat for the sessions it was sold but
 * no row ever placed: floor(amount × unplaced / heldCount), in BigInt.
 */
export function classEndRefundPaise(
  ledger: SeatLedger,
  amountPaise: bigint | number,
): bigint {
  if (ledger.unplaced <= 0 || ledger.heldCount <= 0) return BigInt(0);
  return (
    (BigInt(amountPaise) * BigInt(ledger.unplaced)) / BigInt(ledger.heldCount)
  );
}

const LEDGER_OCCURRENCE_SELECT = {
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  movedAt: true,
  hostCancelledAt: true,
  voidedAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
  seatsSettledAt: true,
  createdAt: true,
} as const;

/** A seat's ledger counts confirmed, untombstoned rows only. */
const LEDGER_OCCURRENCE_WHERE = {
  deletedAt: null,
  isTentative: false,
} as const;

/** Reads the seat's sessions and its plan size, on the caller's client. */
export async function seatLedger(
  db: Pick<Tx, "appointment" | "appointmentOccurrence">,
  seat: {
    appointmentId: string;
    createdAt: Date;
    sessionsPurchased?: number | null;
  },
  amountPaise: bigint | number,
  now = new Date(),
): Promise<SeatLedger> {
  // Sequential: the caller's transaction runs one statement at a time.
  const appointment = await db.appointment.findUnique({
    where: { id: seat.appointmentId },
    select: {
      class: { select: { classPlan: { select: { totalSessions: true } } } },
    },
  });
  const occurrences = await db.appointmentOccurrence.findMany({
    where: { appointmentId: seat.appointmentId, ...LEDGER_OCCURRENCE_WHERE },
    select: LEDGER_OCCURRENCE_SELECT,
  });
  return seatLedgerFrom({
    N: appointment?.class?.classPlan?.totalSessions ?? occurrences.length,
    amountPaise,
    joinedAt: seat.createdAt,
    occurrences,
    now,
    sessionsPurchased: seat.sessionsPurchased,
  });
}

/** {@link seatLedger}'s plan size and sessions for many wrappers, in two reads whatever their count. */
export async function seatSessionsByAppointment(
  db: Pick<Tx, "appointment" | "appointmentOccurrence">,
  appointmentIds: readonly string[],
): Promise<Map<string, { N: number; occurrences: LedgerOccurrence[] }>> {
  const ids = [...new Set(appointmentIds)];
  // Sequential: the caller's transaction runs one statement at a time.
  const appointments = await db.appointment.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      class: { select: { classPlan: { select: { totalSessions: true } } } },
    },
  });
  const rows = await db.appointmentOccurrence.findMany({
    where: { appointmentId: { in: ids }, ...LEDGER_OCCURRENCE_WHERE },
    select: { ...LEDGER_OCCURRENCE_SELECT, appointmentId: true, id: true },
  });
  const sessions = new Map<
    string,
    { N: number; occurrences: LedgerOccurrence[] }
  >();
  for (const id of ids) {
    const occurrences = rows.filter((o) => o.appointmentId === id);
    const planSize = appointments.find((a) => a.id === id)?.class?.classPlan
      ?.totalSessions;
    sessions.set(id, { N: planSize ?? occurrences.length, occurrences });
  }
  return sessions;
}

/** #1780 decision 9 — the times a freed ordinal held before a re-plan. */
export type FreedWindow = { ordinal: number; startsAt: Date; endsAt: Date };

/**
 * A replacement row is a host move when the reschedule path wrote it, or when
 * its times differ from the freed row of the same ordinal; identical times
 * are not a move (never inferred from createdAt).
 */
export function isHostMove(
  row: { ordinal: number; startsAt: Date; endsAt: Date },
  moves: { isReschedule: boolean; freedWindows: FreedWindow[] },
): boolean {
  if (moves.isReschedule) return true;
  const prior = moves.freedWindows.find((w) => w.ordinal === row.ordinal);
  return (
    !!prior &&
    (prior.startsAt.getTime() !== row.startsAt.getTime() ||
      prior.endsAt.getTime() !== row.endsAt.getTime())
  );
}

/** #1780 E-1 — the series as a whole: what it delivered, owes and missed. */
export interface SeriesLedger {
  N: number;
  delivered: number;
  remaining: number;
  neverScheduled: number;
  /** Sessions missed, made up or not: host cancellations and voids (#1569). */
  misses: number;
  /** D6 — the misses the host answers for; these alone feed the reliability flag. */
  hostMisses: number;
  /** When each host miss was lost (the cancel or the void), for the rolling window. */
  hostMissAts: Date[];
  /** Total misses at which the exit right opens whatever their spacing. */
  exitThreshold: number;
  /** The learner may leave with every undelivered session refunded (E-5). */
  exitRight: boolean;
}

const DAY_MS = 86_400_000;

/** Host misses that open the exit right when they all fall inside one window. */
export const EXIT_WINDOW_MISSES = 3;
export const EXIT_WINDOW_DAYS = 30;

/** Total misses that open the exit right: max(3, ceil(15 % of N)); integer math, so 100 → 15. */
export const exitThresholdFor = (N: number): number =>
  Math.max(3, Math.ceil((15 * N) / 100));

/** Whether `count` of `times` fall inside one window shorter than `windowMs`. */
function clustered(times: Date[], count: number, windowMs: number): boolean {
  const sorted = times.map((t) => t.getTime()).sort((a, b) => a - b);
  for (let i = count - 1; i < sorted.length; i += 1) {
    if (sorted[i] - sorted[i - count + 1] < windowMs) return true;
  }
  return false;
}

/**
 * The learner's exit right: 3 host misses inside any rolling 30 days, or total
 * misses ≥ max(3, 15 % of N). Any window, not the last 30 days, so it stays for
 * the class unless an ops correction removes a miss; a right already used is final.
 */
export const exitRightFor = (l: {
  hostMissAts: Date[];
  misses: number;
  N: number;
}): boolean =>
  clustered(l.hostMissAts, EXIT_WINDOW_MISSES, EXIT_WINDOW_DAYS * DAY_MS) ||
  l.misses >= exitThresholdFor(l.N);

/** The same rule over host misses alone: what raises the host's reliability flag. */
export const reliabilityThresholdMet = (ledger: SeriesLedger): boolean =>
  exitRightFor({
    hostMissAts: ledger.hostMissAts,
    misses: ledger.hostMisses,
    N: ledger.N,
  });

/** Pure: the series ledger from its sessions. */
export function seriesLedgerFrom(args: {
  N: number;
  occurrences: LedgerOccurrence[];
  now: Date;
}): SeriesLedger {
  const { N, now } = args;
  const delivered = args.occurrences.filter((o) => isDelivered(o, now)).length;
  const remaining = args.occurrences.filter((o) => isLiveAhead(o, now)).length;
  const counted = args.occurrences.filter(isSeriesMiss);
  const misses = counted.length;
  const hostMissAts = counted
    .filter(isHostMiss)
    .flatMap((o) => missedAt(o) ?? []);
  return {
    N,
    delivered,
    remaining,
    neverScheduled: Math.max(0, N - delivered - remaining),
    misses,
    hostMisses: hostMissAts.length,
    hostMissAts,
    exitThreshold: exitThresholdFor(N),
    exitRight: exitRightFor({ hostMissAts, misses, N }),
  };
}

/** The class wrapper's live sessions and its plan size N, on the caller's client. */
async function readSeries(
  db: Pick<Tx, "appointment" | "appointmentOccurrence">,
  appointmentId: string,
) {
  const appointment = await db.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      class: { select: { classPlan: { select: { totalSessions: true } } } },
    },
  });
  const occurrences = await db.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null, isTentative: false },
    select: { ...LEDGER_OCCURRENCE_SELECT, id: true },
  });
  return {
    N: appointment?.class?.classPlan?.totalSessions ?? occurrences.length,
    occurrences,
  };
}

/** Reads the class wrapper's sessions and plan size on the caller's client. */
export async function seriesLedger(
  db: Pick<Tx, "appointment" | "appointmentOccurrence">,
  appointmentId: string,
  now = new Date(),
): Promise<SeriesLedger> {
  return seriesLedgerFrom({ ...(await readSeries(db, appointmentId)), now });
}

/**
 * A miss that just landed on one session: a new one (a host cancel or a void),
 * or, `relabelled`, an existing void newly blamed on the host.
 */
export type LandedMiss = { occurrenceId: string; relabelled?: boolean };

/**
 * The series ledger now, and whether the exit right already stood before
 * `landed`; the miss that first trips it is the one whose bells and emails go
 * out. The class wrapper's row lock serialises concurrent misses (a cancel and
 * an outcome sweep), so the second one reads the first and never trips again.
 */
export async function seriesLedgerAfterMiss(
  db: Pick<Tx, "appointment" | "appointmentOccurrence" | "$executeRaw">,
  appointmentId: string,
  landed: LandedMiss,
  now: Date,
): Promise<{ ledger: SeriesLedger; heldBefore: boolean }> {
  // NO KEY UPDATE: serialises misses, yet stays compatible with the KEY SHARE a history row's FK takes.
  await db.$executeRaw`SELECT 1 FROM "Appointment" WHERE id = ${appointmentId} FOR NO KEY UPDATE`;
  const { N, occurrences } = await readSeries(db, appointmentId);
  const before = occurrences.map((o) => {
    if (o.id !== landed.occurrenceId) return o;
    return landed.relabelled
      ? { ...o, outcome: null }
      : { ...o, hostCancelledAt: null, voidedAt: null };
  });
  return {
    ledger: seriesLedgerFrom({ N, occurrences, now }),
    heldBefore: seriesLedgerFrom({ N, occurrences: before, now }).exitRight,
  };
}

/** The key prefix of the refund a seat a lost payment dispute ended is still owed. */
export const DISPUTE_LOST_KEY_PREFIX = "dispute-lost:";

/** The admin whole-event refund's key prefix; each seat's key is `admin-event-refund:<eventId>:pay:<paymentId>`. */
export const ADMIN_EVENT_REFUND_KEY_PREFIX = "admin-event-refund:";

/** Seat doors whose refund returns sessions of this payment: a leave (the re-time free leave included), the exit right, class-end settlement, a seat a lost payment dispute ended, and the admin whole-event refund, which pays every session not yet delivered. */
const SEAT_REFUND_KEY_PREFIXES = [
  "seat-leave:",
  "seat-exit:",
  CLASS_END_REFUND_KEY_PREFIX,
  DISPUTE_LOST_KEY_PREFIX,
  ADMIN_EVENT_REFUND_KEY_PREFIX,
] as const;

/** Per-payment refund keys end in `:pay:<paymentId>`; an incident key names no payment. */
const PAYMENT_KEYED_PREFIXES = ["occ:", ...SEAT_REFUND_KEY_PREFIXES] as const;

/** Whether a key is one session's own refund (`occ:<occ>:pay:<pay>`), its `:restored:` form included. */
export const isSessionRefundKey = (dedupeKey: string): boolean =>
  dedupeKey.split(":restored:")[0].startsWith("occ:");

/** Whether a key returns this payment's undelivered sessions, by one session or the seat, its `:restored:` form included: never an incident's. */
export function returnsUndeliveredSessionsOf(
  dedupeKey: string,
  paymentId: string,
): boolean {
  const key = dedupeKey.split(":restored:")[0];
  return (
    PAYMENT_KEYED_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
    key.endsWith(`:pay:${paymentId}`)
  );
}

/** Whether a refund on `paymentId` returns sessions of it: the one dedupe-key predicate. */
function returnsSessionsOf(dedupeKey: string | null, paymentId: string) {
  if (!dedupeKey) return false;
  if (dedupeKey.startsWith(INCIDENT_REFUND_KEY_PREFIX)) return true;
  return returnsUndeliveredSessionsOf(dedupeKey, paymentId);
}

/**
 * What each payment already got back for sessions it will not be delivered:
 * per session (`occ:*`, `incident:*`) and per seat (`seat-leave:*`,
 * `seat-exit:*`, `class-end:*`, `dispute-lost:*`, `admin-event-refund:*`),
 * under those keys or recorded on a hand refund as settling or paying them
 * ({@link refundPaidForPaise}), in one read whatever the count.
 */
async function occurrenceRefundsByPayment(
  db: Pick<Tx, "refund">,
  paymentIds: readonly string[],
): Promise<Map<string, number>> {
  const totals = new Map(paymentIds.map((id) => [id, 0]));
  if (totals.size === 0) return totals;
  const rows = await db.refund.findMany({
    where: {
      paymentId: { in: [...totals.keys()] },
      status: { in: ["SUCCEEDED", "PENDING"] },
    },
    select: {
      paymentId: true,
      dedupeKey: true,
      amountPaise: true,
      metadata: true,
    },
  });
  for (const r of rows) {
    const paid = refundPaidForPaise(r, r.paymentId, (key) =>
      returnsSessionsOf(key, r.paymentId),
    );
    totals.set(r.paymentId, (totals.get(r.paymentId) ?? 0) + paid);
  }
  return totals;
}

/** {@link occurrenceRefundsByPayment} for one payment. */
export async function occurrenceRefundsPaise(
  db: Pick<Tx, "refund">,
  paymentId: string,
): Promise<number> {
  return (
    (await occurrenceRefundsByPayment(db, [paymentId])).get(paymentId) ?? 0
  );
}

/** A refund of the payment that moved or is moving money, as the session sums read it. */
export type SessionRefund = {
  dedupeKey: string | null;
  amountPaise: number | bigint;
  metadata: unknown;
};

/** The payment's owed marker. */
export type OwedMarker = {
  refundOwedKey: string | null;
  refundOwedPaise: number | bigint | null;
};

/**
 * What one payment already owes or got back for its own undelivered sessions,
 * from its succeeded and pending refunds and its marker: refunds under those
 * keys, the part of a hand refund recorded as settling such a marker or paying
 * a top-up held for such a key, and the marker itself while no refund under its
 * key is sent. An incident's refund is a separate obligation. Pure.
 */
export function sessionsOwedPaiseFrom(
  paymentId: string,
  refunds: readonly SessionRefund[],
  marker: OwedMarker | null,
): number {
  const paise = refunds.reduce(
    (sum, r) =>
      sum +
      refundPaidForPaise(r, paymentId, (key) =>
        returnsUndeliveredSessionsOf(key, paymentId),
      ),
    0,
  );
  return paise + unsentSessionsOwedPaiseFrom(paymentId, refunds, marker);
}

/**
 * The part of one live refund that paid the obligations `matches` names: its
 * whole amount when its own key matches, or for a hand refund what its record
 * says it settled under a matching key plus the top-ups it paid whose door key
 * matches, never more than the refund. The one attribution every reader of
 * session money uses, so none matches a refund's outer key alone. Pure.
 */
export function refundPaidForPaise(
  refund: SessionRefund,
  paymentId: string,
  matches: (key: string) => boolean,
): number {
  if (refund.dedupeKey && matches(refund.dedupeKey)) {
    return Number(refund.amountPaise);
  }
  const hand = handRefundPaidSchema.safeParse(refund.metadata);
  if (!hand.success) return 0;
  const { settledOwed, paysTopUps = [] } = hand.data;
  const settled =
    settledOwed && matches(settledOwed.key) ? settledOwed.settledPaise : 0;
  const toppedUp = paysTopUps
    .filter((t) => {
      const doorKey = topUpDoorKey(t.ref, paymentId);
      return doorKey !== null && matches(doorKey);
    })
    .reduce((sum, t) => sum + t.paise, 0);
  return Math.min(Number(refund.amountPaise), settled + toppedUp);
}

/** The payment's owed marker under one of its own session or seat keys while no refund under that key is sent. Pure. */
export function unsentSessionsOwedPaiseFrom(
  paymentId: string,
  sent: readonly { dedupeKey: string | null }[],
  marker: OwedMarker | null,
): number {
  const owedKey = marker?.refundOwedKey;
  const owedPaise = marker?.refundOwedPaise ?? null;
  return owedKey &&
    returnsUndeliveredSessionsOf(owedKey, paymentId) &&
    owedPaise !== null &&
    !sent.some((r) => r.dedupeKey === owedKey)
    ? Number(owedPaise)
    : 0;
}

/** The session an incident's refund key names (`incident:<incident>:<occurrence>:<user>`, its `:restored:` form included), or null. */
function incidentSessionOf(
  dedupeKey: string | null | undefined,
): string | null {
  if (!dedupeKey) return null;
  const key = dedupeKey.split(":restored:")[0];
  if (!key.startsWith(INCIDENT_REFUND_KEY_PREFIX)) return null;
  const parts = key.slice(INCIDENT_REFUND_KEY_PREFIX.length).split(":");
  return parts.length === 3 ? parts[1] : null;
}

/**
 * What a platform incident already returned, or owes unsent under the
 * payment's marker, for sessions a release at `releasedAt` counts as
 * undelivered: sessions the seat held and had not been delivered by then,
 * matched by the session each incident key names, on the refund or recorded on
 * a hand refund as settled ({@link refundPaidForPaise}). An incident's refund for a
 * session outside that set is a separate obligation and counts for nothing
 * here. Pure.
 */
export function incidentReturnsUndeliveredPaise(args: {
  paymentId: string;
  refunds: readonly SessionRefund[];
  marker: OwedMarker | null;
  occurrences: readonly LedgerOccurrence[];
  joinedAt: Date;
  releasedAt: Date;
}): { paise: number; unsentMarkerPaise: number } {
  const undelivered = new Set(
    args.occurrences
      .filter(
        (o) => o.startsAt > args.joinedAt && !isDelivered(o, args.releasedAt),
      )
      .flatMap((o) => (o.id ? [o.id] : [])),
  );
  const ofUndelivered = (key: string | null | undefined) => {
    const session = incidentSessionOf(key);
    return session !== null && undelivered.has(session);
  };
  const sent = args.refunds.reduce(
    (sum, r) => sum + refundPaidForPaise(r, args.paymentId, ofUndelivered),
    0,
  );
  const owedKey = args.marker?.refundOwedKey;
  const owedPaise = args.marker?.refundOwedPaise ?? null;
  const unsentMarkerPaise =
    owedKey &&
    owedPaise !== null &&
    ofUndelivered(owedKey) &&
    !args.refunds.some((r) => r.dedupeKey === owedKey)
      ? Number(owedPaise)
      : 0;
  return { paise: sent + unsentMarkerPaise, unsentMarkerPaise };
}
