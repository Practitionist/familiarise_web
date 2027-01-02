/**
 * #1780 — the class-series ledger: what one seat bought, what it has been
 * delivered, and what a session of it is worth. One helper, so the seat-leave
 * quote, the series cancel, the make-up sweep and the skip route can never
 * disagree about a unit.
 *
 * Definitions (decision 10):
 *   - N is the class as sold (`soldClassSize`); the plan's total while no live
 *     seat bought it.
 *   - A seat "holds" a session that starts after the seat was created, so a
 *     mid-series joiner never pays for, or is refunded for, sessions before it.
 *   - heldCount = the seat's stored sessionsPurchased (#1819); on a legacy
 *     seat, the held sessions delivered or still live, by distinct ordinal,
 *     capped at N, with zero falling back to N.
 *   - unit = floor(seat amount / heldCount), in BigInt. Each session number is
 *     worth one unit and the highest one also the rounding remainder
 *     (`sessionPrices`), so the numbers add up to exactly the seat amount.
 *   - delivered = endsAt ≤ now and not CANCELLED/RESCHEDULED/VOIDED; in progress =
 *     a live SCHEDULED row with startsAt ≤ now < endsAt; remaining = live
 *     SCHEDULED rows starting after now; neverScheduled is the rest.
 *   - An in-progress session counts as delivered when the attendee leaves
 *     (they chose to go after it started) and as refundable when the host
 *     cancels the series (the host's act, not the buyer's).
 */

import { refundPricePaise } from "@/lib/payments/billing/member-paid-record";
import type {
  OccurrenceCompletionStatus,
  OccurrenceOutcome,
  Prisma,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { owedBalancePaise } from "@/lib/payments/refundable-balance";
import {
  handRefundPaidSchema,
  topUpDoorKey,
} from "@/lib/payments/operations/top-up-record";
import { BookingRuleError } from "./booking-rule-error";
import { soldClassSize, soldSeatsRead } from "./class-sold";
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

/** The session as a release that waits for its verdict counts it: ended and not yet judged, so its price stays with the class until the void is confirmed. */
export const leftToVerdict = (o: LedgerOccurrence): LedgerOccurrence =>
  isUnconfirmedVoid(o)
    ? { ...o, completionStatus: "UNVERIFIED", voidedAt: null, outcome: null }
    : o;

/** D6 — a miss the host answers for: every host cancel, and CUT_SHORT/HOST_ABSENT voids. */
const isHostMiss = (o: LedgerOccurrence) =>
  !!o.hostCancelledAt ||
  (!!o.voidedAt && !!o.outcome && HOST_ATTRIBUTED_OUTCOMES.includes(o.outcome));

/**
 * What each session number a seat was sold is worth: the floor of its price
 * over the numbers, and the whole rounding remainder on the highest one, so
 * they add up to exactly the price. Sessions run in number order, so the
 * remainder stays with what is not delivered yet until the last one is.
 */
export function sessionPrices(
  amountPaise: bigint | number,
  sold: readonly number[],
): ReadonlyMap<number, number> {
  const numbers = [...new Set(sold)].sort((a, b) => a - b);
  const count = BigInt(Math.max(numbers.length, 1));
  const unit = Number(BigInt(amountPaise) / count);
  const remainder = Number(BigInt(amountPaise) % count);
  return new Map(
    numbers.map((n, i) => [
      n,
      i === numbers.length - 1 ? unit + remainder : unit,
    ]),
  );
}

export interface SeatLedger {
  N: number;
  heldCount: number;
  /** One session's price, the last one's remainder left out: a label's figure; money reads `prices`. */
  unitPaise: bigint;
  /** What each held session number is worth ({@link sessionPrices}). */
  prices: ReadonlyMap<number, number>;
  /** What the sessions not delivered yet are worth, one under way included. */
  undeliveredPaise: number;
  /** What the `neverScheduled` sessions are worth. */
  neverScheduledPaise: number;
  /** What the `unplaced` sessions are worth. */
  unplacedPaise: number;
  deliveredHeld: number;
  /** Held sessions under way right now: delivered for a leave, refundable for a host cancel. */
  inProgressHeld: number;
  /** Live sessions the seat holds that have not started, earliest first. */
  remaining: {
    ordinal: number;
    startsAt: Date;
    movedAt: Date | null;
    /** It is the make-up of a session a platform problem voided. */
    replacesOutage: boolean;
  }[];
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

/**
 * {@link isDelivered}'s twin for a cancel's sweep: the sessions its refund counts as delivered that no verdict has
 * judged yet. They are not cancelled, so attendance, an incident and the earnings holds still reach them.
 */
export const deliveredUnjudgedWhere = (now: Date) =>
  ({
    completionStatus: "SCHEDULED",
    isTentative: false,
    endsAt: { lte: now },
  }) satisfies Prisma.AppointmentOccurrenceWhereInput;

/** The rows of every session number `sold` that was delivered by `at`, its misses included. */
export function deliveredOccurrenceIds(
  occurrences: readonly LedgerOccurrence[],
  sold: readonly number[],
  at: Date,
): string[] {
  const delivered = new Set(
    occurrences.filter((o) => isDelivered(o, at)).map((o) => o.ordinal),
  );
  return occurrences.flatMap((o) =>
    o.id && sold.includes(o.ordinal) && delivered.has(o.ordinal) ? [o.id] : [],
  );
}

const isLiveAhead = (o: LedgerOccurrence, now: Date) =>
  o.completionStatus === "SCHEDULED" && o.startsAt > now;

const isInProgress = (o: LedgerOccurrence, now: Date) =>
  o.completionStatus === "SCHEDULED" && o.startsAt <= now && o.endsAt > now;

/** A class seat with no stored list of the sessions it was sold: its money is left to a person. */
export const SEAT_SESSIONS_UNKNOWN_MESSAGE =
  "We can't work out this seat's refund automatically. Our team has been told and will sort it out.";

/** The refusal for a paid class seat with no stored list, naming the seat so the door that answers can tell a person. */
export class SeatSessionsUnknownError extends BookingRuleError {
  constructor(readonly seatId: string | null) {
    super("SEAT_SESSIONS_UNKNOWN", SEAT_SESSIONS_UNKNOWN_MESSAGE);
  }
}

/** The class session numbers a seat was sold, or a typed refusal when it stores none. */
export function storedSessionsSold(seat: {
  id?: string;
  sessionsSold?: readonly number[] | null;
}): readonly number[] {
  const list = seat.sessionsSold ?? [];
  if (list.length === 0) throw new SeatSessionsUnknownError(seat.id ?? null);
  return list;
}

/** The session numbers of a seat that stores none: those it holds, numbered on up to its count. */
function numbersHeld(
  ordinals: ReadonlySet<number>,
  heldCount: number,
): number[] {
  const numbers = [...ordinals].sort((a, b) => a - b).slice(0, heldCount);
  while (numbers.length < heldCount) numbers.push((numbers.at(-1) ?? 0) + 1);
  return numbers;
}

/**
 * The ledger for one seat, from its sessions. Pure. A class seat holds the
 * sessions its stored list names; a seat with no list (a webinar's one session,
 * or the back-office display of a class seat stored before the list) holds
 * every session that starts after it joined.
 */
export function seatLedgerFrom(args: {
  N: number;
  amountPaise: bigint | number;
  joinedAt: Date;
  occurrences: LedgerOccurrence[];
  now: Date;
  /** The class session numbers the seat was sold. */
  sessionsSold?: readonly number[] | null;
  /** The count stored with them; the unit's divisor on a seat with no list. */
  sessionsPurchased?: number | null;
}): SeatLedger {
  const { N, joinedAt, now } = args;
  const sold = args.sessionsSold?.length ? new Set(args.sessionsSold) : null;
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
  const outageOrdinals = new Set(
    held
      .filter((o) => !!o.voidedAt && o.outcome === "PLATFORM_OUTAGE")
      .map((o) => o.ordinal),
  );
  const heldCount =
    sold?.size || args.sessionsPurchased || Math.min(N, ordinals.size) || N;
  const deliveredHeld = Math.min(delivered.length, heldCount);
  const inProgressHeld = Math.min(inProgress.length, heldCount - deliveredHeld);
  const prices = sessionPrices(
    args.amountPaise,
    sold ? [...sold] : numbersHeld(ordinals, heldCount),
  );
  const amountPaise = Number(args.amountPaise);
  /** What the held numbers these rows do not carry are worth. */
  const worthWithout = (rows: readonly { ordinal: number }[]) =>
    [...new Set(rows.map((o) => o.ordinal))].reduce(
      (left, ordinal) => left - (prices.get(ordinal) ?? 0),
      amountPaise,
    );
  return {
    N,
    heldCount,
    unitPaise: BigInt(args.amountPaise) / BigInt(Math.max(heldCount, 1)),
    prices,
    undeliveredPaise: worthWithout(delivered),
    neverScheduledPaise: worthWithout([
      ...delivered,
      ...inProgress,
      ...remaining,
    ]),
    unplacedPaise: worthWithout([
      ...delivered,
      ...inProgress,
      ...remaining,
      ...missed,
    ]),
    deliveredHeld,
    inProgressHeld,
    remaining: remaining.map((o) => ({
      ordinal: o.ordinal,
      startsAt: o.startsAt,
      movedAt: o.movedAt,
      replacesOutage: outageOrdinals.has(o.ordinal),
    })),
    neverScheduled: Math.max(
      0,
      heldCount - deliveredHeld - inProgressHeld - remaining.length,
    ),
    unplaced: Math.max(0, heldCount - ordinals.size),
  };
}

/**
 * What a seat released at `releasedAt` is owed for what it was not delivered:
 * its amount less the price of each held session that had ended by then. A
 * session under way at the release, and any the class held afterwards, is not
 * delivered.
 */
export function releasedSeatRefundPaise(args: {
  N: number;
  /** A class seat is sized only from its stored list. */
  isClass: boolean;
  amountPaise: bigint | number;
  joinedAt: Date;
  occurrences: LedgerOccurrence[];
  /** The seat's id, which a refusal names. */
  id?: string;
  sessionsSold?: readonly number[] | null;
  releasedAt: Date;
}): { refundPaise: number; deliveredHeld: number } {
  const { undeliveredPaise, deliveredHeld } = seatLedgerFrom({
    ...args,
    sessionsSold: args.isClass ? storedSessionsSold(args) : null,
    now: args.releasedAt,
  });
  return { refundPaise: undeliveredPaise, deliveredHeld };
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
    sessionsSold: readonly number[];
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
    // A class seat is read only from the sessions it stores.
    sessionsSold: appointment?.class ? storedSessionsSold(seat) : null,
  });
}

/** {@link seatLedger}'s plan size and sessions for many wrappers, in two reads whatever their count. */
export async function seatSessionsByAppointment(
  db: Pick<Tx, "appointment" | "appointmentOccurrence">,
  appointmentIds: readonly string[],
): Promise<
  Map<string, { N: number; isClass: boolean; occurrences: LedgerOccurrence[] }>
> {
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
    { N: number; isClass: boolean; occurrences: LedgerOccurrence[] }
  >();
  for (const id of ids) {
    const occurrences = rows.filter((o) => o.appointmentId === id);
    const cls = appointments.find((a) => a.id === id)?.class;
    sessions.set(id, {
      N: cls?.classPlan?.totalSessions ?? occurrences.length,
      isClass: !!cls,
      occurrences,
    });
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

/** The class wrapper's live sessions and its size N, on the caller's client. */
async function readSeries(
  db: Pick<Tx, "appointment" | "appointmentOccurrence">,
  appointmentId: string,
) {
  const appointment = await db.appointment.findUnique({
    relationLoadStrategy: "join",
    where: { id: appointmentId },
    select: {
      class: { select: { classPlan: { select: { totalSessions: true } } } },
      participants: soldSeatsRead(),
    },
  });
  const occurrences = await db.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null, isTentative: false },
    select: { ...LEDGER_OCCURRENCE_SELECT, id: true },
  });
  return {
    N: soldClassSize(
      appointment?.participants ?? [],
      appointment?.class?.classPlan?.totalSessions ?? occurrences.length,
    ),
    occurrences,
  };
}

/** Reads the class wrapper's sessions and size on the caller's client. */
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

/** A released seat's share an operator refunded from the row that left it to a person; each key is `seat-share:<row event id>:pay:<paymentId>`. */
export const SEAT_SHARE_REFUND_KEY_PREFIX = "seat-share:";

/** Seat doors whose refund returns sessions of this payment: a leave (the re-time free leave included), the exit right, class-end settlement, a seat a lost payment dispute ended, the admin whole-event refund, which pays every session not yet delivered, and a released seat's share refunded from its row. */
const SEAT_REFUND_KEY_PREFIXES = [
  "seat-leave:",
  "seat-exit:",
  CLASS_END_REFUND_KEY_PREFIX,
  DISPUTE_LOST_KEY_PREFIX,
  ADMIN_EVENT_REFUND_KEY_PREFIX,
  SEAT_SHARE_REFUND_KEY_PREFIX,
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
 * says it settled under a matching key, the top-ups it paid whose door key
 * matches and its part of a matching session, never more than the refund. The
 * one attribution every reader of session money uses, so none matches a
 * refund's outer key alone. Pure.
 */
export function refundPaidForPaise(
  refund: SessionRefund,
  paymentId: string,
  matches: (key: string) => boolean,
): number {
  if (refund.dedupeKey && matches(refund.dedupeKey)) {
    return refundPricePaise(refund);
  }
  const hand = handRefundPaidSchema.safeParse(refund.metadata);
  if (!hand.success) return 0;
  const { settledOwed, paysTopUps = [], paysSession } = hand.data;
  const settled =
    settledOwed && matches(settledOwed.key) ? settledOwed.settledPaise : 0;
  const toppedUp = paysTopUps
    .filter((t) => {
      const doorKey = topUpDoorKey(t.ref, paymentId);
      return doorKey !== null && matches(doorKey);
    })
    .reduce((sum, t) => sum + t.paise, 0);
  const part = paysSession && matches(paysSession.key) ? paysSession.paise : 0;
  return Math.min(refundPricePaise(refund), settled + toppedUp + part);
}

/** {@link refundPaidForPaise} less a hand refund's part of a session, which leaves the rest of that session owed. Pure. */
export function refundSettlesPaise(
  refund: SessionRefund,
  paymentId: string,
  matches: (key: string) => boolean,
): number {
  const hand = handRefundPaidSchema.safeParse(refund.metadata);
  const { paysSession } = hand.success ? hand.data : {};
  const part = paysSession && matches(paysSession.key) ? paysSession.paise : 0;
  return refundPaidForPaise(refund, paymentId, matches) - part;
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
export function incidentSessionOf(
  dedupeKey: string | null | undefined,
): string | null {
  if (!dedupeKey) return null;
  const key = dedupeKey.split(":restored:")[0];
  if (!key.startsWith(INCIDENT_REFUND_KEY_PREFIX)) return null;
  const parts = key.slice(INCIDENT_REFUND_KEY_PREFIX.length).split(":");
  return parts.length === 3 ? parts[1] : null;
}

/** One session's own refund key, `occ:<occurrence>:pay:<payment>`, its `:restored:` form stripped. */
const SESSION_REFUND_KEY = /^occ:([^:]+):pay:([^:]+)$/;

/** The occurrence one session's own refund key names, with the payment it is on; null for any other key. */
export function ownSessionOf(
  key: string,
): { occurrenceId: string; paymentId: string } | null {
  const own = SESSION_REFUND_KEY.exec(key.split(":restored:")[0]);
  return own ? { occurrenceId: own[1], paymentId: own[2] } : null;
}

/**
 * What the seat got back, or is owed unsent, for single sessions beyond what a
 * release at `releasedAt` prices those same sessions at, so it is never taken
 * off the others: all of it for a session held by then, and the part above its
 * notice price for one in `sessionPrices`. A session the release pays in full
 * is absent from that map and its refund nets as it always did. Pure.
 */
export function sessionReturnsBeyondSharePaise(args: {
  paymentId: string;
  refunds: readonly SessionRefund[];
  marker: OwedMarker | null;
  occurrences: readonly LedgerOccurrence[];
  /** Each sold number's price; a refund above it, or a second one for the session, nets off the others. */
  prices: ReadonlyMap<number, number>;
  releasedAt: Date;
  /** The release counts a session under way as delivered, as a learner's own leave does. */
  forfeitsInProgress: boolean;
  /** Session number to its price at this release, for sessions the release pays less than their price. */
  sessionPrices?: ReadonlyMap<number, number>;
}): number {
  const { paymentId, occurrences, releasedAt } = args;
  const ordinalOf = new Map(occurrences.map((o) => [o.id, o.ordinal]));
  const delivered = new Set(
    occurrences
      .filter(
        (o) =>
          isDelivered(o, releasedAt) ||
          (args.forfeitsInProgress && isInProgress(o, releasedAt)),
      )
      .map((o) => o.ordinal),
  );
  return [...args.prices].reduce((beyond, [ordinal, fullPaise]) => {
    const price = delivered.has(ordinal) ? 0 : args.sessionPrices?.get(ordinal);
    if (price === undefined) return beyond;
    const ofSession = (key: string) => {
      const own = ownSessionOf(key);
      return (
        own?.paymentId === paymentId &&
        ordinalOf.get(own.occurrenceId) === ordinal
      );
    };
    const sent = args.refunds.reduce(
      (sum, r) => sum + refundPaidForPaise(r, paymentId, ofSession),
      0,
    );
    const owedKey = args.marker?.refundOwedKey;
    const unsent =
      owedKey && ofSession(owedKey)
        ? unsentSessionsOwedPaiseFrom(paymentId, args.refunds, args.marker)
        : 0;
    return beyond + Math.max(0, Math.min(sent + unsent, fullPaise) - price);
  }, 0);
}

/**
 * What a platform incident already returned, or owes unsent under the
 * payment's marker, for sessions a release at `releasedAt` counts as
 * undelivered: sessions the seat held (a class seat's stored list, any other
 * seat's sessions after it joined) and had not been delivered by then,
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
  sessionsSold: readonly number[] | null;
  releasedAt: Date;
}): { paise: number; unsentMarkerPaise: number } {
  const held = (o: LedgerOccurrence) =>
    args.sessionsSold
      ? args.sessionsSold.includes(o.ordinal)
      : o.startsAt > args.joinedAt;
  const undelivered = new Set(
    args.occurrences
      .filter((o) => held(o) && !isDelivered(o, args.releasedAt))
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
