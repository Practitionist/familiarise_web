/**
 * When a learner may join a class batch, which sessions a seat is sold and
 * what it costs; pure, so the quote, the checkout guard, the batch cards and
 * the invoice line agree.
 */

import type { OccurrenceCompletionStatus } from "@prisma/client";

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

// A released row (RESCHEDULED) is a session awaiting its new time, not one that ran.
const NOT_STARTED_STATUSES = new Set<string>(["CANCELLED", "RESCHEDULED"]);
const MISSED_STATUSES = new Set<string>(["CANCELLED", "VOIDED"]);

const sessionKey = (s: EnrolmentSession) =>
  s.ordinal ?? new Date(s.startsAt).getTime();

/** A row that will run its session: not cancelled or voided. */
const runs = (s: EnrolmentSession) => !MISSED_STATUSES.has(s.completionStatus);

/** A host-cancelled or voided row whose make-up or refund is still owed. */
const owedMiss = (s: EnrolmentSession) =>
  !s.seatsSettledAt &&
  ((s.completionStatus === "CANCELLED" && !!s.hostCancelledAt) ||
    (s.completionStatus === "VOIDED" && !!s.voidedAt));

/**
 * What a seat bought at `now` is sold, one row per session number: every
 * number not begun whose row will run (a make-up included), or whose miss is
 * still owed a make-up. `placed` counts the numbers a row runs or answers for.
 */
export function classSessionsSold<T extends EnrolmentSession>(
  sessions: readonly T[],
  now: Date,
): { sold: T[]; started: number; placed: number } {
  const live = sessions.filter((s) => !s.deletedAt);
  const isPast = (s: EnrolmentSession) =>
    new Date(s.startsAt).getTime() <= now.getTime();
  // A cancelled past session is gone for a new seat unless its make-up is ahead.
  const madeUpAhead = new Set(
    live
      .filter(
        (s) => !isPast(s) && !NOT_STARTED_STATUSES.has(s.completionStatus),
      )
      .map(sessionKey),
  );
  const started = new Set(
    live
      .filter(
        (s) =>
          isPast(s) &&
          (!NOT_STARTED_STATUSES.has(s.completionStatus) ||
            (s.completionStatus === "CANCELLED" &&
              !madeUpAhead.has(sessionKey(s)))),
      )
      .map(sessionKey),
  );
  const placed = new Set(
    live
      .filter((s) => runs(s) || owedMiss(s) || !!s.seatsSettledAt)
      .map(sessionKey),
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
