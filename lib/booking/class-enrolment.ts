/**
 * When a learner may join a class batch, which sessions a seat is sold and
 * what it costs; pure, so the quote, the checkout guard, the batch cards and
 * the invoice line agree.
 */

import type {
  OccurrenceCompletionStatus,
  OccurrenceOutcome,
} from "@prisma/client";

import { NEGATIVE_MONEY_OUTCOMES } from "./misses";

export interface EnrolmentSession {
  ordinal?: number | null;
  startsAt: Date | string;
  completionStatus: OccurrenceCompletionStatus | string;
  deletedAt?: Date | string | null;
  /** With `voidedAt`, what makes a cancelled or voided row a miss owed a make-up or a refund. */
  hostCancelledAt: Date | string | null;
  voidedAt: Date | string | null;
  /** Stamped once a miss was made up or its seats were refunded. */
  seatsSettledAt: Date | string | null;
  /** A negative void is owed only from its verdict's confirmation. */
  outcome: OccurrenceOutcome | string | null;
  outcomeConfirmedAt: Date | string | null;
}

export interface EnrolmentQuote {
  N: number;
  /** The sessions a seat bought now pays for: {@link classSessionsSold}. */
  remaining: number;
  /** Their session numbers, the list the seat stores. */
  soldOrdinals: number[];
  /** The next session to run, counting the sessions that ran; a settled miss counts toward none. */
  nextOrdinal: number;
  /** The last ordinal a learner may still join before, after clamping. */
  cutoff: number;
  /** The pre-tax base in paise; the full price for an on-time join. */
  basePaise: number;
  isLateJoin: boolean;
}

export type OpenClassEnrolment = { state: "open" } & EnrolmentQuote;

export type ClassEnrolment =
  | { state: "unscheduled"; N: number }
  | OpenClassEnrolment
  | ({ state: "closed" } & EnrolmentQuote);

const MISSED_STATUSES = new Set<string>(["CANCELLED", "VOIDED"]);
const NEGATIVE_OUTCOMES = new Set<string>(NEGATIVE_MONEY_OUTCOMES);

const ms = (d: Date | string | null | undefined): number | null =>
  d ? new Date(d).getTime() : null;

const sessionKey = (s: EnrolmentSession) =>
  s.ordinal ?? new Date(s.startsAt).getTime();

/** A row that will run its session: not cancelled or voided. */
const runs = (s: EnrolmentSession) => !MISSED_STATUSES.has(s.completionStatus);

/** A host-cancelled or voided row: a miss, made up, refunded or still owed. */
const isMissRow = (s: EnrolmentSession) =>
  (s.completionStatus === "CANCELLED" && !!s.hostCancelledAt) ||
  (s.completionStatus === "VOIDED" && !!s.voidedAt);

/** When a miss became owed (`makeUpWindowStart`'s rule): its cancel, or its void, a negative one once confirmed. */
const owedSince = (s: EnrolmentSession): number | null =>
  s.completionStatus === "CANCELLED"
    ? ms(s.hostCancelledAt)
    : NEGATIVE_OUTCOMES.has(s.outcome ?? "")
      ? ms(s.outcomeConfirmedAt)
      : ms(s.voidedAt);

/** A miss still owed its make-up or its refund; a void awaiting its verdict is not yet owed. */
const owedMiss = (s: EnrolmentSession) =>
  isMissRow(s) && !s.seatsSettledAt && owedSince(s) !== null;

/**
 * What a seat bought at `now` is sold, one row per session number: every
 * number not begun whose row will run (a make-up included), and every miss
 * still owed its make-up whenever its original time was. A session held
 * before `now`, or a miss already settled, is not sold. `started` counts the
 * numbers gone for a new seat, `ran` those a row ran, and `placed` those a
 * row runs or answers for.
 */
export function classSessionsSold<T extends EnrolmentSession>(
  sessions: readonly T[],
  now: Date,
): { sold: T[]; started: number; ran: number; placed: number } {
  const at = now.getTime();
  const live = sessions.filter((s) => !s.deletedAt);
  const isPast = (s: EnrolmentSession) => new Date(s.startsAt).getTime() <= at;
  const ranOrRuns = (s: EnrolmentSession) =>
    runs(s) && s.completionStatus !== "RESCHEDULED";
  // A miss no longer owed is gone for a new seat unless its make-up is ahead.
  const madeUpAhead = new Set(
    live.filter((s) => !isPast(s) && ranOrRuns(s)).map(sessionKey),
  );
  const started = new Set(
    live
      .filter(
        (s) =>
          isPast(s) &&
          (runs(s)
            ? ranOrRuns(s)
            : !owedMiss(s) && !madeUpAhead.has(sessionKey(s))),
      )
      .map(sessionKey),
  );
  const ran = new Set(
    live.filter((s) => isPast(s) && ranOrRuns(s)).map(sessionKey),
  );
  const placed = new Set(
    live.filter((s) => runs(s) || isMissRow(s)).map(sessionKey),
  );
  // Per number: a live row over a released one over an owed miss.
  const rank = (s: EnrolmentSession) =>
    !runs(s) ? 0 : s.completionStatus === "RESCHEDULED" ? 1 : 2;
  const byKey = new Map<number, T>();
  for (const s of live) {
    const key = sessionKey(s);
    if (started.has(key) || (!runs(s) && !owedMiss(s))) continue;
    const kept = byKey.get(key);
    if (!kept || rank(s) > rank(kept)) byKey.set(key, s);
  }
  return {
    sold: [...byKey.entries()].sort(([a], [b]) => a - b).map(([, s]) => s),
    started: started.size,
    ran: ran.size,
    placed: placed.size,
  };
}

/** The batch's enrolment state and price at `now`. */
export function classEnrolmentFrom(args: {
  pricePaise: number | bigint;
  N: number;
  lateJoinUntilSession: number | null | undefined;
  sessions: readonly EnrolmentSession[];
  now: Date;
}): ClassEnrolment {
  const live = args.sessions.filter((s) => !s.deletedAt);
  const N = args.N > 0 ? args.N : live.length;
  if (live.length === 0 || N === 0) return { state: "unscheduled", N };
  const { sold, started, ran, placed } = classSessionsSold(live, args.now);
  // A session number no row ever placed is not sold, so the batch is not on sale.
  if (placed < N) return { state: "unscheduled", N };
  const remaining = Math.max(0, Math.min(sold.length, N - started));
  const soldOrdinals = sold
    .slice(sold.length - remaining)
    .flatMap((s) => (s.ordinal ? [s.ordinal] : []));
  const nextOrdinal = ran + 1;
  const cutoff = Math.min(Math.max(args.lateJoinUntilSession ?? 1, 1), N);
  const isLateJoin = remaining < N;
  const basePaise = isLateJoin
    ? Number((BigInt(args.pricePaise) * BigInt(remaining)) / BigInt(N))
    : Number(args.pricePaise);
  // A batch whose every session left is a miss awaiting its make-up runs nothing it can sell.
  const runsAhead = sold.some(runs);
  return {
    state:
      remaining > 0 && runsAhead && nextOrdinal <= cutoff ? "open" : "closed",
    N,
    remaining,
    soldOrdinals,
    nextOrdinal,
    cutoff,
    basePaise,
    isLateJoin,
  };
}

/** The first session start at which enrolment no longer reads open, or null when it never closes on these sessions. */
export function classEnrolmentClosesAt(
  args: Omit<Parameters<typeof classEnrolmentFrom>[0], "now">,
): Date | null {
  const starts = args.sessions
    .filter((s) => !s.deletedAt)
    .map((s) => new Date(s.startsAt))
    .sort((a, b) => a.getTime() - b.getTime());
  return (
    starts.find(
      (at) => classEnrolmentFrom({ ...args, now: at }).state !== "open",
    ) ?? null
  );
}

/** Checkout's refusal when a session started between the quote and the order. */
export const CLASS_SESSION_STARTED_MESSAGE =
  "A session of this batch started while you were checking out, so its price has changed. Please review the new price and try again. You have not been charged.";

/** Checkout's refusal when a missed session was settled between the quote and the order. */
export const CLASS_QUOTE_SESSIONS_CHANGED_MESSAGE =
  "The sessions in your quote changed while you were checking out, so its price has changed. Please review the new price and try again. You have not been charged.";

/** Checkout's refusal when the sessions on sale are not the ones the buyer's page showed. */
export const CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE =
  "The sessions on offer for this batch changed while you were checking out. Please check the sessions and the price, then confirm again. You have not been charged.";

/** The distinct session numbers a list names, ascending. */
export function sessionNumberSet(numbers: readonly number[]): number[] {
  return [...new Set(numbers)].sort((a, b) => a - b);
}

/** Whether two lists name the same session numbers, in any order; a missing list names none. */
export function sameSessionNumbers(
  a: readonly number[] | undefined,
  b: readonly number[],
): boolean {
  if (!a) return false;
  const [mine, theirs] = [sessionNumberSet(a), sessionNumberSet(b)];
  return mine.length === theirs.length && mine.every((n, i) => n === theirs[i]);
}

/** Why the sessions sold moved since the quote, by the latest change: a session starting, or a miss settling. */
export function classPriceChangedMessage(
  sessions: readonly { startsAt: Date; seatsSettledAt: Date | null }[],
  now: Date,
): string {
  const latest = (times: number[]) => Math.max(0, ...times);
  const started = latest(
    sessions
      .map((s) => s.startsAt.getTime())
      .filter((at) => at <= now.getTime()),
  );
  const settled = latest(
    sessions.flatMap((s) =>
      s.seatsSettledAt ? [s.seatsSettledAt.getTime()] : [],
    ),
  );
  return settled > started
    ? CLASS_QUOTE_SESSIONS_CHANGED_MESSAGE
    : CLASS_SESSION_STARTED_MESSAGE;
}

/**
 * The sessions a seat was sold, for the checkout row and the invoice line:
 * "Sessions 2–8 of 8" for a run, "Sessions 2, 4 and 6–8 of 8" for any other set.
 */
export function sessionsBoughtLabel(
  ordinals: readonly number[],
  N: number,
): string {
  const numbers = sessionNumberSet(ordinals);
  if (numbers.length === 0) return `${N} sessions`;
  const runs: number[][] = [];
  for (const n of numbers) {
    const run = runs.at(-1);
    if (run?.at(-1) === n - 1) run.push(n);
    else runs.push([n]);
  }
  // Two in a row read as two numbers inside a longer list: "3, 4 and 6–8".
  const parts = runs.flatMap((run) =>
    run.length > 2 || (run.length === 2 && runs.length === 1)
      ? [`${run[0]}–${run.at(-1)}`]
      : run.map(String),
  );
  const last = parts.pop();
  const list = parts.length > 0 ? `${parts.join(", ")} and ${last}` : last;
  return `${numbers.length === 1 ? "Session" : "Sessions"} ${list} of ${N}`;
}
