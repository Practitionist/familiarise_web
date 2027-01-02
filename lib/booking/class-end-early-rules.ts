/** When a host may end a class before its last session, from its sessions alone. Pure, so the door and its preview agree. */
import type {
  OccurrenceCompletionStatus,
  OccurrenceOutcome,
} from "@prisma/client";

import { pendingVoidVerdict } from "./pending-void-verdict";

/** The history reason of a class its host ended early. */
export const CLASS_ENDED_EARLY_REASON = "host-ended-class-early";

/** One stored session of the class; the caller passes the rows that are not deleted. */
export interface EndEarlySession {
  id: string;
  ordinal: number;
  startsAt: Date;
  endsAt: Date;
  isTentative: boolean;
  completionStatus: OccurrenceCompletionStatus;
  hostCancelledAt: Date | null;
  voidedAt: Date | null;
  outcome: OccurrenceOutcome | null;
  outcomeAt: Date | null;
  outcomeConfirmedAt: Date | null;
  seatsSettledAt: Date | null;
}

export interface EndEarlyState {
  /** Session numbers that were held. */
  held: number;
  /** {@link classSessionsInAll}. */
  sold: number;
  /** Sessions still ahead, which the end cancels. */
  aheadIds: string[];
  /** Missed sessions with no held make-up: the end's refund pays them, so nothing else may. */
  missedIds: string[];
  /** Why the class can't be ended now, in the host's words; null when it can. */
  refusal: string | null;
}

/** A session the end does not pay back; one unverified and not parked is counted as held by every refund too. */
const countsAsHeld = (status: OccurrenceCompletionStatus): boolean =>
  status === "COMPLETED" || status === "UNVERIFIED";

/** Whether a session was held when its class ended at `endedAt`; a verdict that voids it later does not change that. */
export const heldWhenEnded = (
  session: Pick<EndEarlySession, "completionStatus" | "voidedAt">,
  endedAt: Date,
): boolean =>
  countsAsHeld(session.completionStatus) ||
  (session.voidedAt !== null && session.voidedAt > endedAt);

/** The sessions of "x of y ran": one that was held counts in y, also when only a learner who left had bought it. */
export const classSessionsInAll = (
  size: number,
  heldNumbers: Iterable<number>,
): number => Math.max(size, ...heldNumbers);

export function endEarlyState(
  sessions: readonly EndEarlySession[],
  /** The numbers the live paid seats bought, and the class's size by them, or its plan's with no such seat. */
  sold: { numbers: ReadonlySet<number>; size: number },
  now: Date,
  /** A past session is parked for a person to decide. */
  awaitsReview: boolean,
): EndEarlyState {
  const heldNumbers = new Set(
    sessions
      .filter((s) => countsAsHeld(s.completionStatus))
      .map((s) => s.ordinal),
  );
  const ahead = sessions.filter(
    (s) =>
      s.completionStatus === "RESCHEDULED" ||
      (s.completionStatus === "SCHEDULED" &&
        (s.isTentative || s.startsAt > now)),
  );
  // A session that has started waits for its verdict, as the class's own completion does.
  const undecided =
    awaitsReview ||
    pendingVoidVerdict(sessions) !== null ||
    sessions.some(
      (s) =>
        s.completionStatus === "SCHEDULED" &&
        !s.isTentative &&
        s.startsAt <= now,
    );
  const missed = sessions.filter(
    (s) =>
      (s.hostCancelledAt !== null || s.voidedAt !== null) &&
      s.seatsSettledAt === null &&
      !heldNumbers.has(s.ordinal),
  );
  const refusal = () => {
    if (heldNumbers.size === 0) {
      return "No session of this class has been held yet. Cancel the class instead, and every learner is refunded in full.";
    }
    if (undecided) {
      return "We're still confirming what happened in a session of this class. You can end the class once that's settled.";
    }
    // By number: sessions held early may be ones only a learner who left had bought.
    const allHeld =
      sold.numbers.size > 0
        ? [...sold.numbers].every((number) => heldNumbers.has(number))
        : heldNumbers.size >= sold.size;
    if (allHeld) {
      return "Every session of this class was held, so there is nothing left to end. It closes by itself.";
    }
    return null;
  };
  return {
    held: heldNumbers.size,
    sold: classSessionsInAll(sold.size, heldNumbers),
    aheadIds: ahead.map((s) => s.id),
    missedIds: missed.map((s) => s.id),
    refusal: refusal(),
  };
}
