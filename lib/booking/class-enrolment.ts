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
  /** When the row was written; absent, it is taken to exist at any instant asked about. */
  createdAt?: Date | string;
}

export interface EnrolmentQuote {
  N: number;
  /** The sessions a seat bought now pays for: {@link classSessionsSold}. */
  remaining: number;
  /** The ordinal of the next session to start. */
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

/** A miss still owed its make-up or its refund. */
const owedMiss = (s: EnrolmentSession) => isMissRow(s) && !s.seatsSettledAt;

/**
 * A row as it stood at `at`, or null when it was written later: a miss not yet
 * owed then is the session it was (still to run, or held), and a settlement
 * stamped later is not yet made.
 */
function rowAt(s: EnrolmentSession, at: number): EnrolmentSession | null {
  if (s.deletedAt || (ms(s.createdAt) ?? at) > at) return null;
  if (!isMissRow(s)) return s;
  const since = owedSince(s);
  if (since === null || since > at) {
    const held = new Date(s.startsAt).getTime() <= at;
    return {
      ...s,
      completionStatus: held ? "COMPLETED" : "SCHEDULED",
      hostCancelledAt: null,
      voidedAt: null,
      seatsSettledAt: null,
    };
  }
  return (ms(s.seatsSettledAt) ?? at) > at ? { ...s, seatsSettledAt: null } : s;
}

/**
 * What a seat bought at `now` is sold, one row per session number: every
 * number not begun whose row will run (a make-up included), and every miss
 * still owed its make-up whenever its original time was. A session held
 * before `now`, or a miss already settled, is not sold. `placed` counts the
 * numbers a row runs or answers for.
 */
export function classSessionsSold<T extends EnrolmentSession>(
  sessions: readonly T[],
  now: Date,
): { sold: T[]; started: number; placed: number } {
  const at = now.getTime();
  const live = sessions.flatMap((row) => {
    const view = rowAt(row, at);
    return view ? [{ row, view, key: sessionKey(row) }] : [];
  });
  const isPast = (s: EnrolmentSession) => new Date(s.startsAt).getTime() <= at;
  const ranOrRuns = (s: EnrolmentSession) =>
    runs(s) && s.completionStatus !== "RESCHEDULED";
  // A settled miss is gone for a new seat unless its make-up is ahead.
  const madeUpAhead = new Set(
    live
      .filter(({ view }) => !isPast(view) && ranOrRuns(view))
      .map((l) => l.key),
  );
  const started = new Set(
    live
      .filter(
        ({ view, key }) =>
          isPast(view) &&
          (runs(view)
            ? ranOrRuns(view)
            : !owedMiss(view) && !madeUpAhead.has(key)),
      )
      .map((l) => l.key),
  );
  const placed = new Set(
    live.filter(({ view }) => runs(view) || isMissRow(view)).map((l) => l.key),
  );
  // Per number: a live row over a released one over an owed miss.
  const rank = (s: EnrolmentSession) =>
    !runs(s) ? 0 : s.completionStatus === "RESCHEDULED" ? 1 : 2;
  const byKey = new Map<number, { row: T; view: EnrolmentSession }>();
  for (const { row, view, key } of live) {
    if (started.has(key) || (!runs(view) && !owedMiss(view))) continue;
    const kept = byKey.get(key);
    if (!kept || rank(view) > rank(kept.view)) byKey.set(key, { row, view });
  }
  return {
    sold: [...byKey.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, { row }]) => row),
    started: started.size,
    placed: placed.size,
  };
}

/** Whether a row a seat was sold is a miss still owed, not a session that runs. */
export const soldAsOwedMiss = (s: EnrolmentSession) => !runs(s);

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
  const { sold, started, placed } = classSessionsSold(live, args.now);
  // A session number no row ever placed is not sold, so the batch is not on sale.
  if (placed < N) return { state: "unscheduled", N };
  const remaining = Math.max(0, Math.min(sold.length, N - started));
  const nextOrdinal = started + 1;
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

/**
 * "Sessions 3–8 of 8" — the sessions a seat bought, for the invoice line and
 * the cards; from `firstOrdinal` with one not sold, "5 sessions from session 3 of 8".
 */
export function sessionsBoughtLabel(
  sessionsPurchased: number,
  N: number,
  firstOrdinal = N - sessionsPurchased + 1,
) {
  if (N - firstOrdinal + 1 > sessionsPurchased) {
    return `${sessionsPurchased} sessions from session ${firstOrdinal} of ${N}`;
  }
  return firstOrdinal >= N
    ? `Session ${N} of ${N}`
    : `Sessions ${firstOrdinal}–${N} of ${N}`;
}
